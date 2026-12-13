import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createLiveVoiceCoordinator,
  matchSpokenApproval,
  matchSpokenPaymentMode,
  resolveSpokenPayment,
  type LiveVoiceSnapshot,
} from '../src/utils/liveVoiceController';

function baseSnapshot(overrides: Partial<LiveVoiceSnapshot> = {}): LiveVoiceSnapshot {
  return {
    activeSessionId: 1,
    openDraftKey: 'draft-1:v1',
    approvedDraftKey: null,
    submitLocked: false,
    rowCount: 2,
    hasUnpriced: false,
    awaitingPaymentMethod: false,
    offerCreditOnPayment: false,
    hasCustomer: false,
    billTotalPaise: 20000,
    openingBalancePaise: 0,
    ...overrides,
  };
}

test('matchSpokenApproval rejects Tamil/Tanglish/Hindi negations & corrections and requires standalone affirmative', () => {
  // Required prompt test cases
  assert.equal(matchSpokenApproval('save panna vendaam'), 'reject');
  assert.equal(matchSpokenApproval('seri aana quantity maathu'), 'reject');
  assert.equal(matchSpokenApproval('sari arai kilo vendam'), 'reject');
  assert.equal(matchSpokenApproval('aam, seminga'), 'approve');

  // Standalone Tamil & Tanglish approvals
  assert.equal(matchSpokenApproval('ஆமா'), 'approve');
  assert.equal(matchSpokenApproval('ஆமாம், சேமிங்க'), 'approve');
  assert.equal(matchSpokenApproval('சரி சேமிங்க'), 'approve');
  assert.equal(matchSpokenApproval('yes save'), 'approve');

  // Compound non-standalone utterances with extra words must NOT approve
  assert.equal(matchSpokenApproval('sari arai kilo'), 'unclear');
  assert.equal(matchSpokenApproval('ok add two kilo sugar'), 'unclear');
  assert.equal(matchSpokenApproval('ஹலோ அண்ணா'), 'unclear');

  // Hindi & Tamil rejections
  assert.equal(matchSpokenApproval('nahi ruko'), 'reject');
  assert.equal(matchSpokenApproval('नहीं मत सेव करो'), 'reject');
  assert.equal(matchSpokenApproval('சரி ஆனால் விலை மாற்று'), 'reject');
});

test('resolveSpokenPayment handles negated methods and split/partial settlements with exact paise arithmetic', () => {
  // Negated method corrections
  const gpayIllaCash = resolveSpokenPayment('GPay illa, cash', { allowCredit: false });
  assert.equal(gpayIllaCash.kind, 'single');
  if (gpayIllaCash.kind === 'single') {
    assert.equal(gpayIllaCash.mode, 'cash');
    assert.deepEqual(gpayIllaCash.negatedModes, ['upi']);
  }
  assert.equal(matchSpokenPaymentMode('GPay illa, cash', false), 'cash');

  const cashIllaGpay = resolveSpokenPayment('Cash illa, GPay', { allowCredit: false });
  assert.equal(cashIllaGpay.kind, 'single');
  if (cashIllaGpay.kind === 'single') {
    assert.equal(cashIllaGpay.mode, 'upi');
    assert.deepEqual(cashIllaGpay.negatedModes, ['cash']);
  }
  assert.equal(matchSpokenPaymentMode('Cash illa, GPay', false), 'upi');

  // Negation without alternative -> clarify (never wrongly resolves to negated mode)
  const gpayIllaOnly = resolveSpokenPayment('GPay illa', { allowCredit: false });
  assert.equal(gpayIllaOnly.kind, 'clarify');
  assert.equal(matchSpokenPaymentMode('GPay illa', false), null);

  // Split: "100 GPay, meedhi kadan" with selected customer (bill ₹200 + opening ₹180 = ₹380, paid ₹100 -> due ₹280)
  const partialWithCustomer = resolveSpokenPayment('100 GPay, meedhi kadan', {
    allowCredit: true,
    billTotalPaise: 20000,
    openingBalancePaise: 18000,
    hasCustomer: true,
  });
  assert.equal(partialWithCustomer.kind, 'split_unsupported');
  if (partialWithCustomer.kind === 'split_unsupported') {
    assert.equal(partialWithCustomer.paidUpiPaise, 10000);
    assert.equal(partialWithCustomer.paidCashPaise, 0);
    assert.equal(partialWithCustomer.billTotalPaise, 20000);
    assert.equal(partialWithCustomer.openingBalancePaise, 18000);
    assert.equal(partialWithCustomer.totalPayablePaise, 38000);
    assert.equal(partialWithCustomer.remainingDuePaise, 28000);
    assert.equal(partialWithCustomer.creditRemainder, true);
    assert.equal(partialWithCustomer.missingCustomer, false);
  }
  // matchSpokenPaymentMode must NEVER silently collapse split payment to 'upi'
  assert.equal(matchSpokenPaymentMode('100 GPay, meedhi kadan', true), null);

  // Split without selected customer flags missingCustomer
  const partialNoCustomer = resolveSpokenPayment('100 GPay, meedhi kadan', {
    allowCredit: false,
    billTotalPaise: 20000,
    openingBalancePaise: 0,
    hasCustomer: false,
  });
  assert.equal(partialNoCustomer.kind, 'split_unsupported');
  if (partialNoCustomer.kind === 'split_unsupported') {
    assert.equal(partialNoCustomer.missingCustomer, true);
    assert.equal(partialNoCustomer.remainingDuePaise, 10000);
  }

  // Split cash + UPI: "50 cash, 100 GPay"
  const cashAndGpay = resolveSpokenPayment('50 cash, 100 GPay', {
    allowCredit: false,
    billTotalPaise: 15000,
    openingBalancePaise: 0,
    hasCustomer: false,
  });
  assert.equal(cashAndGpay.kind, 'split_unsupported');
  if (cashAndGpay.kind === 'split_unsupported') {
    assert.equal(cashAndGpay.paidCashPaise, 5000);
    assert.equal(cashAndGpay.paidUpiPaise, 10000);
    assert.equal(cashAndGpay.paidTotalPaise, 15000);
    assert.equal(cashAndGpay.remainingDuePaise, 0);
  }
  assert.equal(matchSpokenPaymentMode('50 cash, 100 GPay', false), null);
});

