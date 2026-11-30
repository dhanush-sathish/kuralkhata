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
  cancel_phrases?: string[];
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
    { canonical: 'toor dal', tamil: 'பருப்பு', defaultUnit: 'kg', defaultPriceInr: 160, synonyms: ['பருப்பு', 'toor dal', 'dal'] },
    { canonical: 'onion', tamil: 'வெங்காயம்', defaultUnit: 'kg', defaultPriceInr: 45, synonyms: ['வெங்காயம்', 'onion'] },
    { canonical: 'tomato', tamil: 'தக்காளி', defaultUnit: 'kg', defaultPriceInr: 40, synonyms: ['தக்காளி', 'tomato'] },
    { canonical: 'wheat flour', tamil: 'கோதுமை மாவு', defaultUnit: 'kg', defaultPriceInr: 55, synonyms: ['கோதுமை மாவு', 'ஆட்டா', 'atta', 'wheat flour'] },
    { canonical: 'sugar', tamil: 'சீனி', defaultUnit: 'kg', defaultPriceInr: 48, synonyms: ['சீனி', 'சர்க்கரை', 'cheeni', 'sugar'] },
    { canonical: 'curd', tamil: 'தயிர்', defaultUnit: 'packet', defaultPriceInr: 30, synonyms: ['தயிர்', 'thayir', 'dahi', 'curd'] },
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
  cancel_phrases: ['வேண்டாம்', 'cancel பண்ணுங்க', 'नहीं', 'vendam', 'cancel', 'nahi'],
  fillers: ['ஆ', 'ம்ம்', 'அப்புறம்', 'இன்னும்', 'சரி'],
  customer_aliases: {},
};

let cachedSkillMd: { mtimeMs: number; content: string } | null = null;
let cachedLexicon: { mtimeMs: number; content: TamilShopLexicon } | null = null;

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
  const dir = resolveSkillDir();
  if (dir) {
    const filePath = path.join(dir, 'SKILL.md');
    if (fs.existsSync(filePath)) {
      try {
        const stat = fs.statSync(filePath);
        if (cachedSkillMd && cachedSkillMd.mtimeMs === stat.mtimeMs) {
          return cachedSkillMd.content;
        }
        const content = fs.readFileSync(filePath, 'utf8');
        cachedSkillMd = { mtimeMs: stat.mtimeMs, content };
        return content;
      } catch {
        // fall through to cached or fallback
      }
    }
  }
  return (
    cachedSkillMd?.content ||
    'You extract structured grocery shop ledger JSON from Tamil, Tanglish, or English speech. Strip fillers, convert spoken Tamil numbers/fractions, preserve all items, record mid-sentence cancellations, and never invent missing values.'
  );
}

export function saveTamilSkillPrompt(content: string): { saved: boolean; content: string } {
  const trimmed = content.trim();
  const dir = resolveSkillDir();
  if (dir) {
    const filePath = path.join(dir, 'SKILL.md');
    fs.writeFileSync(filePath, `${trimmed}\n`, 'utf8');
    const stat = fs.statSync(filePath);
    cachedSkillMd = { mtimeMs: stat.mtimeMs, content: `${trimmed}\n` };
    return { saved: true, content: cachedSkillMd.content };
  }
  cachedSkillMd = { mtimeMs: Date.now(), content: `${trimmed}\n` };
  return { saved: false, content: cachedSkillMd.content };
}

export function loadTamilLexicon(): TamilShopLexicon {
  const dir = resolveSkillDir();
  if (dir) {
    const filePath = path.join(dir, 'lexicon.json');
    if (fs.existsSync(filePath)) {
      try {
        const stat = fs.statSync(filePath);
        if (cachedLexicon && cachedLexicon.mtimeMs === stat.mtimeMs) {
          return cachedLexicon.content;
        }
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as TamilShopLexicon;
        cachedLexicon = { mtimeMs: stat.mtimeMs, content: parsed };
        return parsed;
      } catch (err) {
        console.warn('[skill] Failed to parse lexicon.json, using fallback:', err);
      }
    }
  }
  return cachedLexicon?.content || FALLBACK_LEXICON;
}
