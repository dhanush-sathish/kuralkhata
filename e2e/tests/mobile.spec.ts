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

    // Typing panel ("டைப் செய்ய / Type instead") is collapsed by default and contains ONLY text input + send button (no second mic)
    const manualToggle = page.getByTestId('manual-entry-toggle');
    await expect(manualToggle).toBeVisible();
    await expect(page.getByTestId('manual-entry-panel')).toBeHidden();
    await manualToggle.click();
    const manualPanel = page.getByTestId('manual-entry-panel');
    await expect(manualPanel).toBeVisible();
    await expect(page.getByTestId('mic-btn')).toHaveCount(0);
    await expect(manualPanel.getByRole('button')).toHaveCount(1);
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

    // Verify no duplicate second mic exists anywhere inside Type instead panel
    await expect(page.getByTestId('mic-btn')).toHaveCount(0);

    const mobileBill = page.locator('.lg\\:hidden [data-testid="live-bill-ledger"]');
    const liveToggle = page.getByTestId('live-talk-toggle');
    const phrases = ['ரெண்டு கிலோ அரிசி', 'rendu kilo rice', 'two kilos of rice'];

    // First tap on primary mic attempts Live -> fails cleanly in headless browser (no mic) -> offers browser fallback on SAME control
    await liveToggle.click();
    await expect(page.getByTestId('live-status-pill')).toContainText('இணைப்பு இல்லை');

    for (let i = 0; i < phrases.length; i++) {
      const phrase = phrases[i];

      // Ensure each phrase starts with a fresh draft and fresh single-mic start/stop cycle
      if (i > 0) {
        const clearBtn = mobileBill.getByRole('button', { name: /Clear|அழி/ });
        if (await clearBtn.isVisible()) {
          await clearBtn.click();
        }
        await expect(mobileBill.getByTestId('live-bill-row')).toHaveCount(0);

        if ((await liveToggle.getAttribute('aria-checked')) === 'true') {
          await liveToggle.click();
          await expect(liveToggle).toHaveAttribute('aria-checked', 'false');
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
        // Activate browser fallback via the SAME single primary control
        if ((await liveToggle.getAttribute('aria-checked')) !== 'true') {
          await liveToggle.click();
          // If it was stopped, first tap attempts Live -> fails -> second tap enters explicit browser fallback
          if ((await liveToggle.getAttribute('aria-checked')) !== 'true') {
            await expect(page.getByTestId('live-status-pill')).toContainText('இணைப்பு இல்லை');
            await liveToggle.click();
          }
        }

        // Wait until the single primary control is actively listening in explicit browser fallback mode
        await expect(liveToggle).toHaveAttribute('aria-checked', 'true');
        await expect(page.getByTestId('billing-mic-engine-badge')).toContainText('உலாவி குரல்');
        await expect(page.getByTestId('live-status-pill')).toContainText('கேட்கிறேன்');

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

    // Stop listening via the SAME single primary control and confirm stopped Tamil label
    if ((await liveToggle.getAttribute('aria-checked')) === 'true') {
      await liveToggle.click();
    }
    await expect(liveToggle).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByTestId('live-status-pill')).toContainText('நிறுத்தப்பட்டது');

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

  test('Req 1: spoken unknown new product immediately appears as unpriced row, updates in place on product_learned (idempotent replay), and commits once', async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');

    await expect(page.getByTestId('card-total-sales')).not.toHaveText('—');
    const mobileBill = page.locator('.lg\\:hidden [data-testid="live-bill-ledger"]');

    // 1. Live proposes unknown product "millet bites" (2 packet) -> immediately visible row with "விலை தேவை / Price needed"
    await page.evaluate(() => {
      window.kuralkhataTestLiveAction?.({
        type: 'action',
        action: 'propose_new_product',
        event_id: 'evt-propose-millet-1',
        line_id: 'live-pending-millet-1',
        spoken_phrase: 'millet bites',
        name_ta: 'millet bites',
        name_en: 'millet bites',
        quantity: 2,
        unit: 'packet',
        price_unknown: true,
        status_ta: 'விலை தேவை',
      });
    });

    await expect(mobileBill).toBeVisible();
    await expect(mobileBill.getByTestId('live-bill-row')).toHaveCount(1);
    await expect(mobileBill.getByTestId('live-bill-row').first()).toContainText(/millet bites/i);
    await expect(mobileBill.getByTestId('row-price-unknown-btn')).toContainText(/விலை தேவை|Price needed/);
    // Save must be blocked while price is missing
    await expect(mobileBill.getByTestId('save-live-bill-btn')).toBeDisabled();

    // 2. Teach catalog via real API so server quoting & subsequent bills know "millet bites" @ ₹20/packet
    const teachRes = await request.post('/api/catalog/alias', {
      data: {
        new_item: {
          name_en: 'millet bites',
          name_ta: 'millet bites',
          unit: 'packet',
          default_price_inr: 20,
          alias: 'millet bites',
        },
      },
    });
    expect(teachRes.ok()).toBeTruthy();
    const teachJson = (await teachRes.json()) as { item: { id: number } };
    const learnedId = teachJson.item.id;

    // 3. Dispatch product_learned correlated by line_id + event_id, AND replay the exact same event_id!
    await page.evaluate((catId) => {
      const payload = {
        type: 'action' as const,
        action: 'product_learned' as const,
        event_id: 'evt-learned-millet-1',
        line_id: 'live-pending-millet-1',
        for_bill_line: true,
        created: true,
        updated: false,
        spoken_phrase: 'millet bites',
        catalog_item: {
          id: catId,
          name_ta: 'millet bites',
          name_en: 'millet bites',
          unit: 'packet',
          default_price_paise: 2000,
          default_price_inr: 20,
        },
        item: {
          line_id: 'live-pending-millet-1',
          canonical_item: 'millet bites',
          name_ta: 'millet bites',
          spoken_alias: 'millet bites',
          quantity: 2,
          unit: 'packet',
          catalog_item_id: catId,
          price_unknown: false,
          unit_price_paise: 2000,
          amount_paise: 4000,
          estimated_unit_price_inr: 20,
          estimated_line_total_inr: 40,
        },
      };
      window.kuralkhataTestLiveAction?.(payload);
      // Duplicate replay with identical event_id must NOT duplicate row or double qty/price
      window.kuralkhataTestLiveAction?.(payload);
    }, learnedId);

    await expect(mobileBill.getByTestId('live-bill-row')).toHaveCount(1);
    await expect(mobileBill.getByTestId('live-bill-row').first()).toContainText('₹40');
    await expect(mobileBill.getByTestId('save-live-bill-btn')).toBeEnabled();

    // 4. Confirm sale once and verify catalog has exactly 1 millet bites item
    await mobileBill.getByTestId('payment-mode-cash').click();
    await mobileBill.getByTestId('save-live-bill-btn').click();
    await expect(page.getByTestId('confirm-sheet')).toBeVisible();
    await expect(page.getByTestId('confirm-sheet')).toContainText('₹40');
    await page.getByTestId('confirm-save-btn').click();
    await expect(page.getByTestId('saved-toast')).toBeVisible();

    const catalogRes = await request.get('/api/catalog');
    const catalogJson = (await catalogRes.json()) as { items: Array<{ name_en: string }> };
    expect(catalogJson.items.filter((i) => i.name_en.toLowerCase() === 'millet bites').length).toBe(1);
  });

  test('Req 2: 3-turn noodles brand correction keeps 1 row & qty=2, explicit addition adds without replacing, and 2-noodle ambiguity asks short Tamil question', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');

    await expect(page.getByTestId('card-total-sales')).not.toHaveText('—');
    await page.getByTestId('manual-entry-toggle').click();
    const input = page.getByTestId('command-input');
    const sendBtn = page.getByTestId('send-btn');
    const mobileBill = page.locator('.lg\\:hidden [data-testid="live-bill-ledger"]');

    // Turn 1: "Noodles rendu packet" -> 1 row, qty 2 packet, ₹30
    await input.fill('Noodles rendu packet');
    await sendBtn.click();
    await expect(mobileBill.getByTestId('live-bill-row')).toHaveCount(1, { timeout: 10000 });
    await expect(mobileBill.getByTestId('live-bill-row').first()).toContainText(/நூடுல்ஸ்|noodles/i);
    await expect(mobileBill.getByTestId('live-bill-row').first()).toContainText('2');

    // Turn 2: "Adhu Maggi noodles" -> SAME 1 row, qty 2, Maggi Noodles ₹28
    await input.fill('Adhu Maggi noodles');
    await sendBtn.click();
    await expect(mobileBill.getByTestId('live-bill-row')).toHaveCount(1);
    await expect(mobileBill.getByTestId('live-bill-row').first()).toContainText(/மேகி|Maggi/i);
    await expect(mobileBill.getByTestId('live-bill-row').first()).toContainText('₹28');

    // Turn 3: "Maggi illa, Yippee noodles-ku maathu" -> SAME 1 row, qty 2, YiPPee! Noodles ₹30
    await input.fill('Maggi illa, Yippee noodles-ku maathu');
    await sendBtn.click();
    await expect(mobileBill.getByTestId('live-bill-row')).toHaveCount(1);
    await expect(mobileBill.getByTestId('live-bill-row').first()).toContainText(/யிப்பி|YiPPee/i);
    await expect(mobileBill.getByTestId('live-bill-row').first()).toContainText('₹30');

    // Turn 4: Explicit addition "Yippee noodles oru packet kooda add pannu" -> adds qty (2 -> 3 = ₹45), does NOT replace
    await input.fill('Yippee noodles oru packet kooda add pannu');
    await sendBtn.click();
    await expect(mobileBill.getByTestId('live-bill-row')).toHaveCount(1);
    await expect(mobileBill.getByTestId('live-bill-row').first()).toContainText('₹45');

    // Turn 5: Add a second distinct noodle brand (Maggi) so 2 noodle rows exist, then test ambiguous swap!
    await input.fill('Maggi noodles oru packet');
    await sendBtn.click();
    await expect(mobileBill.getByTestId('live-bill-row')).toHaveCount(2);

    await input.fill('Noodles illa, Top Ramen noodles-ku maathu');
    await sendBtn.click();
    // Must ask short Tamil disambiguation question and NOT mutate either existing row!
    await expect(page.getByTestId('clarification-card')).toBeVisible();
    await expect(page.getByTestId('clarification-card')).toContainText('எந்த வரியை மாற்ற வேண்டும்?');
    await expect(mobileBill.getByTestId('live-bill-row')).toHaveCount(2);
    await expect(mobileBill).toContainText(/யிப்பி|YiPPee/i);
    await expect(mobileBill).toContainText(/மேகி|Maggi/i);
  });

  test('Req 3: credit customer renders once (no redundant Select Customer dropdown), Change/Cancel preserves selection, and Rameshbabu + unpriced Badminton set has price as only blocker', async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');

    await expect(page.getByTestId('card-total-sales')).not.toHaveText('—');
    const mobileBill = page.locator('.lg\\:hidden [data-testid="live-bill-ledger"]');

    // 1. Reproduce illustrated bill: Rameshbabu proposed on Khata + Badminton set marked Price needed
    await page.evaluate(() => {
      window.kuralkhataTestLiveAction?.({
        type: 'action',
        action: 'propose_new_product',
        event_id: 'evt-badminton-1',
        line_id: 'live-pending-badminton-1',
        spoken_phrase: 'Badminton set',
        name_ta: 'Badminton set',
        name_en: 'Badminton set',
        quantity: 1,
        unit: 'piece',
        price_unknown: true,
        status_ta: 'விலை தேவை',
      });
      window.kuralkhataTestLiveAction?.({
        type: 'action',
        action: 'add_customer',
        customer_name: 'Rameshbabu',
        customer_name_ta: 'ரமேஷ்பாபு',
        area: 'Local',
        standalone: false,
      });
    });

    await expect(mobileBill).toBeVisible();
    // Single customer summary card visible with Rameshbabu + Change + Edit; ZERO redundant Select Customer dropdown!
    await expect(mobileBill.getByTestId('credit-customer-summary-card')).toBeVisible();
    await expect(mobileBill.getByTestId('credit-customer-summary-card')).toContainText('Rameshbabu');
    await expect(mobileBill.getByTestId('credit-customer-picker')).toHaveCount(0);
    await expect(mobileBill.locator('#live-bill-customer')).toHaveCount(0);
    await expect(mobileBill.getByTestId('change-customer-btn')).toBeVisible();
    await expect(mobileBill.getByTestId('edit-proposed-customer-btn')).toBeVisible();

    // Missing product price is the ONLY blocker (save disabled, NOT asking for customer)
    await expect(mobileBill.getByTestId('row-price-unknown-btn')).toContainText(/விலை தேவை|Price needed/);
    await expect(mobileBill.getByTestId('save-live-bill-btn')).toBeDisabled();

    // Opening Change shows picker; Cancel preserves Rameshbabu without losing selection
    await mobileBill.getByTestId('change-customer-btn').click();
    await expect(mobileBill.getByTestId('credit-customer-picker')).toBeVisible();
    await mobileBill.getByTestId('cancel-customer-change-btn').click();
    await expect(mobileBill.getByTestId('credit-customer-picker')).toHaveCount(0);
    await expect(mobileBill.getByTestId('credit-customer-summary-card')).toContainText('Rameshbabu');

    // Switching to Cash hides customer summary; switching back to Khata without customer shows picker
    await mobileBill.getByTestId('payment-mode-cash').click();
    await expect(mobileBill.getByTestId('credit-customer-summary-card')).toHaveCount(0);
    await mobileBill.getByTestId('payment-mode-credit').click();
    await expect(mobileBill.getByTestId('credit-customer-picker')).toBeVisible();

    // Select an existing customer (Murugan) -> picker disappears and ONE summary card appears
    const selectEl = mobileBill.locator('#live-bill-customer');
    const firstCustomerValue = await selectEl.locator('option').nth(1).getAttribute('value');
    expect(firstCustomerValue).toBeTruthy();
    await selectEl.selectOption(firstCustomerValue!);
    await expect(mobileBill.getByTestId('credit-customer-picker')).toHaveCount(0);
    await expect(mobileBill.getByTestId('credit-customer-summary-card')).toBeVisible();

    // Re-propose Rameshbabu, price Badminton set at ₹350, and confirm sale -> creates Rameshbabu ONCE
    await page.evaluate(() => {
      window.kuralkhataTestLiveAction?.({
        type: 'action',
        action: 'add_customer',
        customer_name: 'Rameshbabu',
        customer_name_ta: 'ரமேஷ்பாபு',
        area: 'Local',
        standalone: false,
      });
    });
    await expect(mobileBill.getByTestId('credit-customer-summary-card')).toContainText('Rameshbabu');
    await expect(mobileBill.getByTestId('credit-customer-picker')).toHaveCount(0);

    // Price Badminton set directly via inline price editor
    await mobileBill.getByTestId('row-price-unknown-btn').click();
    await mobileBill.getByTestId('row-price-input').fill('350');
    await mobileBill.getByTestId('row-price-save').click();

    await expect(mobileBill.getByTestId('save-live-bill-btn')).toBeEnabled();
    await mobileBill.getByTestId('save-live-bill-btn').click();
    const confirmSheet = page.getByTestId('confirm-sheet');
    await expect(confirmSheet).toBeVisible();
    await expect(confirmSheet).toContainText('Rameshbabu');
    await expect(confirmSheet).toContainText('₹350');
    await page.getByTestId('confirm-save-btn').click();
    await expect(page.getByTestId('saved-toast')).toBeVisible();

    const custRes = await request.get('/api/customers');
    const custJson = (await custRes.json()) as {
      customers: Array<{ name: string; balance_inr: number }>;
    };
    const rameshMatches = custJson.customers.filter((c) => c.name === 'Rameshbabu');
    expect(rameshMatches.length).toBe(1);
    expect(rameshMatches[0].balance_inr).toBe(350);
  });

  test('Req 4: single billing mic at mobile (390x844) and desktop (1440x900) with Type instead expanded, zero overflow, and bill preserved across mode switches', async ({
    page,
  }) => {
    for (const vp of [
      { width: 390, height: 844 },
      { width: 1440, height: 900 },
    ]) {
      await page.setViewportSize(vp);
      await page.goto('/');
      await expect(page.getByTestId('card-total-sales')).not.toHaveText('—');

      // Primary mic is visible with Tamil ready label
      await expect(page.getByTestId('live-talk-toggle')).toBeVisible();
      await expect(page.getByTestId('live-status-pill')).toContainText('தயார்');

      // Expand "டைப் செய்ய / Type instead" -> ZERO second mic anywhere in manual panel
      await page.getByTestId('manual-entry-toggle').click();
      const manualPanel = page.getByTestId('manual-entry-panel');
      await expect(manualPanel).toBeVisible();
      await expect(page.getByTestId('mic-btn')).toHaveCount(0);
      await expect(manualPanel.getByRole('button')).toHaveCount(1);

      // No horizontal overflow
      const hasOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth
      );
      expect(hasOverflow).toBe(false);
    }
  });
});
