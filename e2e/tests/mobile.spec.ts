import { expect, test } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';

test.describe('KuralKhata Mobile Experience (390x844)', () => {
  test.beforeEach(async ({ request }) => {
    // Ensure deterministic seeded state before running browser flow
    const resetRes = await request.post('/api/demo/reset');
    expect(resetRes.ok()).toBeTruthy();
  });

  test('displays seeded data, confirms credit, updates balance, and has no overflow', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');

    // Wait for dashboard cards to populate with non-zero seeded totals
    const totalSalesCard = page.getByTestId('card-total-sales');
    await expect(totalSalesCard).not.toHaveText('₹0');
    await expect(page.getByTestId('card-cash')).not.toHaveText('₹0');
    await expect(page.getByTestId('card-upi')).not.toHaveText('₹0');
    await expect(page.getByTestId('card-credit-given')).not.toHaveText('₹0');
    await expect(page.getByTestId('card-repayments')).not.toHaveText('₹0');
    await expect(page.getByTestId('card-pending-credit')).not.toHaveText('₹0');

    // Voice AI fallback status chip visible
    await expect(page.getByTestId('voice-key-chip')).toContainText('built-in parser');

    // No horizontal overflow at 390x844
    const overflow390 = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    expect(overflow390).toBe(false);

    // Mic button is fully visible inside viewport
    const micBtn = page.getByTestId('mic-btn');
    await expect(micBtn).toBeVisible();
    const micBox = await micBtn.boundingBox();
    expect(micBox).not.toBeNull();
    expect(micBox!.y + micBox!.height).toBeLessThanOrEqual(844);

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

    // Switch back to Home and run typed credit command for Murugan Kumaran Road
    await page.getByTestId('tab-home').click();
    await page.getByTestId('command-input').fill('Murugan Kumaran 450 credit podu');
    await page.getByTestId('send-btn').click();

    // Confirm bottom sheet appears with Rs 450 and confirm button is fully visible
    const confirmBtn = page.getByTestId('confirm-save-btn');
    await expect(confirmBtn).toBeVisible();
    const confirmBox = await confirmBtn.boundingBox();
    expect(confirmBox).not.toBeNull();
    expect(confirmBox!.y + confirmBox!.height).toBeLessThanOrEqual(844);

    await page.screenshot({ path: path.join(screenshotDir, 'confirm-sheet-390x844.png') });

    // Confirm and verify saved banner + updated Murugan Kumaran Road balance (1250 + 450 = 1,700)
    await confirmBtn.click();
    await expect(page.getByTestId('status-banner')).toContainText('1,700');

    await page.getByTestId('tab-khata').click();
    await expect(page.getByTestId('customer-list')).toContainText('₹1,700');

    // Also verify no horizontal overflow at 360x740
    await page.setViewportSize({ width: 360, height: 740 });
    const overflow360 = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    expect(overflow360).toBe(false);
  });
});
