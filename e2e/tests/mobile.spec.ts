import { expect, test } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';

test.describe('KuralKhata Mobile Experience (390x844)', () => {
  test.beforeEach(async ({ request }) => {
    const resetRes = await request.post('/api/demo/reset');
    expect(resetRes.ok()).toBeTruthy();
  });

  test('displays reconciled dashboard totals, primary Live toggle + manual fallback, live bill confirm + undo toast, Murugan disambiguation, and no overflow', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');

    // Wait for dashboard cards to populate with non-zero seeded totals
    const totalSalesCard = page.getByTestId('card-total-sales');
    await expect(totalSalesCard).not.toHaveText('—');
    await expect(totalSalesCard).not.toHaveText('₹0');
    await expect(page.getByTestId('card-credit-given')).not.toHaveText('₹0');
    await expect(page.getByTestId('card-pending-credit')).not.toHaveText('₹0');

    // No horizontal overflow at 390x844
    const overflow390 = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    expect(overflow390).toBe(false);

    // Primary Home layout: Live toggle is visible inside the mobile viewport and off by default
    const liveToggle = page.getByTestId('live-talk-toggle');
    await expect(liveToggle).toBeVisible();
    await expect(liveToggle).toHaveAttribute('aria-checked', 'false');
    const liveBox = await liveToggle.boundingBox();
    expect(liveBox).not.toBeNull();
    expect(liveBox!.y + liveBox!.height).toBeLessThanOrEqual(844);

    // Manual entry fallback (mic-btn + typed input) is collapsed by default and opens on tap
    const manualToggle = page.getByTestId('manual-entry-toggle');
    await expect(manualToggle).toBeVisible();
    await expect(page.getByTestId('manual-entry-panel')).toBeHidden();
    await manualToggle.click();
    await expect(page.getByTestId('manual-entry-panel')).toBeVisible();
    await expect(page.getByTestId('mic-btn')).toBeVisible();
    await expect(page.getByTestId('command-input')).toBeVisible();

    // Capture home screenshot at 390x844
    const screenshotDir = path.resolve(process.cwd(), 'screenshots');
    await fs.mkdir(screenshotDir, { recursive: true });
    await page.screenshot({ path: path.join(screenshotDir, 'home-390x844.png') });

    // Check Khata tab shows seeded customers including Murugan (Kumaran Road) Rs 1,250 and Karthik Rs 0
    await page.getByTestId('tab-khata').click();
    await expect(page.getByTestId('customer-list')).toContainText('Murugan');
    await expect(page.getByTestId('customer-list')).toContainText('Kumaran Road');
    await expect(page.getByTestId('customer-list')).toContainText('₹1,250');
    await expect(page.getByTestId('customer-list')).toContainText('Avinashi Road');
    await expect(page.getByTestId('customer-list')).toContainText('₹210');
    await expect(page.getByTestId('customer-list')).toContainText('Karthik');
    await expect(page.getByTestId('customer-list')).toContainText('₹0');

    // 1. Live bill draft flow: 4-item Kongu + explicit coriander price, UPI selection does not auto-commit
    await page.getByTestId('tab-home').click();
    if (await page.getByTestId('manual-entry-panel').isHidden()) {
      await manualToggle.click();
    }
    const initialSalesText = await totalSalesCard.textContent();

    await page
      .getByTestId('command-input')
      .fill('அஞ்சு கிலோ பருப்பு, பத்து கிலோ அரிசி, ஒன்றரை கிலோ தக்காளி, 20 ரூபா கொத்தமல்லி');
    await page.getByTestId('send-btn').click();

    const mobileBill = page.locator('.lg\\:hidden [data-testid="live-bill-ledger"]');
    await expect(mobileBill).toBeVisible({ timeout: 15000 });

    // Catalog grounding keeps matched items intact and asks before adding unlisted 'கொத்தமல்லி'
    const addCorianderBtn = page
      .getByTestId('clarification-card')
      .getByRole('button', { name: /Add\s+"கொத்தமல்லி"/ });
    if (await addCorianderBtn.isVisible()) {
      await addCorianderBtn.click();
    }
    await expect(mobileBill.getByTestId('live-bill-row')).toHaveCount(4, { timeout: 15000 });

    // Selecting UPI updates draft only without auto-opening/saving
    await mobileBill.getByTestId('payment-mode-upi').click();
    await expect(page.getByTestId('confirm-sheet')).toBeHidden();

    // Tap Save Live Bill -> opens ConfirmSheet -> Save -> Green Toast -> Undo Toast
    await mobileBill.getByTestId('save-live-bill-btn').click();
    const confirmSheet = page.getByTestId('confirm-sheet');
    await expect(confirmSheet).toBeVisible();
    await expect(confirmSheet).toContainText('UPI');
    await page.getByTestId('confirm-save-btn').click();

    const savedToast = page.getByTestId('saved-toast');
    await expect(savedToast).toBeVisible();
    await expect(totalSalesCard).not.toHaveText(initialSalesText ?? '');

    // Undo from toast binds cleanly to the saved entry and restores total sales
    await page.getByTestId('toast-undo-btn').click();
    await expect(confirmSheet).toBeVisible();
    await page.getByTestId('confirm-save-btn').click();
    await expect(totalSalesCard).toHaveText(initialSalesText ?? '');

    // 2. Customer disambiguation + ConfirmSheet + Khata balance verification
    await page.getByTestId('command-input').fill('Murugan Kumaran 450 credit podu');
    await page.getByTestId('send-btn').click();

    const confirmBtn = page.getByTestId('confirm-save-btn');
    await expect(confirmBtn).toBeVisible({ timeout: 15000 });
    const confirmBox = await confirmBtn.boundingBox();
    expect(confirmBox).not.toBeNull();
    expect(confirmBox!.y + confirmBox!.height).toBeLessThanOrEqual(844);

    await page.screenshot({ path: path.join(screenshotDir, 'confirm-sheet-390x844.png') });

    await confirmBtn.click();
    await expect(page.getByTestId('saved-toast')).toBeVisible();
    await expect(page.getByTestId('assistant-reply')).toContainText(/சேமிக்கப்பட்டது|1,700/);

    await page.getByTestId('tab-khata').click();
    await expect(page.getByTestId('customer-list')).toContainText('₹1,700');

    // Verify no horizontal overflow at 360x740
    await page.setViewportSize({ width: 360, height: 740 });
    const overflow360 = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    expect(overflow360).toBe(false);
  });

  test('tapping fallback mic-btn + injected SpeechRecognition hits real POST /api/parse once per phrase for Tamil, Tanglish, and English and writes ledger only after explicit Save', async ({
    page,
    request,
  }) => {
    await page.addInitScript(() => {
      type FakeResultEvent = {
        resultIndex: number;
        results: Array<{
          isFinal: boolean;
          0: { transcript: string; confidence: number };
        }>;
      };

      class FakeSpeechRecognition {
        lang = '';
        continuous = false;
        interimResults = false;
        maxAlternatives = 1;
        onaudiostart: (() => void) | null = null;
        onspeechstart: (() => void) | null = null;
        onresult: ((ev: FakeResultEvent) => void) | null = null;
        onerror: ((ev: { error: string }) => void) | null = null;
        onend: (() => void) | null = null;
        active = false;

        constructor() {
          const w = window as unknown as { __fakeRecs?: FakeSpeechRecognition[] };
          w.__fakeRecs = w.__fakeRecs || [];
          w.__fakeRecs.push(this);
        }

        start() {
          this.active = true;
        }

        stop() {
          this.active = false;
        }

        abort() {
          this.active = false;
        }
      }

      const w = window as unknown as Record<string, unknown>;
      w.SpeechRecognition = FakeSpeechRecognition;
      w.webkitSpeechRecognition = FakeSpeechRecognition;
      w.__emitFinalSpeech = (transcript: string) => {
        const recs = (w.__fakeRecs as FakeSpeechRecognition[] | undefined) || [];
        const current = [...recs].reverse().find((r) => r.active) || recs[recs.length - 1];
        if (!current) {
          throw new Error('No SpeechRecognition instance active');
        }
        current.onaudiostart?.();
        current.onspeechstart?.();
        current.onresult?.({
          resultIndex: 0,
          results: [
            {
              isFinal: true,
              0: { transcript, confidence: 0.95 },
            },
          ],
        });
      };

      // Keep companion getUserMedia deterministic in headless Chromium so browser STT text submits cleanly
      if (navigator.mediaDevices) {
        navigator.mediaDevices.getUserMedia = async () => {
          const err = new Error('No physical mic in headless browser');
          err.name = 'NotFoundError';
          throw err;
        };
      }
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');

    const totalSalesCard = page.getByTestId('card-total-sales');
    await expect(totalSalesCard).not.toHaveText('—');
    await expect(totalSalesCard).not.toHaveText('₹0');
    const initialSalesText = (await totalSalesCard.textContent()) ?? '';

    const initialEntriesRes = await request.get('/api/entries');
    expect(initialEntriesRes.ok()).toBeTruthy();
    const initialEntriesJson = (await initialEntriesRes.json()) as { entries: unknown[] };
    const initialEntriesCount = initialEntriesJson.entries.length;

    // Open fallback Manual entry to reveal mic-btn
    await page.getByTestId('manual-entry-toggle').click();
    await expect(page.getByTestId('manual-entry-panel')).toBeVisible();

    const mobileBill = page.locator('.lg\\:hidden [data-testid="live-bill-ledger"]');
    const phrases = ['ரெண்டு கிலோ அரிசி', 'rendu kilo rice', 'two kilos of rice'];

    for (let i = 0; i < phrases.length; i++) {
      const phrase = phrases[i];

      // Ensure each phrase starts with a fresh draft and fresh mic-btn tap
      if (i > 0) {
        const clearBtn = mobileBill.getByRole('button', { name: /Clear|அழி/ });
        if (await clearBtn.isVisible()) {
          await clearBtn.click();
        }
        await expect(mobileBill.getByTestId('live-bill-row')).toHaveCount(0);

        const endBtn = page.getByTestId('end-conversation-btn');
        if (await endBtn.isVisible()) {
          await endBtn.click();
        }
      }

      let parseRequestCount = 0;
      const onRequest = (req: { url: () => string; method: () => string }) => {
        if (req.method() === 'POST' && req.url().includes('/api/parse')) {
          parseRequestCount += 1;
        }
      };
      page.on('request', onRequest);

      try {
        const micBtn = page.getByTestId('mic-btn');
        await expect(micBtn).toBeVisible();
        await micBtn.click();

        // Wait until the actual listening pill appears
        await expect(page.getByTestId('dark-voice-pill')).toBeVisible();

        const parseResponsePromise = page.waitForResponse(
          (res) => res.url().includes('/api/parse') && res.request().method() === 'POST',
          { timeout: 15000 }
        );

        await page.evaluate((spoken) => {
          const w = window as unknown as { __emitFinalSpeech: (s: string) => void };
          w.__emitFinalSpeech(spoken);
        }, phrase);

        const parseRes = await parseResponsePromise;
        expect(parseRes.status()).toBe(200);

        // Wait briefly to guarantee no duplicate submission fires
        await page.waitForTimeout(350);
        expect(parseRequestCount).toBe(1);

        // Verify exactly 1 bill row for 2 kg rice
        await expect(mobileBill).toBeVisible();
        const rows = mobileBill.getByTestId('live-bill-row');
        await expect(rows).toHaveCount(1);
        const rowText = (await rows.first().textContent()) ?? '';
        expect(rowText).toMatch(/அரிசி|rice/i);
        expect(rowText).toMatch(/2\s*(கிலோ|kg)/i);

        // Confirm ledger has NOT changed before explicit Save
        await expect(totalSalesCard).toHaveText(initialSalesText);
        const beforeSaveEntriesRes = await request.get('/api/entries');
        const beforeSaveEntries = (await beforeSaveEntriesRes.json()) as { entries: unknown[] };
        expect(beforeSaveEntries.entries.length).toBe(initialEntriesCount);
      } finally {
        page.off('request', onRequest);
      }
    }

    // End listening session cleanly so the floating pill never obstructs Save/ConfirmSheet
    const endBtn = page.getByTestId('end-conversation-btn');
    if (await endBtn.isVisible()) {
      await endBtn.click();
    }

    // Select Cash payment mode -> still must NOT commit to ledger before explicit Save
    await mobileBill.getByTestId('payment-mode-cash').click();
    await expect(page.getByTestId('confirm-sheet')).toBeHidden();
    const afterModeEntriesRes = await request.get('/api/entries');
    const afterModeEntries = (await afterModeEntriesRes.json()) as { entries: unknown[] };
    expect(afterModeEntries.entries.length).toBe(initialEntriesCount);

    // Open ConfirmSheet -> still must NOT commit before confirm-save-btn
    await mobileBill.getByTestId('save-live-bill-btn').click();
    const confirmSheet = page.getByTestId('confirm-sheet');
    await expect(confirmSheet).toBeVisible();
    const beforeConfirmEntriesRes = await request.get('/api/entries');
    const beforeConfirmEntries = (await beforeConfirmEntriesRes.json()) as { entries: unknown[] };
    expect(beforeConfirmEntries.entries.length).toBe(initialEntriesCount);

    // Explicit Save writes the ledger entry and updates total sales
    await page.getByTestId('confirm-save-btn').click();
    await expect(page.getByTestId('saved-toast')).toBeVisible();
    await expect(totalSalesCard).not.toHaveText(initialSalesText);

    const afterSaveEntriesRes = await request.get('/api/entries');
    const afterSaveEntries = (await afterSaveEntriesRes.json()) as { entries: unknown[] };
    expect(afterSaveEntries.entries.length).toBe(initialEntriesCount + 1);
  });

  test('order -> edit -> split/negated payment & premature-commit guards -> confirm once -> persists across page reload; denied mic keeps bill editable with Retry', async ({
    page,
    request,
  }) => {
    // Deny getUserMedia so we also verify real denied-mic fallback behavior
    await page.addInitScript(() => {
      if (navigator.mediaDevices) {
        navigator.mediaDevices.getUserMedia = async () => {
          const err = new Error('Permission denied');
          err.name = 'NotAllowedError';
          throw err;
        };
      }
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');

    const totalSalesCard = page.getByTestId('card-total-sales');
    await expect(totalSalesCard).not.toHaveText('—');
    await expect(totalSalesCard).not.toHaveText('₹0');
    const initialSalesText = (await totalSalesCard.textContent()) ?? '';

    const initialEntriesRes = await request.get('/api/entries');
    const initialEntriesCount = ((await initialEntriesRes.json()) as { entries: unknown[] }).entries.length;

    // 1. Order items via Live action path (same shared draft pipeline)
    await page.evaluate(() => {
      window.kuralkhataTestLiveAction?.({
        type: 'action',
        action: 'add_items',
        items: [
          { canonical_item: 'rice', quantity: 2, unit: 'kg', price_unknown: false },
          { canonical_item: 'toor dal', quantity: 1, unit: 'kg', price_unknown: false },
        ],
      });
    });

    const mobileBill = page.locator('.lg\\:hidden [data-testid="live-bill-ledger"]');
    await expect(mobileBill).toBeVisible({ timeout: 10000 });
    await expect(mobileBill.getByTestId('live-bill-row')).toHaveCount(2);

    // 2. Denied mic permission on Live toggle leaves bill intact & editable, expands manual fallback, shows Retry
    await page.getByTestId('live-talk-toggle').click();
    await expect(page.getByTestId('live-talk-notice')).toBeVisible();
    await expect(page.getByTestId('live-retry-btn')).toBeVisible();
    await expect(page.getByTestId('manual-entry-panel')).toBeVisible();
    await expect(mobileBill.getByTestId('live-bill-row')).toHaveCount(2);

    // 3. Edit quantity via Live update action (toor dal 1 kg -> 0.5 kg) — zero ledger writes
    await page.evaluate(() => {
      window.kuralkhataTestLiveAction?.({
        type: 'action',
        action: 'update_item_quantity',
        canonical_item: 'toor dal',
        quantity: 0.5,
        unit: 'kg',
      });
    });
    await expect(mobileBill).toContainText(/0\.5|500/);

    // 4. Ask payment method, then speak split payment "100 GPay, meedhi kadan" -> blocks single-entry split
    await page.evaluate(() => {
      window.kuralkhataTestLiveAction?.({
        type: 'action',
        action: 'request_payment_method',
        offer_credit: true,
        total_paise: 20000,
      });
      window.kuralkhataTestLiveTranscript?.('100 GPay, meedhi kadan', {
        isFinal: true,
        endpointReliable: true,
        utteranceId: 'e2e-u1',
      });
    });
    await expect(page.getByTestId('split-payment-review')).toBeVisible();
    await expect(page.getByTestId('confirm-sheet')).toBeHidden();
    expect(((await (await request.get('/api/entries')).json()) as { entries: unknown[] }).entries.length).toBe(
      initialEntriesCount
    );

    // 5. Negated payment correction "GPay illa, cash" resolves to Cash and opens ConfirmSheet (still 0 writes)
    await page.evaluate(() => {
      window.kuralkhataTestLiveAction?.({
        type: 'action',
        action: 'request_payment_method',
        offer_credit: false,
        total_paise: 20000,
      });
      window.kuralkhataTestLiveTranscript?.('GPay illa, cash', {
        isFinal: true,
        endpointReliable: true,
        utteranceId: 'e2e-u2',
      });
    });
    const confirmSheet = page.getByTestId('confirm-sheet');
    await expect(confirmSheet).toBeVisible();
    await expect(confirmSheet).toContainText(/Cash|ரொக்கம்/i);

    // 6. Partial "sari" (isFinal=false) MUST NOT commit!
    await page.evaluate(() => {
      window.kuralkhataTestLiveTranscript?.('sari', {
        isFinal: false,
        endpointReliable: false,
        utteranceId: 'e2e-u3',
      });
    });
    await page.waitForTimeout(250);
    await expect(confirmSheet).toBeVisible();
    expect(((await (await request.get('/api/entries')).json()) as { entries: unknown[] }).entries.length).toBe(
      initialEntriesCount
    );

    // 7. Correction "save panna vendaam" cancels review sheet without touching ledger
    await page.evaluate(() => {
      window.kuralkhataTestLiveTranscript?.('save panna vendaam', {
        isFinal: true,
        endpointReliable: true,
        utteranceId: 'e2e-u4',
      });
    });
    await expect(confirmSheet).toBeHidden();
    await expect(mobileBill.getByTestId('live-bill-row')).toHaveCount(2);
    expect(((await (await request.get('/api/entries')).json()) as { entries: unknown[] }).entries.length).toBe(
      initialEntriesCount
    );

    // 8. Re-open review and confirm ONCE explicitly via Save button
    await mobileBill.getByTestId('save-live-bill-btn').click();
    await expect(confirmSheet).toBeVisible();
    await page.getByTestId('confirm-save-btn').click();
    await expect(page.getByTestId('saved-toast')).toBeVisible();
    await expect(totalSalesCard).not.toHaveText(initialSalesText);
    const updatedSalesText = (await totalSalesCard.textContent()) ?? '';

    expect(((await (await request.get('/api/entries')).json()) as { entries: unknown[] }).entries.length).toBe(
      initialEntriesCount + 1
    );

    // 9. Verify transaction and updated dashboard total persist across browser page reload
    // (Note: local volatile demo store survives page refresh and resets on server restart)
    await page.reload();
    await expect(totalSalesCard).toHaveText(updatedSalesText);
    await page.getByTestId('tab-sales').click();
    await expect(page.locator('main')).toContainText(/rice|அரிசி/i);
  });
});
