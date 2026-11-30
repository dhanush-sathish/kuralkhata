import { ArrowLeft, Check, Download, Plus, RefreshCw, RotateCcw, Upload, Volume2, VolumeX } from 'lucide-react';
import { ChangeEvent, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import type { SpeechLang } from '../hooks/useSpeech';
import type { ApiMeta, PriceListMap, TamilShopLexicon } from '../types';

interface SettingsPanelProps {
  meta: ApiMeta | null;
  lang: SpeechLang;
  voiceEnabled: boolean;
  hasTamilVoice: boolean;
  priceList: PriceListMap;
  lexicon: TamilShopLexicon;
  resettingDemo: boolean;
  onBack: () => void;
  onLangChange: (lang: SpeechLang) => void;
  onVoiceEnabledChange: (enabled: boolean) => void;
  onPriceListChange: (next: PriceListMap) => void;
  onResetPriceList: () => void;
  onLexiconChange: (next: TamilShopLexicon) => void;
  onResetLexicon: () => void;
  onResetDemo: () => void;
}

export function SettingsPanel({
  meta,
  lang,
  voiceEnabled,
  hasTamilVoice,
  priceList,
  lexicon,
  resettingDemo,
  onBack,
  onLangChange,
  onVoiceEnabledChange,
  onPriceListChange,
  onResetPriceList,
  onLexiconChange,
  onResetLexicon,
  onResetDemo,
}: SettingsPanelProps) {
  const [newItemKey, setNewItemKey] = useState('');
  const [newItemTamil, setNewItemTamil] = useState('');
  const [newItemUnit, setNewItemUnit] = useState('kg');
  const [newItemPrice, setNewItemPrice] = useState('50');

  const [lexiconJsonText, setLexiconJsonText] = useState(() => JSON.stringify(lexicon, null, 2));
  const [lexiconMsg, setLexiconMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [skillPromptText, setSkillPromptText] = useState('');
  const [skillPromptMsg, setSkillPromptMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [savingSkillPrompt, setSavingSkillPrompt] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    api
      .getSkillPrompt()
      .then((res) => setSkillPromptText(res.content))
      .catch(() => {
        // ignore if unreachable
      });
  }, []);

  const handleSaveSkillPrompt = async () => {
    if (!skillPromptText.trim()) return;
    setSavingSkillPrompt(true);
    setSkillPromptMsg(null);
    try {
      const res = await api.updateSkillPrompt(skillPromptText);
      setSkillPromptText(res.content);
      setSkillPromptMsg({
        tone: 'ok',
        text: res.saved ? 'SKILL.md updated for Gemini parsing.' : 'Updated in memory for this session.',
      });
    } catch (err) {
      setSkillPromptMsg({
        tone: 'err',
        text: err instanceof Error ? err.message : 'Failed to save SKILL.md',
      });
    } finally {
      setSavingSkillPrompt(false);
    }
  };

  const handlePriceEdit = (canonical: string, rawVal: string) => {
    const num = Number.parseInt(rawVal, 10);
    if (!Number.isFinite(num) || num <= 0) return;
    const existing = priceList[canonical];
    if (!existing) return;
    onPriceListChange({
      ...priceList,
      [canonical]: { ...existing, unitPrice: num },
    });
  };

  const handleAddPriceItem = () => {
    const key = newItemKey.trim().toLowerCase();
    const ta = newItemTamil.trim() || key;
    const price = Number.parseInt(newItemPrice, 10);
    if (!key || !Number.isFinite(price) || price <= 0) return;

    onPriceListChange({
      ...priceList,
      [key]: { unitPrice: price, unit: newItemUnit, tamil: ta },
    });

    // Also register synonym in active lexicon so voice/text immediately recognizes it
    const existsInLex = lexicon.items.some((i) => i.canonical === key);
    if (!existsInLex) {
      const nextLex: TamilShopLexicon = {
        ...lexicon,
        items: [
          ...lexicon.items,
          {
            canonical: key,
            tamil: ta,
            defaultUnit: newItemUnit,
            defaultPriceInr: price,
            synonyms: Array.from(new Set([ta, key])),
          },
        ],
      };
      onLexiconChange(nextLex);
      setLexiconJsonText(JSON.stringify(nextLex, null, 2));
    }

    setNewItemKey('');
    setNewItemTamil('');
    setNewItemPrice('50');
  };

  const handleSaveLexiconText = () => {
    try {
      const parsed = JSON.parse(lexiconJsonText) as TamilShopLexicon;
      if (!parsed || !Array.isArray(parsed.items) || !parsed.numbers || !parsed.fractions) {
        setLexiconMsg({
          tone: 'err',
          text: 'Invalid lexicon JSON: must include items, numbers, and fractions.',
        });
        return;
      }
      onLexiconChange(parsed);
      setLexiconMsg({ tone: 'ok', text: 'சொல் பட்டியல் சேமிக்கப்பட்டது · Lexicon saved.' });
    } catch (err) {
      setLexiconMsg({
        tone: 'err',
        text: err instanceof Error ? err.message : 'Invalid JSON syntax',
      });
    }
  };

  const handleExportLexicon = () => {
    const payload = JSON.stringify({ lexicon, priceList }, null, 2);
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'kuralkhata-lexicon-pricelist.json';
    a.click();
    URL.revokeObjectURL(url);
    setLexiconMsg({ tone: 'ok', text: 'Exported lexicon & price list JSON.' });
  };

  const handleImportFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result || ''));
        if (parsed.lexicon && Array.isArray(parsed.lexicon.items)) {
          onLexiconChange(parsed.lexicon as TamilShopLexicon);
          setLexiconJsonText(JSON.stringify(parsed.lexicon, null, 2));
          if (parsed.priceList && typeof parsed.priceList === 'object') {
            onPriceListChange(parsed.priceList as PriceListMap);
          }
          setLexiconMsg({ tone: 'ok', text: 'Imported lexicon & price list successfully.' });
        } else if (Array.isArray(parsed.items) && parsed.numbers) {
          onLexiconChange(parsed as TamilShopLexicon);
          setLexiconJsonText(JSON.stringify(parsed, null, 2));
          setLexiconMsg({ tone: 'ok', text: 'Imported lexicon.json successfully.' });
        } else {
          setLexiconMsg({ tone: 'err', text: 'File is not a valid KuralKhata lexicon JSON.' });
        }
      } catch {
        setLexiconMsg({ tone: 'err', text: 'Could not read JSON file.' });
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  return (
    <section aria-label="Settings" className="space-y-5" data-testid="settings-screen">
      {/* Header Row */}
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={onBack}
          className="min-h-[56px] min-w-[56px] inline-flex items-center justify-center rounded-xl border border-[#C7B797] bg-[#FFFDF5] text-[#1C1917]"
          aria-label="Back to ledger"
        >
          <ArrowLeft className="h-6 w-6" />
        </button>
        <div>
          <h2 className="text-[22px] font-extrabold text-[#1C1917] leading-tight">அமைப்புகள்</h2>
          <p className="text-[13px] font-semibold text-[#574C3F]">
            Settings · language, voice, price list, lexicon
          </p>
        </div>
      </div>

      {/* 1. Optional AI Parser Status (Key not set label) */}
      <div className="khata-card rounded-2xl p-4 space-y-2">
        <div className="flex items-baseline justify-between gap-2">
          <div>
            <h3 className="text-[18px] font-extrabold text-[#1C1917]">
              குரல் பகுப்பாய்வு · Voice Parsing
            </h3>
            <p className="text-[13px] font-medium text-[#574C3F]">
              Optional Gemini enhancement (works fully offline with Tamil rules)
            </p>
          </div>
          <span
            data-testid="key-not-set-label"
            className={`shrink-0 text-[15px] font-extrabold ${
              meta?.gemini_configured ? 'text-[#15803D]' : 'text-[#B91C1C]'
            }`}
          >
            {meta?.gemini_configured ? 'Active' : 'Key not set'}
          </span>
        </div>
        <p className="text-[14px] text-[#574C3F]">
          {meta?.gemini_configured
            ? `Using ${meta.gemini_model || 'gemini-2.5-flash'} with skills/tamil-shop-speech/SKILL.md.`
            : 'AI parsing off, using basic mode — GEMINI_API_KEY is not set; using built-in Tamil lexicon rule parser.'}
        </p>
      </div>

      {/* 2. Language & Voice Replies */}
      <div className="khata-card rounded-2xl p-4 space-y-4">
        <div>
          <h3 className="text-[18px] font-extrabold text-[#1C1917] mb-2">
            மொழி · Speech Language
          </h3>
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                { code: 'ta-IN', ta: 'தமிழ்', en: 'Tamil (ta-IN)' },
                { code: 'en-IN', ta: 'English', en: 'India (en-IN)' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.code}
                type="button"
                onClick={() => onLangChange(opt.code)}
                className={`min-h-[56px] rounded-xl border px-3 py-2 text-center font-bold transition ${
                  lang === opt.code
                    ? 'bg-[#EAB308] border-[#1C1917] text-[#1C1917]'
                    : 'bg-[#FAF5E6] border-[#DFD3B8] text-[#574C3F]'
                }`}
              >
                <span className="block text-[17px] font-extrabold">{opt.ta}</span>
                <span className="block text-[12px]">{opt.en}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="pt-3 border-t border-dashed border-[#DFD3B8] flex items-center justify-between gap-3">
          <div>
            <h3 className="text-[18px] font-extrabold text-[#1C1917]">
              குரல் பதில் · Spoken Replies
            </h3>
            <p className="text-[13px] font-medium text-[#574C3F]">
              {hasTamilVoice
                ? 'Tamil voice detected on this device'
                : 'No Tamil voice on device — shows large Tamil text + chime'}
            </p>
          </div>
          <button
            type="button"
            data-testid="voice-toggle-btn"
            onClick={() => onVoiceEnabledChange(!voiceEnabled)}
            className={`min-h-[56px] min-w-[116px] shrink-0 inline-flex items-center justify-center gap-2 rounded-xl border px-4 font-extrabold text-[16px] ${
              voiceEnabled
                ? 'bg-[#15803D] border-[#166534] text-white'
                : 'bg-[#FAF5E6] border-[#C7B797] text-[#574C3F]'
            }`}
          >
            {voiceEnabled ? <Volume2 className="h-5 w-5" /> : <VolumeX className="h-5 w-5" />}
            <span>{voiceEnabled ? 'ON' : 'OFF'}</span>
          </button>
        </div>
      </div>

      {/* 3. Editable Price List */}
      <div className="khata-card rounded-2xl p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-[19px] font-extrabold text-[#1C1917]">
              விலைப் பட்டியல் · Price List
            </h3>
            <p className="text-[13px] font-medium text-[#574C3F]">
              Auto-prices items in your live voice bill
            </p>
          </div>
          <button
            type="button"
            onClick={onResetPriceList}
            className="min-h-[48px] px-3 rounded-xl border border-[#C7B797] bg-[#FAF5E6] text-[13px] font-bold text-[#1C1917]"
          >
            Reset
          </button>
        </div>

        <div className="divide-y divide-[#EDE3CC] max-h-72 overflow-y-auto pr-1">
          {Object.entries(priceList).map(([canonical, info]) => (
            <div key={canonical} className="py-2 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[17px] font-bold text-[#1C1917] truncate">{info.tamil}</div>
                <div className="text-[12px] font-semibold text-[#574C3F]">
                  {canonical} · per {info.unit}
                </div>
              </div>
              <div className="shrink-0 flex items-center gap-1.5">
                <span className="font-slab font-bold text-[#574C3F]">₹</span>
                <input
                  type="number"
                  min={1}
                  aria-label={`Price for ${canonical}`}
                  value={info.unitPrice}
                  onChange={(e) => handlePriceEdit(canonical, e.target.value)}
                  className="w-24 min-h-[48px] rounded-xl border border-[#C7B797] bg-white px-2.5 font-slab tabular-nums text-[18px] font-bold text-[#1C1917] text-right"
                />
              </div>
            </div>
          ))}
        </div>

        {/* Add New Item Row */}
        <div className="pt-3 border-t border-dashed border-[#DFD3B8] space-y-2">
          <p className="text-[14px] font-extrabold text-[#1C1917]">
            புதிய பொருள் சேர் · Add Item
          </p>
          <div className="grid grid-cols-2 gap-2">
            <input
              type="text"
              value={newItemTamil}
              onChange={(e) => setNewItemTamil(e.target.value)}
              placeholder="தமிழ் பெயர் (உ.ம். கடலை)"
              className="min-h-[48px] rounded-xl border border-[#C7B797] bg-white px-3 text-[16px]"
            />
            <input
              type="text"
              value={newItemKey}
              onChange={(e) => setNewItemKey(e.target.value)}
              placeholder="English key (e.g. peanuts)"
              className="min-h-[48px] rounded-xl border border-[#C7B797] bg-white px-3 text-[16px]"
            />
            <select
              value={newItemUnit}
              onChange={(e) => setNewItemUnit(e.target.value)}
              className="min-h-[48px] rounded-xl border border-[#C7B797] bg-white px-3 text-[16px] font-semibold"
            >
              <option value="kg">kg (கிலோ)</option>
              <option value="packet">packet (பாக்கெட்)</option>
              <option value="litre">litre (லிட்டர்)</option>
              <option value="piece">piece (பீஸ்)</option>
              <option value="dozen">dozen (டஜன்)</option>
              <option value="bag">bag (மூட்டை)</option>
            </select>
            <input
              type="number"
              min={1}
              value={newItemPrice}
              onChange={(e) => setNewItemPrice(e.target.value)}
              placeholder="₹ Price"
              className="min-h-[48px] rounded-xl border border-[#C7B797] bg-white px-3 font-slab font-bold text-[17px]"
            />
          </div>
          <button
            type="button"
            onClick={handleAddPriceItem}
            disabled={!newItemKey.trim()}
            className="w-full min-h-[56px] inline-flex items-center justify-center gap-2 rounded-xl bg-[#EAB308] border border-[#1C1917] font-extrabold text-[16px] text-[#1C1917] disabled:opacity-45"
          >
            <Plus className="h-5 w-5" />
            <span>பொருள் சேர் · Add to Price List</span>
          </button>
        </div>
      </div>

      {/* 4. Tamil Lexicon Editor & Export/Import */}
      <div className="khata-card rounded-2xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-[19px] font-extrabold text-[#1C1917]">
              தமிழ் சொல் பட்டியல் · Lexicon
            </h3>
            <p className="text-[13px] font-medium text-[#574C3F]">
              View, edit, export or import Tamil shop vocabulary
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleExportLexicon}
              className="min-h-[48px] inline-flex items-center gap-1.5 rounded-xl border border-[#C7B797] bg-[#FAF5E6] px-3 text-[14px] font-bold text-[#1C1917]"
            >
              <Download className="h-4 w-4" />
              <span>Export</span>
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="min-h-[48px] inline-flex items-center gap-1.5 rounded-xl border border-[#C7B797] bg-[#FAF5E6] px-3 text-[14px] font-bold text-[#1C1917]"
            >
              <Upload className="h-4 w-4" />
              <span>Import</span>
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json"
              onChange={handleImportFile}
              className="hidden"
            />
          </div>
        </div>

        <label htmlFor="lexicon-editor" className="sr-only">
          Lexicon JSON editor
        </label>
        <textarea
          id="lexicon-editor"
          rows={8}
          value={lexiconJsonText}
          onChange={(e) => setLexiconJsonText(e.target.value)}
          className="w-full rounded-xl border border-[#C7B797] bg-white p-3 font-mono text-[13px] leading-relaxed text-[#1C1917]"
        />

        {lexiconMsg && (
          <p
            className={`text-[14px] font-bold ${
              lexiconMsg.tone === 'ok' ? 'text-[#15803D]' : 'text-[#B91C1C]'
            }`}
          >
            {lexiconMsg.text}
          </p>
        )}

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => {
              onResetLexicon();
              setLexiconMsg({ tone: 'ok', text: 'Default lexicon restored.' });
            }}
            className="min-h-[56px] inline-flex items-center justify-center gap-2 rounded-xl border border-[#C7B797] bg-[#FAF5E6] font-bold text-[15px] text-[#1C1917]"
          >
            <RotateCcw className="h-4 w-4" />
            <span>Reset Default</span>
          </button>
          <button
            type="button"
            onClick={handleSaveLexiconText}
            className="min-h-[56px] inline-flex items-center justify-center gap-2 rounded-xl bg-[#15803D] text-white font-extrabold text-[16px]"
          >
            <Check className="h-5 w-5" />
            <span>சேமி · Save JSON</span>
          </button>
        </div>
      </div>

      {/* 4b. Editable SKILL.md System Instruction for Gemini 2.5 Flash */}
      <div className="khata-card rounded-2xl p-4 space-y-3">
        <div>
          <h3 className="text-[19px] font-extrabold text-[#1C1917]">
            AI பயிற்சி விதிகள் · SKILL.md Prompt
          </h3>
          <p className="text-[13px] font-medium text-[#574C3F]">
            Editable slang, fillers, item synonyms, and cancel phrases loaded into Gemini 2.5 Flash
          </p>
        </div>

        <label htmlFor="skill-prompt-editor" className="sr-only">
          SKILL.md prompt editor
        </label>
        <textarea
          id="skill-prompt-editor"
          rows={7}
          value={skillPromptText}
          onChange={(e) => setSkillPromptText(e.target.value)}
          placeholder="Loading skills/tamil-shop-speech/SKILL.md..."
          className="w-full rounded-xl border border-[#C7B797] bg-white p-3 font-mono text-[12px] leading-relaxed text-[#1C1917]"
        />

        {skillPromptMsg && (
          <p
            className={`text-[14px] font-bold ${
              skillPromptMsg.tone === 'ok' ? 'text-[#15803D]' : 'text-[#B91C1C]'
            }`}
          >
            {skillPromptMsg.text}
          </p>
        )}

        <button
          type="button"
          disabled={savingSkillPrompt || !skillPromptText.trim()}
          onClick={() => void handleSaveSkillPrompt()}
          className="w-full min-h-[56px] inline-flex items-center justify-center gap-2 rounded-xl bg-[#1C1917] text-[#FAF5E6] font-extrabold text-[16px] disabled:opacity-45"
        >
          <Check className="h-5 w-5" />
          <span>{savingSkillPrompt ? 'Saving...' : 'சேமி · Save SKILL.md'}</span>
        </button>
      </div>

      {/* 5. Demo Reset (if enabled) */}
      {meta?.enable_demo_reset && (
        <div className="khata-card rounded-2xl p-4 flex items-center justify-between gap-3">
          <div>
            <h3 className="text-[17px] font-extrabold text-[#1C1917]">
              மாதிரி தரவு மீட்டமை · Reset Demo Data
            </h3>
            <p className="text-[13px] text-[#574C3F]">
              Restore initial 5 customers &amp; sample sales
            </p>
          </div>
          <button
            type="button"
            onClick={onResetDemo}
            disabled={resettingDemo}
            className="min-h-[56px] shrink-0 inline-flex items-center gap-2 rounded-xl border border-[#FCA5A5] bg-[#FEF2F2] px-4 font-bold text-[15px] text-[#B91C1C] disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${resettingDemo ? 'animate-spin' : ''}`} />
            <span>{resettingDemo ? '...' : 'Reset'}</span>
          </button>
        </div>
      )}
    </section>
  );
}
