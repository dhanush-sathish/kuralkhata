import crypto from 'node:crypto';
import type pg from 'pg';
import type {
  CustomerCandidate,
  CustomerWithBalance,
  ParsedActionDraft,
  PendingClarification,
  ResolvedAction,
  VoiceParsedCancellation,
} from '../types.js';
import { formatInr, formatItemsSummary } from '../utils/format.js';
import {
  generate_whatsapp_reminder,
  list_customers,
  query_customer_balance,
} from './ledger.js';
import { extractAreaHint, normalizeAscii, stripCustomerSuffixes } from './parser.js';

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
  candidates?: CustomerCandidate[]
): PendingClarification {
  return {
    action_index: actionIndex,
    reason,
    draft,
    remaining_drafts: remaining,
    resolved_actions: resolved,
    candidates,
    question_en: questionEn,
    question_ta: questionTa,
    quick_replies: quickReplies,
  };
}

function applyShortAnswerToPending(
  shortText: string,
  pending: PendingClarification,
  customers: CustomerWithBalance[]
): { updatedDraft: ParsedActionDraft; cancel?: boolean } {
  const trimmed = shortText.trim();
  const norm = normalizeAscii(trimmed);

  if (/^(illa|vendam|no|cancel|stop)$/i.test(norm) || /^(இல்லை|வேண்டாம்)$/.test(trimmed)) {
    return { updatedDraft: pending.draft, cancel: true };
  }

  const draft: ParsedActionDraft = { ...pending.draft };

  if (pending.reason === 'disambiguate_customer' || pending.reason === 'missing_customer') {
    const hashMatch = trimmed.match(/#(\d+)/);
    if (hashMatch) {
      const id = Number(hashMatch[1]);
      const found = customers.find((c) => c.id === id);
      if (found) {
        draft.customer_name = `#${found.id}`;
        draft.customer_area_hint = found.area;
        draft.confidence = Math.max(draft.confidence, 0.9);
        return { updatedDraft: draft };
      }
    }
    if (pending.candidates && /^\d+$/.test(norm)) {
      const idx = Number(norm) - 1;
      if (pending.candidates[idx]) {
        draft.customer_name = `#${pending.candidates[idx].id}`;
        draft.customer_area_hint = pending.candidates[idx].area;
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
        draft.confidence = Math.max(draft.confidence, 0.9);
        return { updatedDraft: draft };
      }
    }
    draft.customer_name = trimmed;
    draft.raw_clause = `${draft.raw_clause} ${trimmed}`;
    draft.confidence = Math.max(draft.confidence, 0.85);
    return { updatedDraft: draft };
  }

  if (pending.reason === 'missing_amount' || pending.reason === 'repayment_exceeds_due') {
    const numMatch = trimmed.replace(/,/g, '').match(/\d+/);
    if (numMatch) {
      draft.amount_inr = Number(numMatch[0]);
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
  shopName: string;
  drafts: ParsedActionDraft[];
  cancellations?: VoiceParsedCancellation[];
  sttConfidence?: number;
  pendingContext?: PendingClarification | null;
  rawText: string;
  transcript?: string | null;
  parserMode: 'gemini' | 'rules';
  notice: string | null;
}): Promise<ParseResolveResponse> {
  const {
    pool,
    shopName,
    sttConfidence,
    pendingContext,
    rawText,
    transcript = null,
    parserMode,
    notice,
    cancellations = [],
  } = params;
  const customers = await list_customers('', { pool });

  // Handle short-answer continuation if pendingContext was supplied
  let draftsToProcess: ParsedActionDraft[];
  let alreadyResolved: ResolvedAction[] = [];
  let startIndex = 0;

  if (pendingContext) {
    const shortApplied = applyShortAnswerToPending(rawText, pendingContext, customers);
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
    draftsToProcess = [shortApplied.updatedDraft, ...pendingContext.remaining_drafts];
    alreadyResolved = [...pendingContext.resolved_actions];
    startIndex = pendingContext.action_index;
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
    const draft = draftsToProcess[i];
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

      resolved.push({
        action_index: actionIndex,
        intent: 'add_customer',
        idempotency_key: crypto.randomUUID(),
        customer_id: null,
        customer_name: cleanNewName,
        customer_name_ta: cleanNewName,
        customer_area: draft.customer_area_hint || 'Local',
        is_new_customer: true,
        items: [],
        confidence: effectiveConfidence,
        low_confidence: lowConfidence,
        requires_confirmation: true,
        summary_en: `Add new customer: ${cleanNewName}`,
        summary_ta: `புதிய வாடிக்கையாளர் சேர்: ${cleanNewName}`,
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
      const amtText = formatInr(draft.amount_inr);
      resolved.push({
        action_index: actionIndex,
        intent: 'general_sale',
        idempotency_key: crypto.randomUUID(),
        items: draft.items.length > 0 ? draft.items : [{ item: 'groceries', qty: 1, unit: 'unit' }],
        amount_inr: draft.amount_inr,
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

      const amtText = formatInr(draft.amount_inr);
      const itemsList =
        draft.items.length > 0 ? draft.items : [{ item: 'groceries', qty: 1, unit: 'unit' }];

      resolved.push({
        action_index: actionIndex,
        intent: 'khata_credit',
        idempotency_key: crypto.randomUUID(),
        customer_id: null,
        customer_name: cleanNewName,
        customer_name_ta: cleanNewName,
        customer_area: draft.customer_area_hint || 'Local',
        is_new_customer: true,
        current_balance_inr: 0,
        items: itemsList,
        amount_inr: draft.amount_inr,
        payment_mode: 'credit',
        confidence: effectiveConfidence,
        low_confidence: lowConfidence,
        requires_confirmation: true,
        summary_en: `New customer ${cleanNewName}, Rs ${amtText} credit`,
        summary_ta: `புதிய வாடிக்கையாளர் ${cleanNewName}, ₹${amtText} கடன்`,
      });
      continue;
    }

    const matched = matchCustomersForDraft(draft, customers);

    if (matched.length === 0) {
      const qEn = 'Which customer is this for?';
      const qTa = 'இது எந்த வாடிக்கையாளர் கணக்கு?';
      return {
        status: 'needs_clarification',
        parser_mode: parserMode,
        notice,
        message_ta: qTa,
        message_en: qEn,
        actions: resolved,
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
      const bal = await query_customer_balance(customer.id, { pool });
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
        confidence: effectiveConfidence,
        low_confidence: false,
        requires_confirmation: false,
        summary_en: bal.message_en,
        summary_ta: bal.message_ta,
        read_only_result: {
          balance_inr: bal.balance_inr,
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
        confidence: effectiveConfidence,
        low_confidence: false,
        requires_confirmation: false,
        summary_en: reminder.message_en,
        summary_ta: reminder.message_ta,
        read_only_result: {
          balance_inr: reminder.balance_inr,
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

    const amtText = formatInr(draft.amount_inr);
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
      amount_inr: draft.amount_inr,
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
