import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface LexiconItemEntry {
  canonical: string;
  tamil: string;
  defaultUnit: string;
  defaultPriceInr: number;
  synonyms: string[];
}

export interface TamilShopLexicon {
  version: string;
  region: string;
  numbers: Record<string, number>;
  fractions: Record<string, number>;
  units: Record<string, string>;
  items: LexiconItemEntry[];
  money_words: string[];
  intents: {
    credit: string[];
    repayment: string[];
    cash: string[];
    upi: string[];
    balance_query: string[];
    whatsapp_reminder: string[];
    undo: string[];
  };
  fillers: string[];
  customer_aliases: Record<string, string[]>;
}

const FALLBACK_LEXICON: TamilShopLexicon = {
  version: '1.0.0',
  region: 'Tamil Nadu',
  numbers: {
    ஒண்ணு: 1,
    ரெண்டு: 2,
    மூணு: 3,
    நாலு: 4,
    அஞ்சு: 5,
    ஆறு: 6,
    ஏழு: 7,
    எட்டு: 8,
    ஒம்போது: 9,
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
    { canonical: 'rice', tamil: 'அரிசி', defaultUnit: 'kg', defaultPriceInr: 65, synonyms: ['அரிசி', 'rice'] },
    { canonical: 'toor dal', tamil: 'பருப்பு', defaultUnit: 'kg', defaultPriceInr: 160, synonyms: ['பருப்பு', 'toor dal'] },
    { canonical: 'onion', tamil: 'வெங்காயம்', defaultUnit: 'kg', defaultPriceInr: 45, synonyms: ['வெங்காயம்', 'onion'] },
    { canonical: 'tomato', tamil: 'தக்காளி', defaultUnit: 'kg', defaultPriceInr: 40, synonyms: ['தக்காளி', 'tomato'] },
  ],
  money_words: ['ரூபா', 'ரூவா', 'ரூபாய்', 'rupees', 'rs'],
  intents: {
    credit: ['கடன்', 'பாக்கி', 'எழுதிக்கோ', 'போடு', 'credit'],
    repayment: ['குடுத்தாங்க', 'வந்துச்சு', 'கட்டிட்டாங்க', 'paid'],
    cash: ['கேஷ்', 'ரொக்கம்', 'cash'],
    upi: ['யுபிஐ', 'ஜிபே', 'upi'],
    balance_query: ['எவ்வளவு பாக்கி', 'balance'],
    whatsapp_reminder: ['வாட்ஸ்அப்', 'whatsapp', 'reminder'],
    undo: ['ரத்து', 'undo'],
  },
  fillers: ['ஆ', 'ம்ம்', 'அப்புறம்', 'இன்னும்', 'சரி'],
  customer_aliases: {},
};

let cachedSkillMd: string | null = null;
let cachedLexicon: TamilShopLexicon | null = null;

function resolveSkillDir(): string | null {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, '../../../skills/tamil-shop-speech'),
    path.resolve(currentDir, '../../skills/tamil-shop-speech'),
    path.resolve(process.cwd(), 'skills/tamil-shop-speech'),
    path.resolve(process.cwd(), '../skills/tamil-shop-speech'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'lexicon.json'))) {
      return dir;
    }
  }
  return null;
}

export function loadTamilSkillPrompt(): string {
  if (cachedSkillMd !== null) return cachedSkillMd;
  const dir = resolveSkillDir();
  if (dir) {
    const filePath = path.join(dir, 'SKILL.md');
    if (fs.existsSync(filePath)) {
      cachedSkillMd = fs.readFileSync(filePath, 'utf8');
      return cachedSkillMd;
    }
  }
  cachedSkillMd =
    'You extract structured grocery shop ledger actions from Tamil, Tanglish, or English speech. Strip fillers, convert spoken Tamil numbers/fractions, preserve all items in a multi-item list, and never invent missing amounts.';
  return cachedSkillMd;
}

export function loadTamilLexicon(): TamilShopLexicon {
  if (cachedLexicon !== null) return cachedLexicon;
  const dir = resolveSkillDir();
  if (dir) {
    const filePath = path.join(dir, 'lexicon.json');
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as TamilShopLexicon;
        cachedLexicon = parsed;
        return cachedLexicon;
      } catch (err) {
        console.warn('[skill] Failed to parse lexicon.json, using fallback:', err);
      }
    }
  }
  cachedLexicon = FALLBACK_LEXICON;
  return cachedLexicon;
}
