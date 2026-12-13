import type { PriceListMap, TamilShopLexicon } from '../types';

export const LEXICON_STORAGE_KEY = 'kuralkhata.lexicon.v1';
export const PRICELIST_STORAGE_KEY = 'kuralkhata.pricelist.v1';
export const SETTINGS_STORAGE_KEY = 'kuralkhata.settings.v1';

export const DEFAULT_LEXICON: TamilShopLexicon = {
  version: '1.0.0',
  region: 'Tamil Nadu (Kongu: Tiruppur, Coimbatore, Erode + Madurai, Chennai)',
  numbers: {
    ஒண்ணு: 1,
    ஒன்று: 1,
    ஒரு: 1,
    ரெண்டு: 2,
    இரண்டு: 2,
    மூணு: 3,
    மூன்று: 3,
    நாலு: 4,
    நான்கு: 4,
    அஞ்சு: 5,
    ஐந்து: 5,
    ஆறு: 6,
    ஏழு: 7,
    எட்டு: 8,
    ஒம்போது: 9,
    ஒன்பது: 9,
    பத்து: 10,
    இருபது: 20,
    முப்பது: 30,
    ஐம்பது: 50,
    நூறு: 100,
    இருநூறு: 200,
    ஆயிரம்: 1000,
  },
  fractions: {
    ஒன்றரை: 1.5,
    இரண்டரை: 2.5,
    முக்கால்: 0.75,
    அரை: 0.5,
    கால்: 0.25,
  },
  units: {
    கிலோ: 'kg',
    கிராம்: 'g',
    லிட்டர்: 'litre',
    பாக்கெட்: 'packet',
    டஜன்: 'dozen',
    மூட்டை: 'bag',
  },
  items: [
    { canonical: 'rice', tamil: 'அரிசி', defaultUnit: 'kg', defaultPriceInr: 65, synonyms: ['அரிசி', 'arisi', 'arici', 'rice', 'चावल'] },
    { canonical: 'raw rice', tamil: 'பச்சரிசி', defaultUnit: 'kg', defaultPriceInr: 62, synonyms: ['பச்சரிசி', 'பச்சை அரிசி', 'pacharisi', 'pachcharisi', 'पचरसी', 'raw rice'] },
    { canonical: 'toor dal', tamil: 'பருப்பு', defaultUnit: 'kg', defaultPriceInr: 160, synonyms: ['பருப்பு', 'paruppu', 'parupu', 'parppu', 'perppu', 'tur dal', 'toor dal', 'dal', 'दाल'] },
    { canonical: 'chana dal', tamil: 'கடலைப்பருப்பு', defaultUnit: 'kg', defaultPriceInr: 110, synonyms: ['கடலைப்பருப்பு', 'கடலை பருப்பு', 'kadalai paruppu', 'chana dal', 'bengal gram', 'चना दाल', 'बेंगाल', 'बंगाल'] },
    { canonical: 'onion', tamil: 'வெங்காயம்', defaultUnit: 'kg', defaultPriceInr: 45, synonyms: ['வெங்காயம்', 'vengayam', 'onion', 'प्याज'] },
    { canonical: 'tomato', tamil: 'தக்காளி', defaultUnit: 'kg', defaultPriceInr: 40, synonyms: ['தக்காளி', 'thakkali', 'thakali', 'takali', 'tomato', 'टमाटर', 'तकली', 'तक्काली'] },
    { canonical: 'cooking oil', tamil: 'எண்ணெய்', defaultUnit: 'litre', defaultPriceInr: 185, synonyms: ['எண்ணெய்', 'ennai', 'enai', 'cooking oil', 'oil'] },
    { canonical: 'sugar', tamil: 'சீனி', defaultUnit: 'kg', defaultPriceInr: 48, synonyms: ['சீனி', 'சர்க்கரை', 'seeni', 'sakkarai', 'cheeni', 'sugar'] },
    { canonical: 'salt', tamil: 'உப்பு', defaultUnit: 'packet', defaultPriceInr: 25, synonyms: ['உப்பு', 'uppu', 'salt'] },
    { canonical: 'milk', tamil: 'பால்', defaultUnit: 'packet', defaultPriceInr: 45, synonyms: ['பால்', 'paal', 'milk'] },
    { canonical: 'curd', tamil: 'தயிர்', defaultUnit: 'packet', defaultPriceInr: 30, synonyms: ['தயிர்', 'thayir', 'dahi', 'curd'] },
    { canonical: 'maida', tamil: 'மைதா', defaultUnit: 'kg', defaultPriceInr: 50, synonyms: ['மைதா', 'maida'] },
    { canonical: 'rava', tamil: 'ரவை', defaultUnit: 'kg', defaultPriceInr: 60, synonyms: ['ரவை', 'rava', 'sooji'] },
    { canonical: 'coffee', tamil: 'காபித்தூள்', defaultUnit: 'packet', defaultPriceInr: 120, synonyms: ['காபித்தூள்', 'காபி', 'coffee'] },
    { canonical: 'tea', tamil: 'டீத்தூள்', defaultUnit: 'packet', defaultPriceInr: 110, synonyms: ['டீத்தூள்', 'டீ', 'tea'] },
    { canonical: 'soap', tamil: 'சோப்பு', defaultUnit: 'piece', defaultPriceInr: 35, synonyms: ['சோப்பு', 'soap'] },
    { canonical: 'chilli powder', tamil: 'மிளகாய்த்தூள்', defaultUnit: 'packet', defaultPriceInr: 90, synonyms: ['மிளகாய்த்தூள்', 'chilli powder'] },
    { canonical: 'wheat flour', tamil: 'கோதுமை மாவு', defaultUnit: 'kg', defaultPriceInr: 55, synonyms: ['கோதுமை மாவு', 'ஆட்டா', 'atta', 'wheat flour'] },
    { canonical: 'tamarind', tamil: 'புளி', defaultUnit: 'kg', defaultPriceInr: 160, synonyms: ['புளி', 'puli', 'tamarind'] },
    { canonical: 'egg', tamil: 'முட்டை', defaultUnit: 'dozen', defaultPriceInr: 84, synonyms: ['முட்டை', 'egg'] },
    { canonical: 'biscuit', tamil: 'பிஸ்கட்', defaultUnit: 'packet', defaultPriceInr: 20, synonyms: ['பிஸ்கட்', 'biscuit'] },
    { canonical: 'noodles', tamil: 'நூடுல்ஸ்', defaultUnit: 'packet', defaultPriceInr: 15, synonyms: ['நூடுல்ஸ்', 'நூடில்ஸ்', 'noodles', 'noodle', 'नूडल्स'] },
    { canonical: 'Maggi Noodles', tamil: 'மேகி நூடுல்ஸ்', defaultUnit: 'packet', defaultPriceInr: 14, synonyms: ['மேகி நூடுல்ஸ்', 'மேக்கி நூடுல்ஸ்', 'மேகி', 'மேக்கி', 'maggi noodles', 'maggie noodles', 'maggi', 'maggie', 'मैगी'] },
    { canonical: 'YiPPee! Noodles', tamil: 'யிப்பி நூடுல்ஸ்', defaultUnit: 'packet', defaultPriceInr: 15, synonyms: ['யிப்பி நூடுல்ஸ்', 'இப்பி நூடுல்ஸ்', 'யிப்பி', 'இப்பி', 'yippee! noodles', 'yippee noodles', 'yuppie noodles', 'yippie noodles', 'yippee', 'yuppie', 'yippie', 'यिप्पी'] },
  ],
  money_words: ['ரூபா', 'ரூவா', 'ரூபாய்', 'rupees', 'rs'],
  intents: {
    credit: ['கடன்', 'பாக்கி', 'எழுதிக்கோ', 'போடு', 'credit', 'kanakla', 'kanakkula', 'pathipode'],
    repayment: ['குடுத்தாங்க', 'வந்துச்சு', 'கட்டிட்டாங்க', 'paid'],
    cash: ['கேஷ்', 'ரொக்கம்', 'cash'],
    upi: ['யுபிஐ', 'ஜிபே', 'upi'],
    balance_query: ['எவ்வளவு பாக்கி', 'baakki evlo', 'balance'],
    whatsapp_reminder: ['வாட்ஸ்அப்', 'ரிமைண்டர்', 'whatsapp'],
    undo: ['ரத்து', 'undo'],
  },
  fillers: ['ஆ', 'ம்ம்', 'அப்புறம்', 'இன்னும்', 'சரி'],
  customer_aliases: {
    Murugan: ['முருகன்', 'murugan'],
    Selvi: ['செல்வி', 'selvi'],
    Karthik: ['கார்த்திக்', 'karthik'],
    Anwar: ['அன்வர்', 'anwar'],
  },
};

