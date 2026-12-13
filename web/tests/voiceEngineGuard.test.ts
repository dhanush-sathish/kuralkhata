import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BILLING_MIC_LABELS,
  createVoiceEngineGuard,
  getBillingMicLabel,
} from '../src/utils/voiceEngineGuard.ts';

test('voiceEngineGuard: enforces single active engine, stops previous engine before starting next, and invalidates stale async starts', () => {
  const guard = createVoiceEngineGuard();
  let stopCount = 0;

  assert.equal(guard.getState().activeEngine, 'none');
  assert.equal(guard.getState().visualState, 'ready');
  assert.equal(BILLING_MIC_LABELS.ready.ta, 'தயார்');

  // Start Live -> stops any prior engine and enters connecting
  const s1 = guard.beginStart('live', () => {
    stopCount += 1;
  });
  assert.equal(stopCount, 1);
  assert.equal(guard.getState().activeEngine, 'live');
  assert.equal(guard.getState().visualState, 'connecting');
  assert.equal(getBillingMicLabel('connecting', 'live').ta, 'இணைக்கிறது...');

  // Rapid stop invalidates s1
  guard.markStopped(() => {
    stopCount += 1;
  });
  assert.equal(stopCount, 2);
  assert.equal(guard.getState().activeEngine, 'none');
  assert.equal(guard.getState().visualState, 'stopped');
  assert.equal(getBillingMicLabel('stopped', 'none').ta, 'நிறுத்தப்பட்டது');

  // Stale s1 markListening must be ignored!
  assert.equal(guard.markListening(s1.generation, 'live'), false);
  assert.equal(guard.getState().visualState, 'stopped');

  // Live fails -> transitions cleanly to failure with fallback flag enabled (no auto-retry loop)
  const s2 = guard.beginStart('live', () => {
    stopCount += 1;
  });
  guard.markFailure(s2.generation, 'Live unavailable', { enableFallback: true });
  assert.equal(guard.getState().activeEngine, 'none');
  assert.equal(guard.getState().visualState, 'failure');
  assert.equal(guard.getState().fallbackActive, true);
  assert.equal(getBillingMicLabel('failure', 'none').ta, 'இணைப்பு இல்லை');

  // Reuse same primary mic in explicit browser fallback mode
  const s3 = guard.beginStart('browser', () => {
    stopCount += 1;
  });
  assert.equal(guard.getState().activeEngine, 'browser');
  assert.equal(guard.getState().visualState, 'listening');
  assert.equal(
    getBillingMicLabel('listening', 'browser').engineBadgeTa,
    'உலாவி குரல் · Browser mic'
  );
  assert.equal(guard.markListening(s3.generation, 'browser'), true);
});

test('voiceEngineGuard: deduplicates one spoken final transcript across engines within window', () => {
  const guard = createVoiceEngineGuard();
  const t0 = 10_000;

  assert.equal(guard.shouldProcessTranscript('live', 'Noodles rendu packet', t0), true);
  // Same transcript arriving on browser fallback within dedupe window must be ignored
  assert.equal(guard.shouldProcessTranscript('browser', 'noodles rendu packet!', t0 + 800), false);
  // Distinct transcript is processed
  assert.equal(guard.shouldProcessTranscript('browser', 'Adhu Maggi noodles', t0 + 1200), true);
  // Same phrase after dedupe window expires is allowed (intentional second purchase)
  assert.equal(guard.shouldProcessTranscript('live', 'Noodles rendu packet', t0 + 5000), true);
});
