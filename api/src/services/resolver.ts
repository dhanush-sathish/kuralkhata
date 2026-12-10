import crypto from 'node:crypto';
import type pg from 'pg';
import { DEFAULT_SHOP_ID, type AppConfig } from '../config.js';
import type {
  CatalogSuggestionInfo,
  CustomerCandidate,
  CustomerWithBalance,
  LedgerItem,
  ParsedActionDraft,
  PendingClarification,
  PendingUnresolvedCatalogItem,
  ResolvedAction,
  ShopParseContext,
  ShopPriceListContextItem,
  VoiceParsedCancellation,
} from '../types.js';
import { formatInr, formatItemsSummary } from '../utils/format.js';
import {
  CATALOG_MATCH_CONFIG,
  addCatalogAlias,
  createCatalogItemWithAlias,
  listCatalogItems,
  matchCatalogCandidates,
  updateCatalogItemDefaultPrice,
  type CatalogCandidate,
  type CatalogItemRecord,
} from './catalog.js';
import { matchItemWithGemini } from './gemini.js';
import {
  buildCustomerNamePair,
  findFuzzyCustomerMatches,
  generate_whatsapp_reminder,
  list_customers,
  normalizeUnit,
  query_customer_balance,
} from './ledger.js';
import {
  formatPaiseInr,
  paiseToRoundedRupees,
  quoteBillDraft,
  rupeesToPaise,
} from './pricing.js';
import { areUnitsCompatible } from './quantityGrammar.js';
import {
  convertSpokenNumbersToDigits,
  extractAreaHint,
  normalizeAscii,
  resolveValidUnit,
  stripCustomerSuffixes,
} from './parser.js';

export interface ParseResolveResponse {
  status: 'needs_repeat' | 'needs_clarification' | 'ready' | 'completed_readonly';
  parser_mode: 'gemini' | 'rules';
  notice: string | null;
  transcript?: string | null;
  message_ta: string;
  message_en: string;
  actions: ResolvedAction[];
  cancellations?: VoiceParsedCancellation[];
  pending: PendingClarification | null;
}

function buildCatalogMap(
  catalogItems: CatalogItemRecord[],
  shopContext?: ShopParseContext
): Map<string, ShopPriceListContextItem & { catalog_item_id?: number }> {
  const map = new Map<string, ShopPriceListContextItem & { catalog_item_id?: number }>();
  for (const item of catalogItems) {
    map.set(item.name_en.toLowerCase(), {
      catalog_item_id: item.id,
      canonical: item.name_en,
      tamil: item.name_ta,
      unit: item.unit,
      price_inr: item.default_price_inr ?? 0,
    });
  }
  if (shopContext?.priceListItems) {
    for (const item of shopContext.priceListItems) {
      const existing = map.get(item.canonical.toLowerCase());
      if (existing && item.price_inr > 0) {
        existing.price_inr = item.price_inr;
      }
    }
  }
  return map;
}

export function isCompatibleCatalogUnit(
  catalogUnitRaw: string,
  spokenUnitRaw: string,
  packSizeMilli?: number | null
): boolean {
  return areUnitsCompatible(catalogUnitRaw, spokenUnitRaw, packSizeMilli);
}

function computeCompatibleCatalogPrice(
  entry: ShopPriceListContextItem,
  qty: number,
  spokenUnitRaw: string
): number | null {
  if (!entry || entry.price_inr <= 0) return null;
  const c = normalizeUnit(entry.unit).toLowerCase();
  const s = normalizeUnit(spokenUnitRaw).toLowerCase();
  if (c === s) return Math.max(1, Math.round(qty * entry.price_inr));
  if (c === 'kg' && s === 'g') return Math.max(1, Math.round((qty / 1000) * entry.price_inr));
  if (c === 'g' && s === 'kg') return Math.max(1, Math.round(qty * 1000 * entry.price_inr));
  if (c === 'litre' && s === 'ml') return Math.max(1, Math.round((qty / 1000) * entry.price_inr));
  if (c === 'ml' && s === 'litre') return Math.max(1, Math.round(qty * 1000 * entry.price_inr));
  if (c === 'bag' && s === 'kg') return Math.max(1, Math.round((qty / 25) * entry.price_inr));
  if (c === 'kg' && s === 'bag') return Math.max(1, Math.round(qty * 25 * entry.price_inr));
  return null;
}

function annotateItemsPricing(
  items: LedgerItem[],
  billTotalInr: number | null | undefined,
  catalogMap: Map<string, ShopPriceListContextItem>
): { items: LedgerItem[]; firstUnknown?: { item: LedgerItem; catalogUnit?: string } } {
  let firstUnknown: { item: LedgerItem; catalogUnit?: string } | undefined;

  const annotated = items.map((orig) => {
    const cleanName = orig.item.trim().toLowerCase();
    const isPlaceholder = cleanName === 'groceries' || cleanName === 'repayment';
    if (
      isPlaceholder ||
      (orig.explicit_price && typeof orig.amount_inr === 'number' && orig.amount_inr > 0) ||
      (typeof billTotalInr === 'number' && billTotalInr > 0)
    ) {
      const cleaned: LedgerItem = { item: orig.item, qty: orig.qty, unit: orig.unit };
      if (typeof orig.amount_inr === 'number' && orig.amount_inr > 0) {
        cleaned.amount_inr = orig.amount_inr;
      }
      if (orig.explicit_price) {
        cleaned.explicit_price = true;
      }
      return cleaned;
    }

    const cat = catalogMap.get(cleanName);
    if (!cat || cat.price_inr <= 0) {
      const flagged: LedgerItem = {
        ...orig,
        price_unknown: true,
        price_reason: 'unknown_item',
      };
      if (!firstUnknown) firstUnknown = { item: flagged };
      return flagged;
    }

    if (!isCompatibleCatalogUnit(cat.unit, orig.unit)) {
      const flagged: LedgerItem = {
        ...orig,
        price_unknown: true,
        price_reason: 'unit_mismatch',
      };
      if (!firstUnknown) firstUnknown = { item: flagged, catalogUnit: cat.unit };
      return flagged;
    }

    const cleanKnown: LedgerItem = { item: orig.item, qty: orig.qty, unit: orig.unit };
    if (typeof orig.amount_inr === 'number' && orig.amount_inr > 0) {
      cleanKnown.amount_inr = orig.amount_inr;
    }
    return cleanKnown;
  });

  return { items: annotated, firstUnknown };
}

function extractRupeesFromAnswer(text: string): number | null {
  const converted = convertSpokenNumbersToDigits(text.replace(/,/g, ''));
  const m = converted.match(/\d+(?:\.\d+)?/);
  if (!m) return null;
  const val = Math.round(Number(m[0]));
  return Number.isFinite(val) && val > 0 ? val : null;
}

function extractQuantityAndUnitFromAnswer(text: string): { qty: number; unit: string | null } | null {
  const converted = convertSpokenNumbersToDigits(text.replace(/,/g, ''));
  const glued = converted.match(/(\d+(?:\.\d+)?)\s*([^\d\s,;!?]+)?/);
  if (!glued) return null;
  const qty = Number(glued[1]);
  if (!Number.isFinite(qty) || qty <= 0 || qty > 10_000) return null;
  const rawUnit = glued[2]?.trim() || '';
  const unit = rawUnit ? resolveValidUnit(rawUnit) : null;
  return { qty: Math.round(qty * 1000) / 1000, unit };
}

