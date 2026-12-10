import {
  ArrowLeft,
  Check,
  Download,
  LogOut,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { ChangeEvent, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { PRICELIST_STORAGE_KEY } from '../data/defaultLexicon';
import type { SpeechLang } from '../hooks/useSpeech';
import type {
  ApiMeta,
  CatalogItemRecord,
  PriceListMap,
  TamilShopLexicon,
  VoiceHealthReport,
} from '../types';
import { formatPaiseDisplay } from './ConfirmSheet';

interface SettingsPanelProps {
  meta: ApiMeta | null;
  voiceHealth: VoiceHealthReport | null;
  onRefreshVoiceHealth: () => Promise<void>;
  lang: SpeechLang;
  voiceEnabled: boolean;
  hasTamilVoice: boolean;
  catalogItems: CatalogItemRecord[];
  onCatalogUpdated: (items: CatalogItemRecord[]) => void;
  priceList: PriceListMap;
  lexicon: TamilShopLexicon;
  resettingDemo: boolean;
  onBack: () => void;
  onLangChange: (lang: SpeechLang) => void;
  onVoiceEnabledChange: (enabled: boolean) => void;
  onPriceListChange: (next: PriceListMap) => void;
  onLexiconChange: (next: TamilShopLexicon) => void;
  onResetLexicon: () => void;
  onResetDemo: () => void;
  onSignOut?: () => void;
}

function statusChipClasses(status: string | undefined): string {
  if (status === 'ready') return 'bg-[#DCFCE7] text-[#166534] border-[#86EFAC]';
  if (status === 'key not set') return 'bg-[#FEF3C7] text-[#92400E] border-[#FCD34D]';
  return 'bg-[#FEE2E2] text-[#991B1B] border-[#FCA5A5]';
}

export function SettingsPanel({
  meta,
  voiceHealth,
  onRefreshVoiceHealth,
  lang,
  voiceEnabled,
  hasTamilVoice,
  catalogItems,
  onCatalogUpdated,
  priceList,
  lexicon,
  resettingDemo,
  onBack,
  onLangChange,
  onVoiceEnabledChange,
  onPriceListChange,
  onLexiconChange,
  onResetLexicon,
  onResetDemo,
  onSignOut,
}: SettingsPanelProps) {
  // ZERO ₹50 default — price input starts empty and requires an explicit positive number!
  const [newItemKey, setNewItemKey] = useState('');
  const [newItemTamil, setNewItemTamil] = useState('');
  const [newItemUnit, setNewItemUnit] = useState('kg');
  const [newItemPrice, setNewItemPrice] = useState('');
  const [newItemPackGrams, setNewItemPackGrams] = useState('');
  const [catalogMsg, setCatalogMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [savingCatalog, setSavingCatalog] = useState(false);
  const [editingPriceDrafts, setEditingPriceDrafts] = useState<Record<number, string>>({});

  // Opt-in previewed import of legacy localStorage price list
  const [legacyPricesPreview, setLegacyPricesPreview] = useState<
    Array<{ name_en: string; name_ta: string; unit: string; price_inr: number }>
  >([]);
  const [importingLegacy, setImportingLegacy] = useState(false);

  const [refreshingHealth, setRefreshingHealth] = useState(false);
  const [lexiconJsonText, setLexiconJsonText] = useState(() => JSON.stringify(lexicon, null, 2));
  const [lexiconMsg, setLexiconMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [skillPromptText, setSkillPromptText] = useState('');
  const [skillPromptMsg, setSkillPromptMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(
    null
  );
  const [savingSkillPrompt, setSavingSkillPrompt] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const canEditSkillPrompt = !meta?.is_production && !meta?.public_shop_mode;

  useEffect(() => {
    api
      .getSkillPrompt()
      .then((res) => setSkillPromptText(res.content))
      .catch(() => {
        // ignore if unreachable
      });

    // Detect legacy localStorage price list for opt-in previewed migration
    try {
      const raw = window.localStorage.getItem(PRICELIST_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as PriceListMap;
        const entries = Object.entries(parsed)
          .filter(([, v]) => v && typeof v.unitPrice === 'number' && v.unitPrice > 0)
          .map(([canonical, v]) => ({
            name_en: canonical,
            name_ta: v.tamil || canonical,
            unit: v.unit || 'unit',
            price_inr: v.unitPrice,
          }));
        if (entries.length > 0) {
          setLegacyPricesPreview(entries);
        }
      }
    } catch {
      // ignore
    }
  }, []);

  const handleRefreshHealth = async () => {
    setRefreshingHealth(true);
    try {
      await onRefreshVoiceHealth();
    } finally {
      setRefreshingHealth(false);
    }
  };

  const handleSaveCatalogPrice = async (item: CatalogItemRecord) => {
    const rawStr = editingPriceDrafts[item.id];
    if (rawStr === undefined) return;
    const parsed = Number.parseFloat(rawStr);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setCatalogMsg({ tone: 'err', text: 'Enter a valid price greater than 0.' });
      return;
    }
    setSavingCatalog(true);
    setCatalogMsg(null);
    try {
      await api.updateCatalogItem(item.id, {
        default_price_paise: Math.round(parsed * 100),
      });
      const updated = await api.getCatalog();
      onCatalogUpdated(updated.items);
      setEditingPriceDrafts((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      setCatalogMsg({
        tone: 'ok',
        text: `${item.name_ta} (${item.name_en}) updated to ₹${formatPaiseDisplay(Math.round(parsed * 100))}/${item.unit}.`,
      });
    } catch (err) {
      setCatalogMsg({
        tone: 'err',
        text: err instanceof Error ? err.message : 'Failed to update item price',
      });
    } finally {
      setSavingCatalog(false);
    }
  };

  const handleDeleteCatalogItem = async (item: CatalogItemRecord) => {
    setSavingCatalog(true);
    setCatalogMsg(null);
    try {
      await api.deleteCatalogItem(item.id);
      const updated = await api.getCatalog();
      onCatalogUpdated(updated.items);
      setCatalogMsg({ tone: 'ok', text: `Removed ${item.name_en} from shop catalog.` });
    } catch (err) {
      setCatalogMsg({
        tone: 'err',
        text: err instanceof Error ? err.message : 'Failed to remove item',
      });
    } finally {
      setSavingCatalog(false);
    }
  };

  const handleAddCatalogItem = async () => {
    const key = newItemKey.trim().toLowerCase();
    const ta = newItemTamil.trim() || key;
    const priceFloat = Number.parseFloat(newItemPrice);
    if (!key) {
      setCatalogMsg({ tone: 'err', text: 'Enter an English item name.' });
      return;
    }
    if (!Number.isFinite(priceFloat) || priceFloat <= 0) {
      setCatalogMsg({ tone: 'err', text: 'Enter an explicit item price (> ₹0).' });
      return;
    }
    const packNum = Number.parseFloat(newItemPackGrams);
    const packSizeMilli =
      (newItemUnit === 'bag' || newItemUnit === 'packet') &&
      Number.isFinite(packNum) &&
      packNum > 0
        ? Math.round(packNum)
        : null;

    setSavingCatalog(true);
    setCatalogMsg(null);
    try {
      await api.saveCatalogAlias({
        new_item: {
          name_en: key,
          name_ta: ta,
          unit: newItemUnit,
          default_price_paise: Math.round(priceFloat * 100),
          pack_size_milli: packSizeMilli,
          alias: ta,
        },
      });
      const updated = await api.getCatalog();
      onCatalogUpdated(updated.items);
      setNewItemKey('');
      setNewItemTamil('');
      setNewItemPrice('');
      setNewItemPackGrams('');
      setCatalogMsg({ tone: 'ok', text: `Added ${ta} (${key}) to shop catalog.` });
    } catch (err) {
      setCatalogMsg({
        tone: 'err',
        text: err instanceof Error ? err.message : 'Failed to add item',
      });
    } finally {
      setSavingCatalog(false);
    }
  };

  const handleImportLegacyLocalPrices = async () => {
    if (legacyPricesPreview.length === 0) return;
    setImportingLegacy(true);
    setCatalogMsg(null);
    try {
      const res = await api.importCatalogPrices(
        legacyPricesPreview.map((e) => ({
          name_en: e.name_en,
          name_ta: e.name_ta,
          unit: e.unit,
          price_paise: Math.round(e.price_inr * 100),
        }))
      );
      onCatalogUpdated(res.items);
      window.localStorage.removeItem(PRICELIST_STORAGE_KEY);
      setLegacyPricesPreview([]);
      setCatalogMsg({
        tone: 'ok',
        text: `Imported ${res.imported} new and updated ${res.updated} catalog item(s) on server.`,
      });
    } catch (err) {
      setCatalogMsg({
        tone: 'err',
        text: err instanceof Error ? err.message : 'Could not import legacy prices',
      });
    } finally {
      setImportingLegacy(false);
    }
  };

  const handleSaveSkillPrompt = async () => {
    if (!skillPromptText.trim()) return;
    setSavingSkillPrompt(true);
    setSkillPromptMsg(null);
    try {
      const res = await api.updateSkillPrompt(skillPromptText);
      setSkillPromptText(res.content);
      setSkillPromptMsg({
        tone: 'ok',
        text: res.saved ? 'Voice rules saved.' : 'Updated for this session.',
      });
    } catch (err) {
      setSkillPromptMsg({
        tone: 'err',
        text: err instanceof Error ? err.message : 'Could not save voice rules',
      });
    } finally {
      setSavingSkillPrompt(false);
    }
  };

  const handleSaveLexiconText = () => {
    try {
      const parsed = JSON.parse(lexiconJsonText) as TamilShopLexicon;
      if (!parsed || !Array.isArray(parsed.items) || !parsed.numbers || !parsed.fractions) {
        setLexiconMsg({
          tone: 'err',
          text: 'Word list must include items, numbers, and fractions.',
        });
        return;
      }
      onLexiconChange(parsed);
      setLexiconMsg({ tone: 'ok', text: 'சொல் பட்டியல் சேமிக்கப்பட்டது · Word list saved.' });
    } catch (err) {
      setLexiconMsg({
        tone: 'err',
        text: err instanceof Error ? err.message : 'Invalid word list format',
      });
    }
  };

  const handleExportLexicon = () => {
    const payload = JSON.stringify({ lexicon, catalog: catalogItems }, null, 2);
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'kuralkhata-catalog-lexicon.json';
    a.click();
    URL.revokeObjectURL(url);
    setLexiconMsg({ tone: 'ok', text: 'Exported word list & server catalog.' });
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
          setLexiconMsg({ tone: 'ok', text: 'Imported word list successfully.' });
        } else if (Array.isArray(parsed.items) && parsed.numbers) {
          onLexiconChange(parsed as TamilShopLexicon);
          setLexiconJsonText(JSON.stringify(parsed, null, 2));
          setLexiconMsg({ tone: 'ok', text: 'Imported word list successfully.' });
        } else {
          setLexiconMsg({ tone: 'err', text: 'File is not a valid KuralKhata word list.' });
        }
      } catch {
        setLexiconMsg({ tone: 'err', text: 'Could not read imported file.' });
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  return (
    <section aria-label="Settings" className="space-y-5" data-testid="settings-screen">
      {/* Header Row */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            className="min-h-[52px] min-w-[52px] inline-flex items-center justify-center rounded-xl border border-[#C7B797] bg-[#FFFDF5] text-[#1C1917]"
            aria-label="Back to ledger"
          >
            <ArrowLeft className="h-6 w-6" />
          </button>
          <div>
            <h2 className="text-[22px] font-extrabold text-[#1C1917] leading-tight">அமைப்புகள்</h2>
            <p className="text-[13px] font-semibold text-[#574C3F]">
              Settings · catalog prices, voice models, language
            </p>
          </div>
        </div>
        {meta?.auth_required && onSignOut && (
          <button
            type="button"
            data-testid="sign-out-btn"
            onClick={onSignOut}
            className="min-h-[48px] inline-flex items-center gap-1.5 rounded-xl border border-[#FCA5A5] bg-[#FEF2F2] px-3 text-[14px] font-extrabold text-[#991B1B]"
          >
            <LogOut className="h-4 w-4" />
            <span>Sign Out</span>
          </button>
        )}
      </div>

      {/* 1. Model & Storage Status Panel */}
      <div className="khata-card rounded-2xl p-4 space-y-3" data-testid="settings-model-status">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-[18px] font-extrabold text-[#1C1917]">
              குரல் நிலை · Voice Model Status
            </h3>
            <p className="text-[12px] font-semibold text-[#574C3F]">
              Server-verified Gemini models &amp; rules fallback
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleRefreshHealth()}
            disabled={refreshingHealth}
            className="min-h-[44px] inline-flex items-center gap-1.5 rounded-xl border border-[#C7B797] bg-[#FAF5E6] px-3 text-[13px] font-bold text-[#1C1917]"
          >
            <RefreshCw className={`h-4 w-4 ${refreshingHealth ? 'animate-spin' : ''}`} />
            <span>Check</span>
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          {(
            [
              { label: 'Parse', data: voiceHealth?.parse },
              { label: 'Transcribe', data: voiceHealth?.transcribe },
              { label: 'Live', data: voiceHealth?.live },
            ] as const
          ).map(({ label, data }) => (
            <div
              key={label}
              className="rounded-xl border border-[#DFD3B8] bg-[#FAF5E6] px-3 py-2 space-y-1"
            >
              <div className="flex items-center justify-between gap-1">
                <span className="text-[13px] font-extrabold text-[#1C1917]">{label}</span>
                <span
                  className={`rounded border px-1.5 py-0.5 text-[11px] font-extrabold ${statusChipClasses(
                    data?.status
                  )}`}
                >
                  {data?.status || 'checking...'}
                </span>
              </div>
              <div className="text-[11px] font-mono text-[#574C3F] truncate">
                {data?.model || '—'}
              </div>
            </div>
          ))}
        </div>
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
              குரல் பதில் · Assistant Audio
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
            <span>{voiceEnabled ? 'ON' : 'MUTED'}</span>
          </button>
        </div>
      </div>

      {/* 3. Server-Owned Per-Shop Catalog (Integer Paise) */}
      <div className="khata-card rounded-2xl p-4 space-y-3" data-testid="server-catalog-section">
        <div>
          <h3 className="text-[19px] font-extrabold text-[#1C1917]">
            விலைப் பட்டியல் · Shop Price Catalog
          </h3>
          <p className="text-[13px] font-medium text-[#574C3F]">
            Saved on server per shop · exact ₹ &amp; paise (e.g. 45.50) · zero ₹50 guessing
          </p>
        </div>

        {legacyPricesPreview.length > 0 && (
          <div className="rounded-xl border border-[#D99B00] bg-[#FEF9E7] p-3 space-y-2">
            <p className="text-[13px] font-extrabold text-[#92400E]">
              Found {legacyPricesPreview.length} saved price(s) in older browser storage. Import
              them to the server catalog?
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={importingLegacy}
                onClick={() => void handleImportLegacyLocalPrices()}
                className="min-h-[42px] rounded-xl bg-[#92400E] px-3 text-[13px] font-extrabold text-white"
              >
                {importingLegacy ? 'Importing...' : `Import ${legacyPricesPreview.length} prices`}
              </button>
              <button
                type="button"
                onClick={() => {
                  window.localStorage.removeItem(PRICELIST_STORAGE_KEY);
                  setLegacyPricesPreview([]);
                }}
                className="min-h-[42px] rounded-xl border border-[#C7B797] bg-white px-3 text-[13px] font-bold text-[#1C1917]"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {catalogMsg && (
          <p
            className={`text-[13px] font-bold ${
              catalogMsg.tone === 'ok' ? 'text-[#15803D]' : 'text-[#B91C1C]'
            }`}
          >
            {catalogMsg.text}
          </p>
        )}

        <div className="divide-y divide-[#EDE3CC] max-h-72 overflow-y-auto pr-1">
          {catalogItems.map((item) => {
            const currentPaise =
              typeof item.default_price_paise === 'number'
                ? item.default_price_paise
                : typeof item.default_price_inr === 'number'
                  ? Math.round(item.default_price_inr * 100)
                  : null;
            const draftVal =
              editingPriceDrafts[item.id] !== undefined
                ? editingPriceDrafts[item.id]
                : currentPaise !== null
                  ? (currentPaise / 100).toString()
                  : '';
            const isDirty = editingPriceDrafts[item.id] !== undefined;

            return (
              <div key={item.id} className="py-2 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[16px] font-bold text-[#1C1917] truncate">
                    {item.name_ta}
                  </div>
                  <div className="text-[12px] font-semibold text-[#574C3F]">
                    {item.name_en} · per {item.unit}
                    {item.pack_size_milli ? ` (${item.pack_size_milli}g/ml)` : ''}
                  </div>
                </div>
                <div className="shrink-0 flex items-center gap-1.5">
                  <span className="font-slab font-bold text-[#574C3F]">₹</span>
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    aria-label={`Price for ${item.name_en}`}
                    value={draftVal}
                    onChange={(e) =>
                      setEditingPriceDrafts((prev) => ({ ...prev, [item.id]: e.target.value }))
                    }
                    placeholder="Set ₹"
                    className="w-24 min-h-[44px] rounded-xl border border-[#C7B797] bg-white px-2.5 font-slab tabular-nums text-[16px] font-bold text-[#1C1917] text-right"
                  />
                  {isDirty && (
                    <button
                      type="button"
                      disabled={savingCatalog}
                      onClick={() => void handleSaveCatalogPrice(item)}
                      className="min-h-[44px] px-2.5 rounded-xl bg-[#15803D] text-white text-[13px] font-extrabold"
                    >
                      Save
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={savingCatalog}
                    aria-label={`Delete ${item.name_en}`}
                    onClick={() => void handleDeleteCatalogItem(item)}
                    className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-xl border border-[#FECACA] bg-[#FEF2F2] text-[#B91C1C]"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        {/* Add New Item Row */}
        <div className="pt-3 border-t border-dashed border-[#DFD3B8] space-y-2">
          <p className="text-[14px] font-extrabold text-[#1C1917]">
            புதிய பொருள் சேர் · Add Catalog Item
          </p>
          <div className="grid grid-cols-2 gap-2">
            <input
              type="text"
              value={newItemTamil}
              onChange={(e) => setNewItemTamil(e.target.value)}
              placeholder="தமிழ் பெயர் (உ.ம். கடலை)"
              className="min-h-[48px] rounded-xl border border-[#C7B797] bg-white px-3 text-[15px]"
            />
            <input
              type="text"
              value={newItemKey}
              onChange={(e) => setNewItemKey(e.target.value)}
              placeholder="English name (e.g. peanuts)"
              className="min-h-[48px] rounded-xl border border-[#C7B797] bg-white px-3 text-[15px]"
            />
            <select
              value={newItemUnit}
              onChange={(e) => setNewItemUnit(e.target.value)}
              className="min-h-[48px] rounded-xl border border-[#C7B797] bg-white px-3 text-[15px] font-semibold"
            >
              <option value="kg">kg (கிலோ)</option>
              <option value="g">g (கிராம்)</option>
              <option value="litre">litre (லிட்டர்)</option>
              <option value="ml">ml (மில்லி)</option>
              <option value="packet">packet (பாக்கெட்)</option>
              <option value="piece">piece (பீஸ்)</option>
              <option value="dozen">dozen (டஜன்)</option>
              <option value="bag">bag (மூட்டை)</option>
            </select>
            <input
              type="number"
              step="0.01"
              min="0.01"
              value={newItemPrice}
              onChange={(e) => setNewItemPrice(e.target.value)}
              placeholder="₹ Price (required)"
              className="min-h-[48px] rounded-xl border border-[#C7B797] bg-white px-3 font-slab font-bold text-[16px]"
            />
          </div>
          {(newItemUnit === 'bag' || newItemUnit === 'packet') && (
            <input
              type="number"
              min="1"
              value={newItemPackGrams}
              onChange={(e) => setNewItemPackGrams(e.target.value)}
              placeholder="Pack size in g/ml (optional, e.g. 25000 for 25kg bag)"
              className="w-full min-h-[44px] rounded-xl border border-[#C7B797] bg-white px-3 text-[14px]"
            />
          )}
          <button
            type="button"
            onClick={() => void handleAddCatalogItem()}
            disabled={savingCatalog || !newItemKey.trim() || !newItemPrice.trim()}
            className="w-full min-h-[54px] inline-flex items-center justify-center gap-2 rounded-xl bg-[#EAB308] border border-[#1C1917] font-extrabold text-[16px] text-[#1C1917] disabled:opacity-45"
          >
            <Plus className="h-5 w-5" />
            <span>பொருள் சேர் · Add to Catalog</span>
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
              View, export or import offline fallback vocabulary
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleExportLexicon}
              className="min-h-[44px] inline-flex items-center gap-1.5 rounded-xl border border-[#C7B797] bg-[#FAF5E6] px-3 text-[14px] font-bold text-[#1C1917]"
            >
              <Download className="h-4 w-4" />
              <span>Export</span>
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="min-h-[44px] inline-flex items-center gap-1.5 rounded-xl border border-[#C7B797] bg-[#FAF5E6] px-3 text-[14px] font-bold text-[#1C1917]"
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
          Word list editor
        </label>
        <textarea
          id="lexicon-editor"
          rows={6}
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
              setLexiconMsg({ tone: 'ok', text: 'Default word list restored.' });
            }}
            className="min-h-[52px] inline-flex items-center justify-center gap-2 rounded-xl border border-[#C7B797] bg-[#FAF5E6] font-bold text-[15px] text-[#1C1917]"
          >
            <RotateCcw className="h-4 w-4" />
            <span>Reset Default</span>
          </button>
          <button
            type="button"
            onClick={handleSaveLexiconText}
            className="min-h-[52px] inline-flex items-center justify-center gap-2 rounded-xl bg-[#15803D] text-white font-extrabold text-[16px]"
          >
            <Check className="h-5 w-5" />
            <span>சேமி · Save Words</span>
          </button>
        </div>
      </div>

      {/* 4b. Editable Voice Rules Prompt (Read-only in production) */}
      <div className="khata-card rounded-2xl p-4 space-y-3">
        <div>
          <h3 className="text-[19px] font-extrabold text-[#1C1917]">
            குரல் விதிகள் · Voice Rules
          </h3>
          <p className="text-[13px] font-medium text-[#574C3F]">
            {canEditSkillPrompt
              ? 'Editable slang, fractions, item synonyms, and cancel words'
              : 'Read-only in production mode'}
          </p>
        </div>

        <label htmlFor="skill-prompt-editor" className="sr-only">
          Voice rules editor
        </label>
        <textarea
          id="skill-prompt-editor"
          rows={6}
          readOnly={!canEditSkillPrompt}
          value={skillPromptText}
          onChange={(e) => setSkillPromptText(e.target.value)}
          placeholder="Loading voice rules..."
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

        {canEditSkillPrompt && (
          <button
            type="button"
            disabled={savingSkillPrompt || !skillPromptText.trim()}
            onClick={() => void handleSaveSkillPrompt()}
            className="w-full min-h-[52px] inline-flex items-center justify-center gap-2 rounded-xl bg-[#1C1917] text-[#FAF5E6] font-extrabold text-[16px] disabled:opacity-45"
          >
            <Check className="h-5 w-5" />
            <span>{savingSkillPrompt ? 'Saving...' : 'சேமி · Save Rules'}</span>
          </button>
        )}
      </div>

      {/* 5. Demo Reset (only when explicitly enabled outside production) */}
      {meta?.enable_demo_reset && !meta?.is_production && (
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
            className="min-h-[52px] shrink-0 inline-flex items-center gap-2 rounded-xl border border-[#FCA5A5] bg-[#FEF2F2] px-4 font-bold text-[15px] text-[#B91C1C] disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${resettingDemo ? 'animate-spin' : ''}`} />
            <span>{resettingDemo ? '...' : 'Reset'}</span>
          </button>
        </div>
      )}
    </section>
  );
}