test('coordinator stops premature commit on partial "sari" followed by "arai kilo vendam"', () => {
  const coordinator = createLiveVoiceCoordinator();
  const snap = baseSnapshot({ openDraftKey: 'draft-10:v1' });

  // Streaming chunk 1: partial "sari" (NOT final) -> caption_only, ZERO commits!
  const step1 = coordinator.handleInputTranscript(
    {
      sessionId: 1,
      utteranceId: 's1-u1',
      chunk: 'sari',
      utterance: 'sari',
      isFinal: false,
      endpointReliable: false,
    },
    snap
  );
  assert.equal(step1.effect, 'caption_only');

  // Streaming chunk 2: final "sari arai kilo vendam" -> cancels draft, ZERO commits!
  const step2 = coordinator.handleInputTranscript(
    {
      sessionId: 1,
      utteranceId: 's1-u1',
      chunk: 'arai kilo vendam',
      utterance: 'sari arai kilo vendam',
      isFinal: true,
      endpointReliable: true,
    },
    snap
  );
  assert.equal(step2.effect, 'cancel_draft');
});

test('coordinator keeps draft open when provider lacks reliable user endpoint and counts unclear once per utterance', () => {
  const coordinator = createLiveVoiceCoordinator();
  const snap = baseSnapshot({ openDraftKey: 'draft-11:v1' });

  // Provider does not report finished/reliable endpoint -> NEVER commits even for "aam, seminga"
  const unreliable = coordinator.handleInputTranscript(
    {
      sessionId: 1,
      utteranceId: 's1-u1',
      chunk: 'aam, seminga',
      utterance: 'aam, seminga',
      isFinal: true,
      endpointReliable: false,
    },
    snap
  );
  assert.equal(unreliable.effect, 'caption_only');
  assert.equal(coordinator.getUnclearCount(), 0);

  // Streaming unclear fragments from same utterance do NOT increment unclearCount
  for (const frag of ['hmm', 'hmm ok wait maybe', 'hmm ok wait maybe uh']) {
    const partial = coordinator.handleInputTranscript(
      {
        sessionId: 1,
        utteranceId: 's1-u2',
        chunk: frag,
        utterance: frag,
        isFinal: false,
        endpointReliable: false,
      },
      snap
    );
    assert.equal(partial.effect, 'caption_only');
  }
  assert.equal(coordinator.getUnclearCount(), 0);

  // Finalizing utterance u2 counts unclear ONLY ONCE
  const unclear1 = coordinator.handleInputTranscript(
    {
      sessionId: 1,
      utteranceId: 's1-u2',
      chunk: 'hello',
      utterance: 'hello anna',
      isFinal: true,
      endpointReliable: true,
    },
    snap
  );
  assert.equal(unclear1.effect, 'prompt_unclear');
  if (unclear1.effect === 'prompt_unclear') {
    assert.equal(unclear1.fallbackToTap, false);
  }
  assert.equal(coordinator.getUnclearCount(), 1);

  // Re-emitting same utteranceId does NOT increment again
  const unclear1Repeat = coordinator.handleInputTranscript(
    {
      sessionId: 1,
      utteranceId: 's1-u2',
      chunk: 'hello',
      utterance: 'hello anna',
      isFinal: true,
      endpointReliable: true,
    },
    snap
  );
  assert.equal(unclear1Repeat.effect, 'prompt_unclear');
  assert.equal(coordinator.getUnclearCount(), 1);

  // Second distinct finalized unclear utterance triggers fallbackToTap
  const unclear2 = coordinator.handleInputTranscript(
    {
      sessionId: 1,
      utteranceId: 's1-u3',
      chunk: 'vanakkam',
      utterance: 'vanakkam anna',
      isFinal: true,
      endpointReliable: true,
    },
    snap
  );
  assert.equal(unclear2.effect, 'prompt_unclear');
  if (unclear2.effect === 'prompt_unclear') {
    assert.equal(unclear2.fallbackToTap, true);
  }
  assert.equal(coordinator.getUnclearCount(), 2);
});

