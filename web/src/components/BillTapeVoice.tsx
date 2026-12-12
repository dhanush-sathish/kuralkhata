import { Check, Mic, MicOff, Square, Volume2, X } from 'lucide-react';
import type { ConversationState, TapeWordToken } from '../types';

interface BillTapeVoiceProps {
  conversationActive: boolean;
  state: ConversationState;
  tapeWords: TapeWordToken[];
  waveformBars: number[];
  micSupported: boolean;
  disabledReason: string | null;
  speechError: string | null;
  hasDraftToSave: boolean;
  onStartConversation: () => void;
  onEndConversation: () => void;
  onInterruptAndListen: () => void;
  onCancelUtterance: () => void;
  onConfirmNow: () => void;
}

const STATE_META: Record<
  ConversationState,
  { ta: string; en: string; toneClass: string }
> = {
  idle: {
    ta: 'பேசத் தொடுங்கள்',
    en: 'Tap mic to start hands-free talk',
    toneClass: 'text-[#574C3F]',
  },
  listening: {
    ta: 'கேட்கிறேன்',
    en: 'Listening',
    toneClass: 'text-[#15803D]',
  },
  thinking: {
    ta: 'யோசிக்கிறேன்',
    en: 'Thinking',
    toneClass: 'text-[#B45309]',
  },
  speaking: {
    ta: 'சொல்கிறேன்',
    en: 'Speaking — tap pill to interrupt',
    toneClass: 'text-[#1C1917]',
  },
};

/**
 * Gentle upward-curving paper receipt arc positions (transform + opacity only).
 * Index 0 is the oldest word drifting rightwards; last index is the newest word emerging from the pill.
 */
function getTapeCurveStyle(index: number, total: number, isFinal: boolean, detached?: boolean) {
  const fromNewest = total - 1 - index; // 0 = newest at left/pill, higher = further right along arc
  const progress = total <= 1 ? 0 : fromNewest / Math.max(1, total - 1);
  // Gentle upward arc then slight settle (reminiscent of paper tape curling out of a counter machine)
  const liftY = Math.round(Math.sin(progress * Math.PI * 0.85) * -9);
  const tiltDeg = Number((-2.8 + progress * 4.2).toFixed(2));
  const ageOpacity = fromNewest >= 9 ? 0.35 : fromNewest >= 7 ? 0.62 : 1;
  const opacity = detached ? 0.4 : isFinal ? ageOpacity : 0.52;

  return {
    transform: `translate3d(0, ${liftY}px, 0) rotate(${tiltDeg}deg)`,
    opacity,
  };
}

