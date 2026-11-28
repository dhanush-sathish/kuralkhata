import { useCallback, useEffect, useRef, useState } from 'react';

export type SpeechLang = 'ta-IN' | 'en-IN' | 'hi-IN';

interface SpeechRecognitionAlternativeLike {
  transcript: string;
  confidence: number;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  error: string;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechCtor | null {
  const win = window as unknown as {
    SpeechRecognition?: SpeechCtor;
    webkitSpeechRecognition?: SpeechCtor;
  };
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

function isSecureVoiceContext(): boolean {
  const host = window.location.hostname;
  return (
    window.location.protocol === 'https:' ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '[::1]'
  );
}

export function speakReply(text: string, lang: SpeechLang = 'ta-IN'): void {
  if (typeof window === 'undefined' || !('speechSynthesis' in window) || !text.trim()) {
    return;
  }
  try {
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    const voices = window.speechSynthesis.getVoices();
    const tamilVoice = voices.find((v) => v.lang.toLowerCase().startsWith('ta'));
    const enInVoice = voices.find((v) => v.lang.toLowerCase().startsWith('en-in'));
    if (lang === 'ta-IN' && tamilVoice) {
      utterance.voice = tamilVoice;
      utterance.lang = tamilVoice.lang;
    } else if (enInVoice) {
      utterance.voice = enInVoice;
      utterance.lang = enInVoice.lang;
    } else {
      utterance.lang = 'en-IN';
    }
    utterance.rate = 0.98;
    window.speechSynthesis.speak(utterance);
  } catch {
    // Ignore speech synthesis errors on unsupported browsers
  }
}

export function useSpeechInput(onFinalTranscript: (transcript: string, confidence: number) => void) {
  const [lang, setLang] = useState<SpeechLang>('ta-IN');
  const [listening, setListening] = useState(false);
  const [interimText, setInterimText] = useState('');
  const [speechError, setSpeechError] = useState<string | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const onFinalRef = useRef(onFinalTranscript);
  onFinalRef.current = onFinalTranscript;

  const hasApi = typeof window !== 'undefined' && Boolean(getSpeechRecognitionCtor());
  const secureOk = typeof window !== 'undefined' && isSecureVoiceContext();
  const micSupported = hasApi && secureOk;

  let disabledReason: string | null = null;
  if (typeof window !== 'undefined') {
    if (!secureOk) {
      disabledReason =
        'Mic disabled on plain HTTP over LAN. Open on localhost or via HTTPS tunnel; typed input works below.';
    } else if (!hasApi) {
      disabledReason =
        'Browser speech recognition unavailable (use Chrome/Edge or typed input below).';
    }
  }

  const stopListening = useCallback(() => {
    try {
      recognitionRef.current?.stop();
    } catch {
      // ignore
    }
    setListening(false);
  }, []);

  const startListening = useCallback(() => {
    if (!micSupported) return;
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) return;

    setSpeechError(null);
    setInterimText('');

    const rec = new Ctor();
    rec.lang = lang;
    rec.continuous = false;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    rec.onresult = (event) => {
      let interim = '';
      let finalTranscript = '';
      let confidence = 0.85;

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        const alt = res[0];
        if (res.isFinal) {
          finalTranscript += alt.transcript;
          if (typeof alt.confidence === 'number' && alt.confidence > 0) {
            confidence = alt.confidence;
          }
        } else {
          interim += alt.transcript;
        }
      }

      setInterimText(interim.trim());
      if (finalTranscript.trim()) {
        setInterimText('');
        setListening(false);
        onFinalRef.current(finalTranscript.trim(), confidence);
      }
    };

    rec.onerror = (ev) => {
      setListening(false);
      setInterimText('');
      if (ev.error !== 'no-speech' && ev.error !== 'aborted') {
        setSpeechError(`Mic error (${ev.error}). You can type below.`);
      }
    };

    rec.onend = () => {
      setListening(false);
    };

    recognitionRef.current = rec;
    try {
      rec.start();
      setListening(true);
    } catch {
      setListening(false);
      setSpeechError('Could not start microphone. Type your command below.');
    }
  }, [lang, micSupported]);

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.abort();
      } catch {
        // ignore
      }
    };
  }, []);

  return {
    lang,
    setLang,
    listening,
    interimText,
    speechError,
    micSupported,
    disabledReason,
    startListening,
    stopListening,
  };
}