test('coordinator enforces draft version binding, per-utterance consumption, session isolation, and edit invalidation', () => {
  const coordinator = createLiveVoiceCoordinator();

  // Utterance starts on draft-20:v1
  const partialOnV1 = coordinator.handleInputTranscript(
    {
      sessionId: 2,
      utteranceId: 's2-u1',
      chunk: 'aam',
      utterance: 'aam',
      isFinal: false,
      endpointReliable: false,
    },
    baseSnapshot({ activeSessionId: 2, openDraftKey: 'draft-20:v1' })
  );
  assert.equal(partialOnV1.effect, 'caption_only');

  // Draft version changes to v2 before utterance finishes -> MUST NOT commit v2!
  const finalOnV2 = coordinator.handleInputTranscript(
    {
      sessionId: 2,
      utteranceId: 's2-u1',
      chunk: 'seminga',
      utterance: 'aam, seminga',
      isFinal: true,
      endpointReliable: true,
    },
    baseSnapshot({ activeSessionId: 2, openDraftKey: 'draft-20:v2' })
  );
  assert.equal(finalOnV2.effect, 'ignored_draft_changed');

  // Valid utterance on v2 commits ONCE, then per-utterance consumed flag blocks replay
  const validCommit = coordinator.handleInputTranscript(
    {
      sessionId: 2,
      utteranceId: 's2-u2',
      chunk: 'aam, seminga',
      utterance: 'aam, seminga',
      isFinal: true,
      endpointReliable: true,
    },
    baseSnapshot({ activeSessionId: 2, openDraftKey: 'draft-20:v2' })
  );
  assert.equal(validCommit.effect, 'commit_draft');

  const replaySameUtterance = coordinator.handleInputTranscript(
    {
      sessionId: 2,
      utteranceId: 's2-u2',
      chunk: 'aam, seminga',
      utterance: 'aam, seminga',
      isFinal: true,
      endpointReliable: true,
    },
    baseSnapshot({ activeSessionId: 2, openDraftKey: 'draft-20:v2' })
  );
  assert.equal(replaySameUtterance.effect, 'ignored_consumed');

  // Provider action consuming utterance prevents transcript double-fire
  assert.equal(coordinator.consumeUtterance('s2-u3'), true);
  assert.equal(coordinator.consumeUtterance('s2-u3'), false);
  const blockedByProvider = coordinator.handleInputTranscript(
    {
      sessionId: 2,
      utteranceId: 's2-u3',
      chunk: 'aam, seminga',
      utterance: 'aam, seminga',
      isFinal: true,
      endpointReliable: true,
    },
    baseSnapshot({ activeSessionId: 2, openDraftKey: 'draft-20:v2' })
  );
  assert.equal(blockedByProvider.effect, 'ignored_consumed');

  // Invalidate pending speech after edit/cancel/reconnect
  coordinator.handleInputTranscript(
    {
      sessionId: 2,
      utteranceId: 's2-u4',
      chunk: 'aam',
      utterance: 'aam',
      isFinal: false,
      endpointReliable: false,
    },
    baseSnapshot({ activeSessionId: 2, openDraftKey: 'draft-20:v2' })
  );
  coordinator.invalidatePendingSpeech();
  const afterInvalidate = coordinator.handleInputTranscript(
    {
      sessionId: 2,
      utteranceId: 's2-u4',
      chunk: 'seminga',
      utterance: 'aam, seminga',
      isFinal: true,
      endpointReliable: true,
    },
    baseSnapshot({ activeSessionId: 2, openDraftKey: 'draft-20:v2' })
  );
  assert.equal(afterInvalidate.effect, 'ignored_invalidated');

  // Stale session dropped
  const staleSession = coordinator.handleInputTranscript(
    {
      sessionId: 1,
      utteranceId: 's1-u9',
      chunk: 'aam, seminga',
      utterance: 'aam, seminga',
      isFinal: true,
      endpointReliable: true,
    },
    baseSnapshot({ activeSessionId: 2, openDraftKey: 'draft-20:v2' })
  );
  assert.equal(staleSession.effect, 'ignored_stale_session');
});