export function BillTapeVoice({
  conversationActive,
  state,
  tapeWords,
  waveformBars,
  micSupported,
  disabledReason,
  speechError,
  hasDraftToSave,
  onStartConversation,
  onEndConversation,
  onInterruptAndListen,
  onCancelUtterance,
  onConfirmNow,
}: BillTapeVoiceProps) {
  const showActiveTape = conversationActive || state !== 'idle' || tapeWords.length > 0;
  const stateInfo = STATE_META[state];

  return (
    <section
      aria-label="Live Voice Controls"
      className="space-y-3"
      data-testid="bill-tape-voice"
    >
      {/* State Label in Tamil + English */}
      <div className="flex items-center justify-between gap-2 px-1">
        <div className="min-w-0">
          <p
            data-testid="voice-state-label"
            className={`text-[19px] font-extrabold leading-tight ${stateInfo.toneClass}`}
          >
            {stateInfo.ta}
          </p>
          <p className="text-[13px] font-semibold text-[#574C3F]">{stateInfo.en}</p>
        </div>

        {conversationActive && (
          <button
            type="button"
            data-testid="end-conversation-btn"
            onClick={onEndConversation}
            className="min-h-[56px] shrink-0 inline-flex items-center justify-center gap-2 rounded-xl bg-[#B91C1C] hover:bg-[#991B1B] px-4 py-2 text-white font-bold transition-transform active:scale-95"
          >
            <Square className="h-4 w-4 fill-current" />
            <span className="leading-tight text-left">
              <span className="block text-[17px] font-extrabold">முடி</span>
              <span className="block text-[11px] font-semibold opacity-90">End</span>
            </span>
          </button>
        )}
      </div>

      {/* IDLE HUGE MIC BUTTON */}
      {!showActiveTape ? (
        <div className="khata-card rounded-2xl p-5 flex flex-col items-center text-center gap-3">
          <button
            type="button"
            data-testid="mic-btn"
            disabled={!micSupported}
            onClick={onStartConversation}
            aria-label="Start live voice conversation"
            className={`min-h-[96px] min-w-[96px] h-24 w-24 rounded-full inline-flex items-center justify-center border-2 transition-transform active:scale-95 ${
              micSupported
                ? 'bg-[#EAB308] hover:bg-[#D99B00] border-[#1C1917] text-[#1C1917]'
                : 'bg-[#E7DEC8] border-[#C7B797] text-[#786B59] cursor-not-allowed'
            }`}
          >
            {micSupported ? <Mic className="h-11 w-11 stroke-[2.2]" /> : <MicOff className="h-10 w-10" />}
          </button>

          <div>
            <p className="text-[20px] font-extrabold text-[#1C1917]">
              {micSupported ? 'ஒரு தட்டு — தொடர் பேச்சு' : 'மைக் கிடைக்கவில்லை'}
            </p>
            <p className="text-[13px] font-medium text-[#574C3F] mt-0.5">
              {micSupported
                ? 'Tap once for hands-free Tamil billing'
                : disabledReason || 'Use typed input below'}
            </p>
          </div>
        </div>
      ) : (
        /* ACTIVE "BILL TAPE" VISUAL */
        <div className="space-y-3">
          {/* Curving Cream Paper Receipt Tape flowing Left -> Right out of the Pill */}
          <div
            aria-live="polite"
            data-testid="bill-tape-strip"
            className="receipt-tape-strip rounded-xl px-3.5 py-4 min-h-[76px] overflow-hidden flex items-center"
          >
            {tapeWords.length === 0 ? (
              <p className="text-[17px] font-semibold text-[#7A6D5A] italic">
                {state === 'listening'
                  ? 'பொருட்கள் அல்லது கடன் சொல்லுங்கள்...'
                  : state === 'thinking'
                    ? 'பில் தயாராகிறது...'
                    : 'பதில் சொல்கிறேன்...'}
              </p>
            ) : (
              <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1.5 w-full">
                {tapeWords.map((tok, idx) => (
                  <span
                    key={tok.id}
                    style={getTapeCurveStyle(idx, tapeWords.length, tok.isFinal, tok.detached)}
                    className={`tape-word-node text-[21px] leading-snug tracking-tight ${
                      tok.detached
                        ? 'text-[#B45309] font-bold'
                        : tok.isFinal
                          ? 'text-[#1C1917] font-extrabold'
                          : 'text-[#574C3F] font-semibold'
                    }`}
                  >
                    {tok.text}
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Inline non-floating control strip when thinking or speaking (not listening) */}
          {state !== 'listening' && (
            <div
              data-testid="voice-status-bar"
              className="khata-card rounded-xl px-3 py-2.5 flex items-center justify-between gap-2"
            >
              {state === 'speaking' ? (
                <button
                  type="button"
                  data-testid="interrupt-speak-btn"
                  onClick={onInterruptAndListen}
                  className="flex-1 min-h-[48px] inline-flex items-center justify-center gap-2 rounded-lg bg-[#EAB308] border border-[#1C1917] px-3 text-[#1C1917] font-extrabold text-[15px]"
                >
                  <Volume2 className="h-5 w-5 shrink-0" />
                  <span>பேச தட்டுக · Tap to interrupt &amp; speak</span>
                </button>
              ) : state === 'thinking' ? (
                <div className="flex-1 min-h-[48px] flex items-center justify-center text-[15px] font-bold text-[#B45309]">
                  யோசிக்கிறேன் · Thinking...
                </div>
              ) : (
                <button
                  type="button"
                  data-testid="mic-btn"
                  disabled={!micSupported}
                  onClick={onStartConversation}
                  className={`flex-1 min-h-[48px] inline-flex items-center justify-center gap-2 rounded-lg border px-3 font-extrabold text-[15px] ${
                    micSupported
                      ? 'bg-[#EAB308] hover:bg-[#D99B00] border-[#1C1917] text-[#1C1917]'
                      : 'bg-[#E7DEC8] border-[#C7B797] text-[#786B59] cursor-not-allowed'
                  }`}
                >
                  <Mic className="h-5 w-5 shrink-0" />
                  <span>பேச தட்டுக · Tap to speak</span>
                </button>
              )}
              {hasDraftToSave && (
                <button
                  type="button"
                  data-testid="inline-confirm-btn"
                  onClick={onConfirmNow}
                  aria-label="Confirm and save now"
                  className="min-h-[48px] min-w-[48px] shrink-0 rounded-lg bg-[#15803D] text-white inline-flex items-center justify-center"
                >
                  <Check className="h-5 w-5 stroke-[2.5]" />
                </button>
              )}
            </div>
          )}

          {/* FLOATING DARK WAVEFORM PILL — Appears ONLY while listening, cleanly ABOVE bottom nav */}
          {state === 'listening' && (
            <div
              style={{ bottom: 'calc(84px + env(safe-area-inset-bottom, 0px))' }}
              className="fixed inset-x-4 z-40 mx-auto max-w-md rounded-full bg-[#181512] text-[#FAF5E6] p-1.5 flex items-center justify-between gap-2 border border-[#3B332A] shadow-lg"
              data-testid="dark-voice-pill"
            >
              {/* Left: Cancel / Discard (X) */}
              <button
                type="button"
                data-testid="pill-cancel-btn"
                onClick={onCancelUtterance}
                aria-label="Discard utterance"
                className="min-h-[56px] min-w-[56px] h-14 w-14 shrink-0 rounded-full bg-[#2A251F] hover:bg-[#3A332B] text-[#FAF5E6] inline-flex items-center justify-center transition-transform active:scale-95"
              >
                <X className="h-6 w-6" />
              </button>

              {/* Center: Live Waveform Bars */}
              <button
                type="button"
                data-testid="pill-waveform-btn"
                onClick={onInterruptAndListen}
                aria-label="Tap to restart listening"
                className="flex-1 min-h-[56px] flex items-center justify-center gap-1.5 px-2 rounded-full focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#EAB308]"
              >
                <div className="flex items-center justify-center gap-1.5 h-9" aria-hidden="true">
                  {waveformBars.map((level, idx) => (
                    <span
                      key={idx}
                      style={{ transform: `scaleY(${Math.max(0.18, Math.min(1, level))})` }}
                      className={`waveform-bar w-1.5 h-8 rounded-full ${
                        idx % 2 === 0 ? 'bg-[#EAB308]' : 'bg-[#FAF5E6]'
                      }`}
                    />
                  ))}
                </div>
              </button>

              {/* Right: Confirm / Save Now (Tick) */}
              <button
                type="button"
                data-testid="pill-confirm-btn"
                onClick={onConfirmNow}
                aria-label="Confirm and save now"
                className={`min-h-[56px] min-w-[56px] h-14 w-14 shrink-0 rounded-full inline-flex items-center justify-center transition-transform active:scale-95 ${
                  hasDraftToSave
                    ? 'bg-[#15803D] hover:bg-[#166534] text-white'
                    : 'bg-[#EAB308] hover:bg-[#D99B00] text-[#1C1917]'
                }`}
              >
                <Check className="h-6 w-6 stroke-[2.6]" />
              </button>
            </div>
          )}
        </div>
      )}

      {speechError && (
        <div
          role="alert"
          data-testid="speech-error-alert"
          className="rounded-xl border border-[#FCA5A5] bg-[#FEE2E2] px-3.5 py-2.5 text-[15px] font-semibold text-[#991B1B] flex flex-wrap items-center justify-between gap-2"
        >
          <span className="min-w-0 flex-1">{speechError}</span>
          {micSupported && !conversationActive && (
            <button
              type="button"
              data-testid="speech-retry-btn"
              onClick={onStartConversation}
              className="min-h-[40px] shrink-0 rounded-lg bg-[#991B1B] hover:bg-[#7F1D1D] px-3 py-1.5 text-[13px] font-extrabold text-white"
            >
              மீண்டும் முயற்சி · Retry
            </button>
          )}
        </div>
      )}
    </section>
  );
}