export function buildDefaultPriceList(lexicon: TamilShopLexicon): PriceListMap {
  const map: PriceListMap = {};
  for (const it of lexicon.items) {
    map[it.canonical] = {
      unitPrice: it.defaultPriceInr,
      unit: it.defaultUnit,
      tamil: it.tamil,
    };
  }
  return map;
}

export function loadStoredLexicon(): TamilShopLexicon {
  try {
    const raw = window.localStorage.getItem(LEXICON_STORAGE_KEY);
    if (!raw) return DEFAULT_LEXICON;
    const parsed = JSON.parse(raw) as TamilShopLexicon;
    if (parsed && Array.isArray(parsed.items) && parsed.numbers && parsed.fractions) {
      return parsed;
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_LEXICON;
}

export function saveStoredLexicon(lex: TamilShopLexicon): void {
  try {
    window.localStorage.setItem(LEXICON_STORAGE_KEY, JSON.stringify(lex));
  } catch {
    // ignore
  }
}

export function loadStoredPriceList(lexicon: TamilShopLexicon): PriceListMap {
  const defaults = buildDefaultPriceList(lexicon);
  try {
    const raw = window.localStorage.getItem(PRICELIST_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as PriceListMap;
    return { ...defaults, ...parsed };
  } catch {
    return defaults;
  }
}

export function saveStoredPriceList(priceList: PriceListMap): void {
  try {
    window.localStorage.setItem(PRICELIST_STORAGE_KEY, JSON.stringify(priceList));
  } catch {
    // ignore
  }
}

export function getTamilItemLabel(canonical: string, lexicon: TamilShopLexicon, priceList?: PriceListMap): string {
  const keyLower = canonical.trim().toLowerCase();
  const fromPrice =
    priceList?.[canonical]?.tamil ||
    (priceList &&
      Object.entries(priceList).find(([k]) => k.toLowerCase() === keyLower)?.[1]?.tamil);
  if (fromPrice) return fromPrice;
  const found = lexicon.items.find(
    (i) =>
      i.canonical.toLowerCase() === keyLower ||
      i.synonyms.some((s) => s.toLowerCase() === keyLower)
  );
  return found?.tamil || canonical;
}

export function getTamilUnitLabel(unit: string): string {
  switch (unit) {
    case 'kg':
      return 'கிலோ';
    case 'g':
      return 'கிராம்';
    case 'litre':
      return 'லிட்டர்';
    case 'ml':
      return 'மில்லி';
    case 'packet':
      return 'பாக்கெட்';
    case 'dozen':
      return 'டஜன்';
    case 'bag':
      return 'மூட்டை';
    case 'piece':
      return 'பீஸ்';
    case 'bottle':
      return 'பாட்டில்';
    default:
      return unit;
  }
}

function levenshtein(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const temp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = temp;
    }
  }
  return prev[b.length];
}

export function findCatalogPriceEntry(
  itemName: string,
  priceList: PriceListMap,
  lexicon: TamilShopLexicon = DEFAULT_LEXICON
): { canonical: string; unitPrice: number; unit: string; tamil: string } | null {
  const clean = itemName.trim().toLowerCase();
  if (priceList[itemName]) {
    return { canonical: itemName, ...priceList[itemName] };
  }
  const directLower = Object.entries(priceList).find(([k]) => k.toLowerCase() === clean);
  if (directLower) {
    return { canonical: directLower[0], ...directLower[1] };
  }
  const lexMatch = lexicon.items.find(
    (it) =>
      it.canonical.toLowerCase() === clean ||
      it.synonyms.some((s) => s.toLowerCase() === clean)
  );
  if (lexMatch) {
    const fromPrice = priceList[lexMatch.canonical];
    if (fromPrice) {
      return { canonical: lexMatch.canonical, ...fromPrice };
    }
    return {
      canonical: lexMatch.canonical,
      unitPrice: lexMatch.defaultPriceInr,
      unit: lexMatch.defaultUnit,
      tamil: lexMatch.tamil,
    };
  }
  if (/^[a-z]{5,}$/.test(clean)) {
    const maxDist = clean.length >= 6 ? 2 : 1;
    let best: { item: (typeof lexicon.items)[number]; dist: number } | null = null;
    for (const it of lexicon.items) {
      for (const syn of [it.canonical, ...it.synonyms]) {
        const s = syn.toLowerCase();
        if (!/^[a-z]{4,}$/.test(s)) continue;
        const d = levenshtein(clean, s);
        if (d <= maxDist && (!best || d < best.dist)) {
          best = { item: it, dist: d };
        }
      }
    }
    if (best) {
      const fromPrice = priceList[best.item.canonical];
      if (fromPrice) {
        return { canonical: best.item.canonical, ...fromPrice };
      }
      return {
        canonical: best.item.canonical,
        unitPrice: best.item.defaultPriceInr,
        unit: best.item.defaultUnit,
        tamil: best.item.tamil,
      };
    }
  }
  return null;
}

export function resolvePriceEntry(
  itemName: string,
  priceList: PriceListMap,
  lexicon: TamilShopLexicon = DEFAULT_LEXICON
): { canonical: string; unitPrice: number; unit: string; tamil: string } {
  return (
    findCatalogPriceEntry(itemName, priceList, lexicon) ?? {
      canonical: itemName,
      unitPrice: 0,
      unit: 'unit',
      tamil: itemName,
    }
  );
}

function isCompatibleUnitPair(catalogUnitRaw: string, spokenUnitRaw: string): boolean {
  const c = catalogUnitRaw.trim().toLowerCase();
  const s = spokenUnitRaw.trim().toLowerCase();
  if (c === s) return true;
  if ((c === 'kg' && s === 'g') || (c === 'g' && s === 'kg')) return true;
  if ((c === 'litre' && s === 'ml') || (c === 'ml' && s === 'litre')) return true;
  if ((c === 'bag' && s === 'kg') || (c === 'kg' && s === 'bag')) return true;
  return false;
}

export function calculateRowPrice(
  canonicalItem: string,
  qty: number,
  unit: string,
  priceList: PriceListMap,
  lexicon: TamilShopLexicon = DEFAULT_LEXICON
): {
  unitPrice: number;
  lineTotal: number;
  priceUnknown: boolean;
  priceReason?: 'unknown_item' | 'unit_mismatch';
} {
  const entry = findCatalogPriceEntry(canonicalItem, priceList, lexicon);
  if (!entry || entry.unitPrice <= 0) {
    return {
      unitPrice: 0,
      lineTotal: 0,
      priceUnknown: true,
      priceReason: 'unknown_item',
    };
  }
  if (!isCompatibleUnitPair(entry.unit, unit)) {
    return {
      unitPrice: 0,
      lineTotal: 0,
      priceUnknown: true,
      priceReason: 'unit_mismatch',
    };
  }

  const c = entry.unit.trim().toLowerCase();
  const s = unit.trim().toLowerCase();
  const unitPrice = entry.unitPrice;
  let multiplier = qty;
  if (s === 'g' && c === 'kg') {
    multiplier = qty / 1000;
  } else if (s === 'kg' && c === 'g') {
    multiplier = qty * 1000;
  } else if (s === 'ml' && c === 'litre') {
    multiplier = qty / 1000;
  } else if (s === 'litre' && c === 'ml') {
    multiplier = qty * 1000;
  } else if (s === 'bag' && c === 'kg') {
    multiplier = qty * 25;
  } else if (s === 'kg' && c === 'bag') {
    multiplier = qty / 25;
  }
  const lineTotal = Math.max(1, Math.round(unitPrice * multiplier));
  return { unitPrice, lineTotal, priceUnknown: false };
}

/**
 * Normalizes a transcript using the active user-editable lexicon before sending to /api/parse
 * (removes fillers & applies custom item/number mappings from Settings).
 */
export function normalizeTranscriptWithLexicon(raw: string, lexicon: TamilShopLexicon): string {
  const cleanedPunct = raw.replace(/\.{2,}|…/g, ' ');
  const fillerSet = new Set(
    lexicon.fillers.map((f) => f.replace(/\.+$/g, '').trim().toLowerCase())
  );

  const tokens = cleanedPunct.trim().split(/\s+/);
  if (tokens.length <= 1) return raw.trim();

  const out: string[] = [];
  for (const tok of tokens) {
    const core = tok.replace(/^[,;!?]+|[,;!?]+$/g, '');
    if (fillerSet.has(core.toLowerCase()) || fillerSet.has(core)) {
      if (tok.endsWith(',') && out.length > 0 && !out[out.length - 1].endsWith(',')) {
        out[out.length - 1] = `${out[out.length - 1]},`;
      }
      continue;
    }
    out.push(tok);
  }
  return out.join(' ').replace(/\s+/g, ' ').trim();
}