function matchCustomersForDraft(
  draft: ParsedActionDraft,
  customers: CustomerWithBalance[]
): CustomerWithBalance[] {
  const rawName = (draft.customer_name || '').trim();
  const clause = draft.raw_clause || '';

  // Support explicit customer ID like "#12"
  const idMatch = rawName.match(/^#(\d+)$/) || clause.match(/#(\d+)/);
  if (idMatch) {
    const id = Number(idMatch[1]);
    const found = customers.find((c) => c.id === id);
    return found ? [found] : [];
  }

  const candidateTerms: string[] = [];
  if (rawName) {
    candidateTerms.push(normalizeAscii(stripCustomerSuffixes(rawName)));
    for (const tok of rawName.split(/\s+/)) {
      const cleaned = stripCustomerSuffixes(tok.replace(/^[₹.,!?]+|[.,!?]+$/g, ''));
      const norm = normalizeAscii(cleaned);
      if (norm.length >= 3) candidateTerms.push(norm);
    }
  }
  for (const tok of clause.split(/\s+/)) {
    const cleaned = stripCustomerSuffixes(tok.replace(/^[₹.,!?]+|[.,!?]+$/g, ''));
    const norm = normalizeAscii(cleaned);
    if (norm.length >= 3) candidateTerms.push(norm);
  }

  let matched = customers.filter((c) => {
    const names = [c.name, c.name_ta, ...c.aliases].map((s) => normalizeAscii(s));
    return candidateTerms.some(
      (term) =>
        names.some((n) => n === term || n.includes(term) || (term.length >= 4 && term.includes(n))) ||
        c.name_ta === rawName
    );
  });

  const effectiveAreaHint =
    draft.customer_area_hint || extractAreaHint(`${clause} ${rawName}`.trim());

  if (matched.length === 0 && rawName) {
    matched = findFuzzyCustomerMatches(rawName, customers, effectiveAreaHint);
  }

  if (matched.length > 1 && effectiveAreaHint) {
    const hint = normalizeAscii(effectiveAreaHint);
    const areaFiltered = matched.filter((c) => normalizeAscii(c.area).includes(hint));
    if (areaFiltered.length > 0) {
      matched = areaFiltered;
    }
  }

  return matched;
}

function toCandidate(c: CustomerWithBalance): CustomerCandidate {
  return {
    id: c.id,
    name: c.name,
    name_ta: c.name_ta,
    area: c.area,
    balance_inr: c.balance_inr,
    last_purchase: c.last_purchase ?? null,
  };
}

function buildClarification(
  actionIndex: number,
  reason: PendingClarification['reason'],
  draft: ParsedActionDraft,
  remaining: ParsedActionDraft[],
  resolved: ResolvedAction[],
  questionEn: string,
  questionTa: string,
  quickReplies: PendingClarification['quick_replies'],
  candidates?: CustomerCandidate[],
  targetItem?: string | null,
  extra?: Partial<
    Pick<
      PendingClarification,
      | 'unresolved_item'
      | 'remaining_unresolved_items'
      | 'catalog_suggestion'
      | 'catalog_candidates'
    >
  >
): PendingClarification {
  return {
    action_index: actionIndex,
    reason,
    draft,
    remaining_drafts: remaining,
    resolved_actions: resolved,
    candidates,
    target_item: targetItem ?? null,
    ...(extra ?? {}),
    question_en: questionEn,
    question_ta: questionTa,
    quick_replies: quickReplies,
  };
}

function applyShortAnswerToPending(
  shortText: string,
  pending: PendingClarification,
  customers: CustomerWithBalance[],
  catalogMap: Map<string, ShopPriceListContextItem>
): { updatedDraft: ParsedActionDraft; cancel?: boolean } {
  const trimmed = shortText.trim();
  const norm = normalizeAscii(trimmed);

  if (/^(illa|vendam|no|cancel|stop)$/i.test(norm) || /^(இல்லை|வேண்டாம்)$/.test(trimmed)) {
    return { updatedDraft: pending.draft, cancel: true };
  }

  const draft: ParsedActionDraft = {
    ...pending.draft,
    items: pending.draft.items.map((it) => ({ ...it })),
  };

  if (pending.reason === 'confirm_new_customer') {
    if (trimmed.toLowerCase().startsWith('new:')) {
      const explicitName = trimmed.slice(4).trim();
      draft.customer_name = explicitName || draft.customer_name;
      draft.is_new_customer = true;
      draft.confidence = Math.max(draft.confidence, 0.92);
      return { updatedDraft: draft };
    }
    if (
      /^(yes|ok|new|add|sari|aama|puthu|pudhu)$/i.test(norm) ||
      /^(ஆமா|சரி|புதிய|புது)$/.test(trimmed)
    ) {
      draft.is_new_customer = true;
      draft.confidence = Math.max(draft.confidence, 0.92);
      return { updatedDraft: draft };
    }
    // Fall through to check if the user picked an existing customer by #id or name
  }

  if (
    pending.reason === 'disambiguate_customer' ||
    pending.reason === 'missing_customer' ||
    pending.reason === 'confirm_new_customer'
  ) {
    const hashMatch = trimmed.match(/#(\d+)/);
    if (hashMatch) {
      const id = Number(hashMatch[1]);
      const found = customers.find((c) => c.id === id);
      if (found) {
        draft.customer_name = `#${found.id}`;
        draft.customer_area_hint = found.area;
        draft.is_new_customer = false;
        draft.confidence = Math.max(draft.confidence, 0.9);
        return { updatedDraft: draft };
      }
    }
    if (pending.candidates && /^\d+$/.test(norm)) {
      const idx = Number(norm) - 1;
      if (pending.candidates[idx]) {
        draft.customer_name = `#${pending.candidates[idx].id}`;
        draft.customer_area_hint = pending.candidates[idx].area;
        draft.is_new_customer = false;
        draft.confidence = Math.max(draft.confidence, 0.9);
        return { updatedDraft: draft };
      }
    }
    // Check area match against candidates (English or Tamil street hints)
    if (pending.candidates) {
      const inferredArea = extractAreaHint(trimmed);
      const areaTerm = inferredArea ? normalizeAscii(inferredArea) : norm;
      const byArea = pending.candidates.find((c) => {
        const areaNorm = normalizeAscii(c.area);
        return (
          areaNorm.includes(areaTerm) ||
          (areaTerm.length >= 3 && areaTerm.split(/\s+/).some((w) => w.length >= 3 && areaNorm.includes(w)))
        );
      });
      if (byArea) {
        draft.customer_name = `#${byArea.id}`;
        draft.customer_area_hint = byArea.area;
        draft.is_new_customer = false;
        draft.confidence = Math.max(draft.confidence, 0.9);
        return { updatedDraft: draft };
      }
    }
    draft.customer_name = trimmed;
    draft.raw_clause = `${draft.raw_clause} ${trimmed}`;
    draft.confidence = Math.max(draft.confidence, 0.85);
    return { updatedDraft: draft };
  }

  if (pending.reason === 'missing_quantity') {
    const parsedQty = extractQuantityAndUnitFromAnswer(trimmed);
    if (parsedQty) {
      const targetLower = (pending.target_item || '').trim().toLowerCase();
      let updated = false;
      draft.items = draft.items.map((it) => {
        if (!updated && ((targetLower && it.item.toLowerCase() === targetLower) || it.missing_quantity)) {
          updated = true;
          const cat = catalogMap.get(it.item.toLowerCase());
          const nextUnit = parsedQty.unit ?? it.unit ?? cat?.unit ?? 'kg';
          const { missing_quantity: _mq, ...rest } = it;
          return {
            ...rest,
            qty: parsedQty.qty,
            unit: nextUnit,
          };
        }
        return it;
      });
      draft.confidence = Math.max(draft.confidence, 0.92);
      return { updatedDraft: draft };
    }
  }

  if (pending.reason === 'missing_price') {
    const num = extractRupeesFromAnswer(trimmed);
    if (num) {
      const targetLower = (pending.target_item || '').trim().toLowerCase();
      let updated = false;
      draft.items = draft.items.map((it) => {
        if (!updated && ((targetLower && it.item.toLowerCase() === targetLower) || it.price_unknown)) {
          updated = true;
          return {
            item: it.item,
            qty: it.qty,
            unit: it.unit,
            amount_inr: num,
            explicit_price: true,
          };
        }
        return it;
      });
      // Compute draft.amount_inr if every remaining item now has an explicit or catalog-compatible price
      const { items: checked, firstUnknown } = annotateItemsPricing(
        draft.items,
        draft.bill_total_inr,
        catalogMap
      );
      draft.items = checked;
      if (!firstUnknown && (!draft.amount_inr || draft.amount_inr <= 0)) {
        let total = 0;
        let allPriced = checked.length > 0;
        for (const it of checked) {
          if (it.explicit_price && typeof it.amount_inr === 'number' && it.amount_inr > 0) {
            total += it.amount_inr;
          } else {
            const cat = catalogMap.get(it.item.toLowerCase());
            const comp = cat ? computeCompatibleCatalogPrice(cat, it.qty, it.unit) : null;
            if (comp !== null) {
              total += comp;
            } else {
              allPriced = false;
            }
          }
        }
        if (allPriced && total > 0) {
          draft.amount_inr = Math.round(total);
        }
      }
      draft.confidence = Math.max(draft.confidence, 0.9);
      return { updatedDraft: draft };
    }
  }

  if (pending.reason === 'conflicting_amount') {
    const num = extractRupeesFromAnswer(trimmed);
    if (num) {
      draft.bill_total_inr = num;
      draft.amount_inr = num;
      draft.conflicting_amount = false;
      draft.conflict_details = null;
      draft.confidence = Math.max(draft.confidence, 0.92);
      return { updatedDraft: draft };
    }
  }

  if (pending.reason === 'missing_amount' || pending.reason === 'repayment_exceeds_due') {
    const num = extractRupeesFromAnswer(trimmed);
    if (num) {
      draft.amount_inr = num;
      draft.confidence = Math.max(draft.confidence, 0.9);
      return { updatedDraft: draft };
    }
  }

  if (pending.reason === 'missing_payment_mode') {
    if (/upi|gpay|phonepe|paytm|யுபிஐ/i.test(norm)) {
      draft.payment_mode = 'upi';
      draft.confidence = Math.max(draft.confidence, 0.9);
      return { updatedDraft: draft };
    }
    if (/cash|rokkam|ரொக்கம்|கேஷ்/i.test(norm)) {
      draft.payment_mode = 'cash';
      draft.confidence = Math.max(draft.confidence, 0.9);
      return { updatedDraft: draft };
    }
  }

  if (pending.reason === 'missing_credit_or_repayment') {
    if (/repay|paid|thandh|kuduth|திருப்பி|கொடுத்த/i.test(norm)) {
      draft.intent = 'khata_repayment';
      draft.ambiguous_khata_type = false;
      draft.confidence = Math.max(draft.confidence, 0.9);
      return { updatedDraft: draft };
    }
    if (/credit|kadan|udhar|podu|கடன்/i.test(norm)) {
      draft.intent = 'khata_credit';
      draft.payment_mode = 'credit';
      draft.ambiguous_khata_type = false;
      draft.confidence = Math.max(draft.confidence, 0.9);
      return { updatedDraft: draft };
    }
  }

  if (pending.reason === 'gemini_clarification') {
    draft.clarification_question = null;
    draft.raw_clause = `${draft.raw_clause} ${trimmed}`.trim();
    draft.confidence = 0.88;
    return { updatedDraft: draft };
  }

  return { updatedDraft: draft };
}

export async function resolveActions(params: {
  pool: pg.Pool;
  shopId?: string;
  shopName: string;
  drafts: ParsedActionDraft[];
  cancellations?: VoiceParsedCancellation[];
  sttConfidence?: number;
  pendingContext?: PendingClarification | null;
  rawText: string;
  transcript?: string | null;
  parserMode: 'gemini' | 'rules';
  notice: string | null;
  shopContext?: ShopParseContext;
  geminiConfig?: Pick<AppConfig, 'geminiApiKey' | 'geminiModel'>;
  matchItemFn?: typeof matchItemWithGemini;
}): Promise<ParseResolveResponse> {
  const {
    pool,
    shopId = DEFAULT_SHOP_ID,
    shopName,
    sttConfidence,
    pendingContext,
    rawText,
    transcript = null,
    parserMode,
    notice,
    cancellations = [],
    shopContext,
    geminiConfig,
    matchItemFn = matchItemWithGemini,
  } = params;
  const customers = await list_customers('', { pool, shop_id: shopId });
  let catalogItems = await listCatalogItems(pool, shopId);
  let catalogMap = buildCatalogMap(catalogItems, shopContext);

  // Handle short-answer continuation if pendingContext was supplied
  let draftsToProcess: ParsedActionDraft[];
  let alreadyResolved: ResolvedAction[] = [];
  let startIndex = 0;
  let continuationUnresolvedQueue: PendingUnresolvedCatalogItem[] | null = null;

  if (pendingContext) {
    if (
      pendingContext.reason === 'confirm_catalog_suggestion' ||
      pendingContext.reason === 'confirm_new_catalog_item'
    ) {
      let answer = rawText.trim();
      const normAns = normalizeAscii(answer);
      if (/^\d+$/.test(normAns)) {
        const idx = Number(normAns) - 1;
        if (pendingContext.quick_replies[idx]) {
          answer = pendingContext.quick_replies[idx].value;
        }
      }

      const normMapped = normalizeAscii(answer);
      const isCancel =
        /^(illa|vendam|no|cancel|stop|skip)$/i.test(normMapped) ||
        /^(இல்லை|வேண்டாம்)$/.test(answer);
      const isYes =
        /^(yes|ok|add|sari|aama|ama)$/i.test(normMapped) || /^(ஆமா|சரி)$/.test(answer);

      const updatedDraft: ParsedActionDraft = {
        ...pendingContext.draft,
        items: pendingContext.draft.items.map((it) => ({ ...it })),
        spoken_aliases: undefined,
      };
      const unresolved = pendingContext.unresolved_item;
      const queuedAfter = [...(pendingContext.remaining_unresolved_items ?? [])];

      let resolvedCurrent = false;
      if (isCancel) {
        if (
          updatedDraft.items.length === 0 &&
          queuedAfter.length === 0 &&
          pendingContext.remaining_drafts.length === 0 &&
          pendingContext.resolved_actions.length === 0
        ) {
          return {
            status: 'completed_readonly',
            parser_mode: parserMode,
            notice,
            message_ta: 'சரி, ரத்து செய்யப்பட்டது.',
            message_en: 'Okay, cancelled.',
            actions: [],
            cancellations: [],
            pending: null,
          };
        }
        resolvedCurrent = true;
      } else if (
        unresolved &&
        (answer.startsWith('learn_alias:') ||
          (pendingContext.reason === 'confirm_catalog_suggestion' &&
            isYes &&
            pendingContext.catalog_suggestion))
      ) {
        let targetItemId = pendingContext.catalog_suggestion?.catalog_item_id ?? 0;
        let spokenToLearn = unresolved.spoken_phrase;
        if (answer.startsWith('learn_alias:')) {
          const rest = answer.slice('learn_alias:'.length);
          const sepIdx = rest.indexOf(':');
          if (sepIdx > 0) {
            targetItemId = Number(rest.slice(0, sepIdx));
            spokenToLearn = rest.slice(sepIdx + 1).trim() || unresolved.spoken_phrase;
          } else if (/^\d+$/.test(rest)) {
            targetItemId = Number(rest);
          }
        }
        if (Number.isInteger(targetItemId) && targetItemId > 0) {
          const learned = await addCatalogAlias(pool, targetItemId, spokenToLearn, 'learned', shopId);
          if (learned) {
            updatedDraft.items.push({
              item: learned.item.name_en,
              qty: unresolved.qty,
              unit: unresolved.unit || learned.item.unit,
              ...(unresolved.missing_quantity ? { missing_quantity: true } : {}),
              ...(unresolved.explicit_price &&
              typeof unresolved.amount_inr === 'number' &&
              unresolved.amount_inr > 0
                ? { amount_inr: unresolved.amount_inr, explicit_price: true }
                : {}),
            });
            catalogItems = await listCatalogItems(pool, shopId);
            catalogMap = buildCatalogMap(catalogItems, shopContext);
            resolvedCurrent = true;
          }
        }
      } else if (
        unresolved &&
        (answer.startsWith('add_new_item:') ||
          (pendingContext.reason === 'confirm_new_catalog_item' && isYes))
      ) {
        const rawNewName = answer.startsWith('add_new_item:')
          ? answer.slice('add_new_item:'.length).trim()
          : unresolved.spoken_phrase;
        const cleanName = rawNewName || unresolved.spoken_phrase;
        const created = await createCatalogItemWithAlias(pool, {
          shop_id: shopId,
          name_en: cleanName,
          name_ta: cleanName,
          unit: unresolved.unit || 'unit',
          default_price_inr: null,
          alias: unresolved.spoken_phrase,
        });
        updatedDraft.items.push({
          item: created.item.name_en,
          qty: unresolved.qty,
          unit: unresolved.unit || created.item.unit,
          ...(unresolved.missing_quantity ? { missing_quantity: true } : {}),
          ...(unresolved.explicit_price &&
          typeof unresolved.amount_inr === 'number' &&
          unresolved.amount_inr > 0
            ? { amount_inr: unresolved.amount_inr, explicit_price: true }
            : {}),
        });
        catalogItems = await listCatalogItems(pool, shopId);
        catalogMap = buildCatalogMap(catalogItems, shopContext);
        resolvedCurrent = true;
      }

      if (!resolvedCurrent) {
        return {
          status: 'needs_clarification',
          parser_mode: parserMode,
          notice,
          message_ta: pendingContext.question_ta,
          message_en: pendingContext.question_en,
          actions: pendingContext.resolved_actions,
          cancellations,
          pending: pendingContext,
        };
      }

      // If there was a single explicit-priced item and we resolved it, keep explicit amount_inr
      if (
        queuedAfter.length === 0 &&
        updatedDraft.items.length > 0 &&
        updatedDraft.items.every((it) => it.explicit_price && typeof it.amount_inr === 'number')
      ) {
        const sum = updatedDraft.items.reduce((s, it) => s + (it.amount_inr ?? 0), 0);
        if (!updatedDraft.bill_total_inr) {
          updatedDraft.amount_inr = sum;
        }
      }

      draftsToProcess = [updatedDraft, ...pendingContext.remaining_drafts];
      alreadyResolved = [...pendingContext.resolved_actions];
      startIndex = pendingContext.action_index;
      continuationUnresolvedQueue = queuedAfter;
    } else {
      const shortApplied = applyShortAnswerToPending(rawText, pendingContext, customers, catalogMap);
      if (shortApplied.cancel) {
        return {
          status: 'completed_readonly',
          parser_mode: parserMode,
          notice,
          message_ta: 'சரி, ரத்து செய்யப்பட்டது.',
          message_en: 'Okay, cancelled.',
          actions: [],
          cancellations: [],
          pending: null,
        };
      }

      // If user answered missing_price for a newly added item whose catalog default_price_inr is null, persist unit price
      if (pendingContext.reason === 'missing_price' && pendingContext.target_item) {
        const targetLower = pendingContext.target_item.trim().toLowerCase();
        const pricedLine = shortApplied.updatedDraft.items.find(
          (it) => it.item.toLowerCase() === targetLower && it.explicit_price && (it.amount_inr ?? 0) > 0
        );
        if (pricedLine && pricedLine.qty > 0) {
          const catEntry = catalogItems.find((c) => c.name_en.toLowerCase() === targetLower);
          if (catEntry && catEntry.default_price_inr === null && isCompatibleCatalogUnit(catEntry.unit, pricedLine.unit, catEntry.pack_size_milli)) {
            const perUnit = Math.max(1, Math.round((pricedLine.amount_inr ?? 0) / pricedLine.qty));
            await updateCatalogItemDefaultPrice(pool, catEntry.id, perUnit, shopId);
            catalogItems = await listCatalogItems(pool, shopId);
            catalogMap = buildCatalogMap(catalogItems, shopContext);
          }
        }
      }

      draftsToProcess = [shortApplied.updatedDraft, ...pendingContext.remaining_drafts];
      alreadyResolved = [...pendingContext.resolved_actions];
      startIndex = pendingContext.action_index;
      continuationUnresolvedQueue = [];
    }
  } else {
    draftsToProcess = params.drafts;
  }

  // Confidence gate < 0.5: ask user to repeat without guessing
  if (typeof sttConfidence === 'number' && sttConfidence < 0.5) {
    return {
      status: 'needs_repeat',
      parser_mode: parserMode,
      notice,
      message_ta: 'குரல் தெளிவாகக் கேட்கவில்லை. தயவுசெய்து மீண்டும் சொல்லவும்.',
      message_en: 'Voice recognition confidence was too low. Please repeat clearly.',
      actions: [],
      cancellations,
      pending: null,
    };
  }

  if (draftsToProcess.length === 0) {
    if (cancellations.length > 0) {
      return {
        status: 'completed_readonly',
        parser_mode: parserMode,
        notice,
        message_ta: 'பொருள் பில்லிலிருந்து நீக்கப்பட்டது.',
        message_en: 'Cancelled item removed from bill.',
        actions: [],
        cancellations,
        pending: null,
      };
    }
    return {
      status: 'needs_repeat',
      parser_mode: parserMode,
      notice,
      message_ta: 'புரியவில்லை. மீண்டும் சொல்லவும் அல்லது தட்டச்சு செய்யவும்.',
      message_en: 'Could not understand the command. Please repeat or type clearly.',
      actions: [],
      cancellations: [],
      pending: null,
    };
  }

  const resolved: ResolvedAction[] = [...alreadyResolved];

  for (let i = 0; i < draftsToProcess.length; i++) {
    const rawDraft = draftsToProcess[i];
    const draft: ParsedActionDraft = {
      ...rawDraft,
      items: [...rawDraft.items],
    };

    if (typeof draft.bill_total_inr === 'number' && draft.bill_total_inr > 0 && (!draft.amount_inr || draft.amount_inr <= 0)) {
      draft.amount_inr = Math.round(draft.bill_total_inr);
    }

    const actionIndex = startIndex + i;
    const effectiveConfidence =
      typeof sttConfidence === 'number'
        ? Math.min(draft.confidence, sttConfidence)
        : draft.confidence;

    const remaining = draftsToProcess.slice(i + 1);

    // 0. Explicit clarification question from Gemini (do not guess)
    if (draft.clarification_question && !pendingContext) {
      const q = draft.clarification_question;
      return {
        status: 'needs_clarification',
        parser_mode: parserMode,
        notice,
        message_ta: q,
        message_en: q,
        actions: resolved,
        cancellations,
        pending: buildClarification(
          actionIndex,
          'gemini_clarification',
          draft,
          remaining,
          resolved,
          q,
          q,
          [{ label: 'வேண்டாம் · Cancel', value: 'no' }]
        ),
      };
    }

    if (effectiveConfidence < 0.5 && !pendingContext) {
      return {
        status: 'needs_repeat',
        parser_mode: parserMode,
        notice,
        message_ta: 'சரியாகப் புரியவில்லை. தயவுசெய்து மீண்டும் சொல்லவும்.',
        message_en: 'Could not hear clearly enough to be sure. Please repeat.',
        actions: [],
        pending: null,
      };
    }

    // 0a. Catalog-grounded item resolution (high -> add; medium -> "Did you mean <X>?"; low/unknown -> "Add '<word>' as a new item?")
    if (draft.intent === 'general_sale' || draft.intent === 'khata_credit') {
      const preGrounded: LedgerItem[] =
        i === 0 && continuationUnresolvedQueue !== null
          ? draft.items.map((it) => ({ ...it }))
          : [];
      const queueToInspect: PendingUnresolvedCatalogItem[] =
        i === 0 && continuationUnresolvedQueue !== null
          ? continuationUnresolvedQueue
          : draft.items
              .filter((it) => {
                const lower = it.item.trim().toLowerCase();
                return lower !== 'groceries' && lower !== 'repayment';
              })
              .map((it, idx) => ({
                spoken_phrase: (draft.spoken_aliases?.[idx] ?? it.item).trim() || it.item,
                qty: it.qty,
                unit: it.unit,
                ...(it.missing_quantity ? { missing_quantity: true } : {}),
                ...(typeof it.amount_inr === 'number' ? { amount_inr: it.amount_inr } : {}),
                ...(it.explicit_price ? { explicit_price: true } : {}),
              }));

      if (queueToInspect.length > 0) {
        const groundedItems: LedgerItem[] = [...preGrounded];

        for (let k = 0; k < queueToInspect.length; k++) {
          const itemSpec = queueToInspect[k];
          const matchRes = matchCatalogCandidates(itemSpec.spoken_phrase, catalogItems, 5);
          let effectiveTier = matchRes.tier;
          let pickedCandidate: CatalogCandidate | null = matchRes.top;

          if (effectiveTier === 'high' && pickedCandidate) {
            groundedItems.push({
              item: pickedCandidate.item.name_en,
              qty: itemSpec.qty,
              unit: itemSpec.unit || pickedCandidate.item.unit,
              ...(itemSpec.missing_quantity ? { missing_quantity: true } : {}),
              ...(itemSpec.explicit_price && typeof itemSpec.amount_inr === 'number'
                ? { amount_inr: itemSpec.amount_inr, explicit_price: true }
                : {}),
            });
            continue;
          }

          // When GEMINI_API_KEY is available, invoke strictly validated match_item(spoken_phrase, candidate_ids[])
          if (
            geminiConfig?.geminiApiKey &&
            matchRes.candidates.length > 0 &&
            (effectiveTier === 'medium' ||
              (matchRes.top && matchRes.top.score >= CATALOG_MATCH_CONFIG.thresholds.low))
          ) {
            const toolResult = await matchItemFn({
              apiKey: geminiConfig.geminiApiKey,
              model: geminiConfig.geminiModel,
              spokenPhrase: itemSpec.spoken_phrase,
              candidates: matchRes.candidates,
            });
            if (toolResult.chosenId === 'unknown') {
              effectiveTier = 'low';
              pickedCandidate = null;
            } else if (typeof toolResult.chosenId === 'number') {
              const foundCand = matchRes.candidates.find((c) => c.id === toolResult.chosenId);
              if (foundCand) {
                pickedCandidate = foundCand;
                effectiveTier = 'medium';
              }
            }
          }

          const remainingQueue = queueToInspect.slice(k + 1);
          const pausedDraft: ParsedActionDraft = {
            ...draft,
            items: groundedItems,
            spoken_aliases: undefined,
          };

          const candSummaries = matchRes.candidates.map((c) => ({
            id: c.item.id,
            name_en: c.item.name_en,
            name_ta: c.item.name_ta,
            unit: c.item.unit,
            default_price_inr: c.item.default_price_inr,
            score: c.score,
          }));

          if (effectiveTier === 'medium' && pickedCandidate) {
            const suggestion: CatalogSuggestionInfo = {
              catalog_item_id: pickedCandidate.item.id,
              name_en: pickedCandidate.item.name_en,
              name_ta: pickedCandidate.item.name_ta,
              unit: pickedCandidate.item.unit,
              default_price_inr: pickedCandidate.item.default_price_inr,
              matched_alias: pickedCandidate.matched_alias,
              score: pickedCandidate.score,
            };
            const qEn = `Did you mean ${pickedCandidate.item.name_en} (${pickedCandidate.item.name_ta})?`;
            const qTa = `"${itemSpec.spoken_phrase}" என்பது ${pickedCandidate.item.name_ta} (${pickedCandidate.item.name_en}) தானா?`;
            const altReplies = matchRes.candidates
              .filter(
                (c) =>
                  c.item.id !== pickedCandidate!.item.id &&
                  c.score >= CATALOG_MATCH_CONFIG.thresholds.medium - 0.1
              )
              .slice(0, 2)
              .map((c) => ({
                label: `${c.item.name_ta} (${c.item.name_en})`,
                value: `learn_alias:${c.item.id}:${itemSpec.spoken_phrase}`,
              }));

            return {
              status: 'needs_clarification',
              parser_mode: parserMode,
              notice,
              transcript,
              message_ta: qTa,
              message_en: qEn,
              actions: resolved,
              cancellations,
              pending: buildClarification(
                actionIndex,
                'confirm_catalog_suggestion',
                pausedDraft,
                remaining,
                resolved,
                qEn,
                qTa,
                [
                  {
                    label: `Yes: ${pickedCandidate.item.name_ta} (${pickedCandidate.item.name_en})`,
                    value: `learn_alias:${pickedCandidate.item.id}:${itemSpec.spoken_phrase}`,
                  },
                  ...altReplies,
                  {
                    label: `Add "${itemSpec.spoken_phrase}" as new`,
                    value: `add_new_item:${itemSpec.spoken_phrase}`,
                  },
                  { label: 'வேண்டாம் · Cancel', value: 'no' },
                ],
                undefined,
                itemSpec.spoken_phrase,
                {
                  unresolved_item: itemSpec,
                  remaining_unresolved_items: remainingQueue,
                  catalog_suggestion: suggestion,
                  catalog_candidates: candSummaries,
                }
              ),
            };
          }

          // Low / unknown: NEVER guess or add a bill line; ask "Add '<heard word>' as a new item?"
          const qEn = `Add '${itemSpec.spoken_phrase}' as a new item?`;
          const qTa = `'${itemSpec.spoken_phrase}' என்பதைப் புதிய பொருளாகச் சேர்க்கவா?`;
          const closeCandReplies = matchRes.candidates
            .filter((c) => c.score >= CATALOG_MATCH_CONFIG.thresholds.low)
            .slice(0, 2)
            .map((c) => ({
              label: `${c.item.name_ta} (${c.item.name_en})`,
              value: `learn_alias:${c.item.id}:${itemSpec.spoken_phrase}`,
            }));

          return {
            status: 'needs_clarification',
            parser_mode: parserMode,
            notice,
            transcript,
            message_ta: qTa,
            message_en: qEn,
            actions: resolved,
            cancellations,
            pending: buildClarification(
              actionIndex,
              'confirm_new_catalog_item',
              pausedDraft,
              remaining,
              resolved,
              qEn,
              qTa,
              [
                {
                  label: `Add "${itemSpec.spoken_phrase}"`,
                  value: `add_new_item:${itemSpec.spoken_phrase}`,
                },
                ...closeCandReplies,
                { label: 'வேண்டாம் · Cancel', value: 'no' },
              ],
              undefined,
              itemSpec.spoken_phrase,
              {
                unresolved_item: itemSpec,
                remaining_unresolved_items: remainingQueue,
                catalog_suggestion: null,
                catalog_candidates: candSummaries,
              }
            ),
          };
        }

        if (groundedItems.length > 0) {
          draft.items = groundedItems;
          draft.spoken_aliases = undefined;
        }
      }
    }

    // 0b. Conflicting amount check (keep live cart items intact)
    if (draft.conflicting_amount) {
      const amtMatches = (draft.conflict_details || '').match(/\d+/g) ?? [];
      const quickReplies = [
        ...Array.from(new Set(amtMatches)).slice(0, 3).map((v) => ({ label: `₹${v}`, value: v })),
        { label: 'வேண்டாம் · Cancel', value: 'no' },
      ];
      const qEn = `Different totals detected (${draft.conflict_details || 'conflict'}). Which total amount in Rs?`;
      const qTa = `வேறுபட்ட தொகைகள் (${draft.conflict_details || 'முரண்'}) உள்ளன. சரியான மொத்த தொகை எவ்வளவு?`;
      return {
        status: 'needs_clarification',
        parser_mode: parserMode,
        notice,
        message_ta: qTa,
        message_en: qEn,
        actions: resolved,
        cancellations,
        pending: buildClarification(
          actionIndex,
          'conflicting_amount',
          draft,
          remaining,
          resolved,
          qEn,
          qTa,
          quickReplies
        ),
      };
    }

    // 0c. Missing quantity check (e.g. bare item name like "பச்சரிசி" / "पचरसी" without qty or explicit price)
    if (
      (draft.intent === 'general_sale' || draft.intent === 'khata_credit') &&
      draft.items.length > 0
    ) {
      const firstMissingQty = draft.items.find((it) => it.missing_quantity);
      if (firstMissingQty) {
        const catEntry = catalogItems.find(
          (c) => c.name_en.toLowerCase() === firstMissingQty.item.toLowerCase()
        );
        const labelTa = catEntry?.name_ta || firstMissingQty.item;
        const unit = catEntry?.unit || firstMissingQty.unit || 'kg';
        const qEn = `How much ${firstMissingQty.item} (${labelTa})?`;
        const qTa = `${labelTa} (${firstMissingQty.item}) எவ்வளவு வேண்டும்?`;
        const quickReplies =
          unit === 'kg'
            ? [
                { label: '250 g', value: '250 g' },
                { label: '500 g', value: '500 g' },
                { label: '1 kg', value: '1 kg' },
                { label: '2 kg', value: '2 kg' },
                { label: 'வேண்டாம் · Cancel', value: 'no' },
              ]
            : unit === 'litre'
              ? [
                  { label: '500 ml', value: '500 ml' },
                  { label: '1 litre', value: '1 litre' },
                  { label: '2 litre', value: '2 litre' },
                  { label: 'வேண்டாம் · Cancel', value: 'no' },
                ]
              : [
                  { label: `1 ${unit}`, value: `1 ${unit}` },
                  { label: `2 ${unit}`, value: `2 ${unit}` },
                  { label: `3 ${unit}`, value: `3 ${unit}` },
                  { label: 'வேண்டாம் · Cancel', value: 'no' },
                ];
        return {
          status: 'needs_clarification',
          parser_mode: parserMode,
          notice,
          transcript,
          message_ta: qTa,
          message_en: qEn,
          actions: resolved,
          cancellations,
          pending: buildClarification(
            actionIndex,
            'missing_quantity',
            draft,
            remaining,
            resolved,
            qEn,
            qTa,
            quickReplies,
            undefined,
            firstMissingQty.item
          ),
        };
      }
    }

    // Deterministic integer-paise pricing & unit compatibility check (ZERO ₹50 fallback)
    if (
      (draft.intent === 'general_sale' || draft.intent === 'khata_credit') &&
      draft.items.length > 0
    ) {
      const nonPlaceholder = draft.items.filter(
        (it) => it.item.trim().toLowerCase() !== 'groceries' && it.item.trim().toLowerCase() !== 'repayment'
      );
      if (nonPlaceholder.length > 0) {
        const quote = quoteBillDraft(
          draft.items.map((it) => ({
            item: it.item,
            qty: it.qty,
            unit: it.unit,
            catalog_item_id: it.catalog_item_id ?? undefined,
            explicit_price: it.explicit_price,
            explicit_price_paise: it.explicit_price ? it.amount_paise ?? null : null,
            explicit_price_inr: it.explicit_price ? it.amount_inr ?? null : null,
            unit_assumed: it.unit_assumed,
            quantity_confirmed: it.quantity_confirmed,
          })),
          catalogItems
        );
        draft.items = quote.items;
        const firstUnknownItem = quote.items.find((it) => it.price_unknown);
        if (firstUnknownItem && !(typeof draft.bill_total_inr === 'number' && draft.bill_total_inr > 0)) {
          const catEntry = catalogItems.find(
            (c) => c.name_en.toLowerCase() === firstUnknownItem.item.toLowerCase()
          );
          const catUnit = catEntry?.unit;
          const qEn =
            firstUnknownItem.price_reason === 'unit_mismatch' && catUnit
              ? `Price list for "${firstUnknownItem.item}" uses ${catUnit}, not ${firstUnknownItem.unit}. What is the price in Rs for ${firstUnknownItem.qty} ${firstUnknownItem.unit}?`
              : `Price for "${firstUnknownItem.item}" (${firstUnknownItem.qty} ${firstUnknownItem.unit}) is unknown. How many rupees?`;
          const qTa =
            firstUnknownItem.price_reason === 'unit_mismatch' && catUnit
              ? `"${firstUnknownItem.item}" விலை ${catUnit}-ல் உள்ளது (${firstUnknownItem.unit} அல்ல). ${firstUnknownItem.qty} ${firstUnknownItem.unit} விலை எவ்வளவு ரூபாய்?`
              : `"${firstUnknownItem.item}" (${firstUnknownItem.qty} ${firstUnknownItem.unit}) விலை பட்டியலில் இல்லை. எவ்வளவு ரூபாய்?`;
          return {
            status: 'needs_clarification',
            parser_mode: parserMode,
            notice,
            message_ta: qTa,
            message_en: qEn,
            actions: resolved,
            cancellations,
            pending: buildClarification(
              actionIndex,
              'missing_price',
              draft,
              remaining,
              resolved,
              qEn,
              qTa,
              [
                { label: '₹20', value: '20' },
                { label: '₹50', value: '50' },
                { label: '₹100', value: '100' },
                { label: 'Cancel', value: 'no' },
              ],
              undefined,
              firstUnknownItem.item
            ),
          };
        }
        if (!firstUnknownItem && quote.total_paise > 0 && (!draft.amount_inr || draft.amount_inr <= 0)) {
          draft.amount_paise = quote.total_paise;
          draft.amount_inr = quote.total_inr;
        }
      }
    }

    const lowConfidence = effectiveConfidence < 0.8;

    // 1. UNDO
    if (draft.intent === 'undo') {
      resolved.push({
        action_index: actionIndex,
        intent: 'undo',
        idempotency_key: crypto.randomUUID(),
        items: [],
        confidence: effectiveConfidence,
        low_confidence: lowConfidence,
        requires_confirmation: true,
        summary_en: 'Undo the latest effective ledger entry',
        summary_ta: 'கடைசி பதிவை ரத்து செய்யவா?',
      });
      continue;
    }

    // 1b. ADD NEW CUSTOMER
    if (draft.intent === 'add_customer') {
      const cleanNewName = (draft.customer_name || '').trim();
      if (!cleanNewName) {
        const qEn = 'What is the new customer name?';
        const qTa = 'புதிய வாடிக்கையாளர் பெயர் என்ன?';
        return {
          status: 'needs_clarification',
          parser_mode: parserMode,
          notice,
          message_ta: qTa,
          message_en: qEn,
          actions: resolved,
          cancellations,
          pending: buildClarification(
            actionIndex,
            'missing_customer',
            { ...draft, is_new_customer: true },
            remaining,
            resolved,
            qEn,
            qTa,
            [{ label: 'வேண்டாம் · Cancel', value: 'no' }]
          ),
        };
      }

      const pair = buildCustomerNamePair(cleanNewName);
      resolved.push({
        action_index: actionIndex,
        intent: 'add_customer',
        idempotency_key: crypto.randomUUID(),
        customer_id: null,
        customer_name: pair.name_en,
        customer_name_ta: pair.name_ta,
        customer_area: draft.customer_area_hint || 'Local',
        is_new_customer: true,
        proposed_customer: {
          name_en: pair.name_en,
          name_ta: pair.name_ta,
          area: draft.customer_area_hint || 'Local',
          is_new: true,
        },
        items: [],
        confidence: effectiveConfidence,
        low_confidence: lowConfidence,
        requires_confirmation: true,
        summary_en: `Add new customer: ${pair.name_en}`,
        summary_ta: `புதிய வாடிக்கையாளர் சேர்: ${pair.name_ta}`,
      });
      continue;
    }

    // 2. GENERAL SALE
    if (draft.intent === 'general_sale') {
      if (cancellations.length > 0 && draft.items.length === 0 && (!draft.amount_inr || draft.amount_inr <= 0)) {
        return {
          status: 'completed_readonly',
          parser_mode: parserMode,
          notice,
          message_ta: 'பொருள் பில்லிலிருந்து நீக்கப்பட்டது.',
          message_en: 'Cancelled item removed from bill.',
          actions: resolved,
          cancellations,
          pending: null,
        };
      }

      if (!draft.amount_inr || draft.amount_inr <= 0) {
        const qEn = 'What is the sale amount in Rs?';
        const qTa = 'விற்பனை தொகை எவ்வளவு ரூபாய்?';
        return {
          status: 'needs_clarification',
          parser_mode: parserMode,
          notice,
          message_ta: qTa,
          message_en: qEn,
          actions: resolved,
          cancellations,
          pending: buildClarification(
            actionIndex,
            'missing_amount',
            draft,
            remaining,
            resolved,
            qEn,
            qTa,
            [
              { label: '₹50', value: '50' },
              { label: '₹100', value: '100' },
              { label: '₹200', value: '200' },
              { label: '₹500', value: '500' },
            ]
          ),
        };
      }

      if (draft.payment_mode !== 'cash' && draft.payment_mode !== 'upi') {
        const qEn = `Rs ${formatInr(draft.amount_inr)} sale — Cash or UPI?`;
        const qTa = `₹${formatInr(draft.amount_inr)} விற்பனை — ரொக்கமா (Cash) அல்லது UPI-யா?`;
        return {
          status: 'needs_clarification',
          parser_mode: parserMode,
          notice,
          message_ta: qTa,
          message_en: qEn,
          actions: resolved,
          cancellations,
          pending: buildClarification(
            actionIndex,
            'missing_payment_mode',
            draft,
            remaining,
            resolved,
            qEn,
            qTa,
            [
              { label: 'Cash (ரொக்கம்)', value: 'cash' },
              { label: 'UPI / GPay', value: 'upi' },
            ]
          ),
        };
      }

      const itemsDesc = formatItemsSummary(draft.items);
      const amtPaise = draft.amount_paise ?? rupeesToPaise(draft.amount_inr);
      const amtText = formatPaiseInr(amtPaise);
      resolved.push({
        action_index: actionIndex,
        intent: 'general_sale',
        idempotency_key: crypto.randomUUID(),
        items: draft.items.length > 0 ? draft.items : [{ item: 'groceries', qty: 1, unit: 'unit' }],
        amount_inr: paiseToRoundedRupees(amtPaise),
        amount_paise: amtPaise,
        bill_total_inr: draft.bill_total_inr ?? null,
        payment_mode: draft.payment_mode,
        confidence: effectiveConfidence,
        low_confidence: lowConfidence,
        requires_confirmation: true,
        summary_en: `General sale: ${itemsDesc}, Rs ${amtText} (${draft.payment_mode.toUpperCase()})`,
        summary_ta: `பொது விற்பனை: ${itemsDesc}, ₹${amtText} (${draft.payment_mode === 'upi' ? 'யுபிஐ' : 'ரொக்கம்'})`,
      });
      continue;
    }

    // 3. CUSTOMER-LINKED INTENTS (khata_credit, khata_repayment, balance_query, whatsapp_reminder)
    if (draft.is_new_customer && draft.intent === 'khata_credit') {
      const cleanNewName = (draft.customer_name || '').trim();
      if (!cleanNewName) {
        const qEn = 'What is the new customer name?';
        const qTa = 'புதிய வாடிக்கையாளர் பெயர் என்ன?';
        return {
          status: 'needs_clarification',
          parser_mode: parserMode,
          notice,
          message_ta: qTa,
          message_en: qEn,
          actions: resolved,
          cancellations,
          pending: buildClarification(
            actionIndex,
            'missing_customer',
            draft,
            remaining,
            resolved,
            qEn,
            qTa,
            [{ label: 'வேண்டாம் · Cancel', value: 'no' }]
          ),
        };
      }

      if (!draft.amount_inr || draft.amount_inr <= 0) {
        const qEn = `How much credit for new customer ${cleanNewName}?`;
        const qTa = `புதிய வாடிக்கையாளர் ${cleanNewName} — எவ்வளவு ரூபாய்?`;
        return {
          status: 'needs_clarification',
          parser_mode: parserMode,
          notice,
          message_ta: qTa,
          message_en: qEn,
          actions: resolved,
          cancellations,
          pending: buildClarification(
            actionIndex,
            'missing_amount',
            draft,
            remaining,
            resolved,
            qEn,
            qTa,
            [
              { label: '₹100', value: '100' },
              { label: '₹200', value: '200' },
              { label: '₹500', value: '500' },
            ]
          ),
        };
      }

      const pair = buildCustomerNamePair(cleanNewName);
      const amtPaise = draft.amount_paise ?? rupeesToPaise(draft.amount_inr);
      const amtText = formatPaiseInr(amtPaise);
      const itemsList =
        draft.items.length > 0 ? draft.items : [{ item: 'groceries', qty: 1, unit: 'unit' }];

      resolved.push({
        action_index: actionIndex,
        intent: 'khata_credit',
        idempotency_key: crypto.randomUUID(),
        customer_id: null,
        customer_name: pair.name_en,
        customer_name_ta: pair.name_ta,
        customer_area: draft.customer_area_hint || 'Local',
        is_new_customer: true,
        proposed_customer: {
          name_en: pair.name_en,
          name_ta: pair.name_ta,
          area: draft.customer_area_hint || 'Local',
          is_new: true,
        },
        current_balance_inr: 0,
        items: itemsList,
        amount_inr: paiseToRoundedRupees(amtPaise),
        amount_paise: amtPaise,
        bill_total_inr: draft.bill_total_inr ?? null,
        payment_mode: 'credit',
        confidence: effectiveConfidence,
        low_confidence: lowConfidence,
        requires_confirmation: true,
        summary_en: `New customer ${pair.name_en}, Rs ${amtText} credit`,
        summary_ta: `புதிய வாடிக்கையாளர் ${pair.name_ta}, ₹${amtText} கடன்`,
      });
      continue;
    }

    const matched = matchCustomersForDraft(draft, customers);

    if (matched.length === 0) {
      const cleanName = (draft.customer_name || '').trim();
      if (draft.intent === 'khata_credit' && cleanName && !/^#/.test(cleanName)) {
        const qEn = `Customer "${cleanName}" was not found. Create new customer "${cleanName}" or pick an existing customer:`;
        const qTa = `"${cleanName}" கணக்கு இல்லை. புதிய வாடிக்கையாளராக சேர்க்கவா அல்லது ஏற்கனவே உள்ளவரை தேர்ந்தெடுக்கவா?`;
        return {
          status: 'needs_clarification',
          parser_mode: parserMode,
          notice,
          message_ta: qTa,
          message_en: qEn,
          actions: resolved,
          cancellations,
          pending: buildClarification(
            actionIndex,
            'confirm_new_customer',
            draft,
            remaining,
            resolved,
            qEn,
            qTa,
            [
              { label: `New: ${cleanName}`, value: `new:${cleanName}` },
              ...customers.slice(0, 4).map((c) => ({
                label: `${c.name} (${c.area})`,
                value: `#${c.id}`,
              })),
            ],
            customers.map(toCandidate)
          ),
        };
      }

      const qEn = 'Which customer is this for?';
      const qTa = 'இது எந்த வாடிக்கையாளர் கணக்கு?';
      return {
        status: 'needs_clarification',
        parser_mode: parserMode,
        notice,
        message_ta: qTa,
        message_en: qEn,
        actions: resolved,
        cancellations,
        pending: buildClarification(
          actionIndex,
          'missing_customer',
          draft,
          remaining,
          resolved,
          qEn,
          qTa,
          customers.slice(0, 5).map((c) => ({
            label: `${c.name} (${c.area})`,
            value: `#${c.id}`,
          })),
          customers.map(toCandidate)
        ),
      };
    }

    if (matched.length > 1) {
      const candidates = matched.map(toCandidate);
      const streetListEn = candidates.map((c) => c.area).join(' or ');
      const streetListTa = candidates.map((c) => c.area).join(' / ');
      const qEn = `Two customers named ${matched[0].name} — which street: ${streetListEn}?`;
      const qTa = `${matched[0].name_ta} பெயரில் ${matched.length} பேர் உள்ளனர் — எந்த தெரு (${streetListTa})?`;
      return {
        status: 'needs_clarification',
        parser_mode: parserMode,
        notice,
        message_ta: qTa,
        message_en: qEn,
        actions: resolved,
        cancellations,
        pending: buildClarification(
          actionIndex,
          'disambiguate_customer',
          draft,
          remaining,
          resolved,
          qEn,
          qTa,
          candidates.map((c) => ({
            label: `${c.name} — ${c.area} • Due ₹${formatInr(c.balance_inr)}`,
            value: `#${c.id}`,
          })),
          candidates
        ),
      };
    }

    const customer = matched[0];

    if (
      draft.ambiguous_khata_type &&
      (draft.intent === 'khata_credit' || draft.intent === 'khata_repayment')
    ) {
      const qEn = `For ${customer.name} (${customer.area}): is this a Credit or a Repayment?`;
      const qTa = `${customer.name_ta} (${customer.area}) — இது கடனா (Credit) அல்லது பணம் கொடுத்ததா (Repayment)?`;
      return {
        status: 'needs_clarification',
        parser_mode: parserMode,
        notice,
        message_ta: qTa,
        message_en: qEn,
        actions: resolved,
        cancellations,
        pending: buildClarification(
          actionIndex,
          'missing_credit_or_repayment',
          draft,
          remaining,
          resolved,
          qEn,
          qTa,
          [
            { label: 'Credit (கடன்)', value: 'credit' },
            { label: 'Repayment (பணம் கொடுத்தார்)', value: 'repayment' },
          ]
        ),
      };
    }

    // Read-only: Balance query
    if (draft.intent === 'balance_query') {
      const bal = await query_customer_balance(customer.id, { pool, shop_id: shopId });
      resolved.push({
        action_index: actionIndex,
        intent: 'balance_query',
        idempotency_key: crypto.randomUUID(),
        customer_id: customer.id,
        customer_name: customer.name,
        customer_name_ta: customer.name_ta,
        customer_area: customer.area,
        current_balance_inr: bal.balance_inr,
        items: [],
        amount_inr: bal.balance_inr,
        amount_paise: bal.balance_paise,
        confidence: effectiveConfidence,
        low_confidence: false,
        requires_confirmation: false,
        summary_en: bal.message_en,
        summary_ta: bal.message_ta,
        read_only_result: {
          balance_inr: bal.balance_inr,
          balance_paise: bal.balance_paise,
          message_ta: bal.message_ta,
          message_en: bal.message_en,
        },
      });
      continue;
    }

    // Read-only: WhatsApp reminder
    if (draft.intent === 'whatsapp_reminder') {
      const reminder = await generate_whatsapp_reminder(customer.id, {
        pool,
        shop_id: shopId,
        shop_name: shopName,
      });
      resolved.push({
        action_index: actionIndex,
        intent: 'whatsapp_reminder',
        idempotency_key: crypto.randomUUID(),
        customer_id: customer.id,
        customer_name: customer.name,
        customer_name_ta: customer.name_ta,
        customer_area: customer.area,
        current_balance_inr: reminder.balance_inr,
        items: [],
        amount_inr: reminder.balance_inr,
        amount_paise: reminder.balance_paise,
        confidence: effectiveConfidence,
        low_confidence: false,
        requires_confirmation: false,
        summary_en: reminder.message_en,
        summary_ta: reminder.message_ta,
        read_only_result: {
          balance_inr: reminder.balance_inr,
          balance_paise: reminder.balance_paise,
          message_ta: reminder.message_ta,
          message_en: reminder.message_en,
          whatsapp_url: reminder.whatsapp_url,
        },
      });
      continue;
    }

    // Credit or Repayment
    if (!draft.amount_inr || draft.amount_inr <= 0) {
      const qEn = `How much for ${customer.name} (${customer.area})?`;
      const qTa = `${customer.name_ta} (${customer.area}) — எவ்வளவு ரூபாய்?`;
      return {
        status: 'needs_clarification',
        parser_mode: parserMode,
        notice,
        message_ta: qTa,
        message_en: qEn,
        actions: resolved,
        cancellations,
        pending: buildClarification(
          actionIndex,
          'missing_amount',
          draft,
          remaining,
          resolved,
          qEn,
          qTa,
          [
            { label: '₹100', value: '100' },
            { label: '₹200', value: '200' },
            { label: '₹450', value: '450' },
            { label: '₹500', value: '500' },
          ],
          [toCandidate(customer)]
        ),
      };
    }

    // Check if repayment exceeds customer's due balance
    if (draft.intent === 'khata_repayment' && draft.amount_inr > customer.balance_inr) {
      const qEn = `${customer.name} only owes Rs ${formatInr(customer.balance_inr)}, but repayment is Rs ${formatInr(draft.amount_inr)}. Enter a valid repayment amount:`;
      const qTa = `${customer.name_ta} பாக்கி ₹${formatInr(customer.balance_inr)} மட்டுமே. ₹${formatInr(draft.amount_inr)} அதைவிட அதிகம். சரியான தொகையைச் சொல்லவும்:`;
      return {
        status: 'needs_clarification',
        parser_mode: parserMode,
        notice,
        message_ta: qTa,
        message_en: qEn,
        actions: resolved,
        pending: buildClarification(
          actionIndex,
          'repayment_exceeds_due',
          draft,
          remaining,
          resolved,
          qEn,
          qTa,
          customer.balance_inr > 0
            ? [{ label: `Full ₹${formatInr(customer.balance_inr)}`, value: String(customer.balance_inr) }]
            : [{ label: 'Cancel', value: 'no' }]
        ),
      };
    }

    const amtPaise = draft.amount_paise ?? rupeesToPaise(draft.amount_inr);
    const amtText = formatPaiseInr(amtPaise);
    const itemsList =
      draft.items.length > 0
        ? draft.items
        : [
            {
              item: draft.intent === 'khata_repayment' ? 'repayment' : 'groceries',
              qty: 1,
              unit: 'unit',
            },
          ];

    resolved.push({
      action_index: actionIndex,
      intent: draft.intent,
      idempotency_key: crypto.randomUUID(),
      customer_id: customer.id,
      customer_name: customer.name,
      customer_name_ta: customer.name_ta,
      customer_area: customer.area,
      current_balance_inr: customer.balance_inr,
      items: itemsList,
      amount_inr: paiseToRoundedRupees(amtPaise),
      amount_paise: amtPaise,
      bill_total_inr: draft.bill_total_inr ?? null,
      payment_mode: draft.intent === 'khata_credit' ? 'credit' : draft.payment_mode || 'cash',
      confidence: effectiveConfidence,
      low_confidence: lowConfidence,
      requires_confirmation: true,
      summary_en:
        draft.intent === 'khata_credit'
          ? `${customer.name} (${customer.area}), Rs ${amtText} credit`
          : `${customer.name} (${customer.area}), Rs ${amtText} repayment`,
      summary_ta:
        draft.intent === 'khata_credit'
          ? `${customer.name_ta} (${customer.area}), ₹${amtText} கடன்`
          : `${customer.name_ta} (${customer.area}), ₹${amtText} திருப்பிச் செலுத்தல்`,
    });
  }

  const hasWrites = resolved.some((r) => r.requires_confirmation);
  if (!hasWrites) {
    return {
      status: 'completed_readonly',
      parser_mode: parserMode,
      notice,
      transcript,
      message_ta: resolved.map((r) => r.summary_ta).join(' '),
      message_en: resolved.map((r) => r.summary_en).join(' '),
      actions: resolved,
      cancellations,
      pending: null,
    };
  }

  return {
    status: 'ready',
    parser_mode: parserMode,
    notice,
    transcript,
    message_ta: resolved.map((r) => r.summary_ta).join(' + ') + '. சரியா?',
    message_en: resolved.map((r) => r.summary_en).join(' + ') + '. Correct?',
    actions: resolved,
    cancellations,
    pending: null,
  };
}
