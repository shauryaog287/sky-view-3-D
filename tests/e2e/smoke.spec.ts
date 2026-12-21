import { test, expect, type Page } from '@playwright/test';

async function boot(page: Page, path = '/') {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(path);
  await expect(page.getByTestId('globe').locator('canvas').first()).toBeVisible();
  return errors;
}

test.describe('SkyView 3D smoke', () => {
  test('globe renders with a base layer and visible attribution', async ({ page }) => {
    const errors = await boot(page);
    await expect(page.getByTestId('layer-badge')).toBeVisible();
    // Data/imagery attribution must stay on screen.
    await expect(page.locator('.cesium-widget-credits')).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('live aircraft appear (mock feed)', async ({ page }) => {
    const errors = await boot(page);
    await expect(page.getByTestId('flight-count')).toContainText(/[1-9]\d* flights/);
    expect(errors).toEqual([]);
  });
});

test.describe('flight details and cameras', () => {
  test('search a flight number, open details, follow and stop', async ({ page }) => {
    // The scripted flight is gone for the last 4 s of its loop, and a search in them finds nothing.
    const errors = await boot(page, `/?simShift=${simShiftFor(200)}`);
    await expect(page.getByTestId('flight-count')).toContainText(/[1-9]\d* flights/);
    // SKV101 is a scripted demo arrival into Delhi in mock mode.
    await page.fill('#flight-search', 'SKV101');
    await page.press('#flight-search', 'Enter');
    const panel = page.getByTestId('info-panel');
    await expect(panel).toBeVisible();
    await expect(page.getByTestId('info-callsign')).toHaveText('SKV101');
    await expect(page.getByTestId('route')).toContainText('DEL');
    await expect(page.getByTestId('data-age')).toContainText(/Live|Estimated/);
    await page.getByTestId('cam-chase').click();
    await expect(page.getByTestId('cam-chase')).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId('cam-stop').click();
    await expect(page.getByTestId('cam-chase')).toHaveAttribute('aria-pressed', 'false');
    expect(errors).toEqual([]);
  });
});

/** Mock-only time shift that puts scripted flight SKV101 (DEL 28 arrival, 460 s loop, offset 330 s) at `localS`. */
function simShiftFor(localS: number) {
  const local = (Date.now() / 1000 + 330) % 460;
  return Math.round((((localS - local) % 460) + 460) % 460);
}

test('approach detection offers tower and runway cameras', async ({ page }) => {
  // Mid-approach, ~8 NM out, so the test does not depend on where the demo loop happens to be.
  const errors = await boot(page, `/?simShift=${simShiftFor(200)}`);
  await expect(page.getByTestId('flight-count')).toContainText(/[1-9]\d* flights/);
  await page.fill('#flight-search', 'SKV101');
  await page.press('#flight-search', 'Enter');
  await expect(page.getByTestId('info-panel')).toBeVisible();
  // Scripted arrival: phase detection should report approach (or landing/ground late in its loop).
  await expect(page.getByTestId('info-panel')).toContainText('On approach', { timeout: 15_000 });
  // Lined up with Delhi runway 28 (the scripted approach), so the runway is known for certain.
  await expect(page.getByTestId('runway-chip')).toContainText('DEL RWY 28');
  await page.getByTestId('cam-tower').click();
  await expect(page.getByTestId('cam-tower')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('cam-runway').click();
  await expect(page.getByTestId('cam-runway')).toHaveAttribute('aria-pressed', 'true');
  expect(errors).toEqual([]);
});

test('settings: quality presets and toggles', async ({ page }) => {
  const errors = await boot(page);
  await page.getByTestId('open-settings').click();
  const sheet = page.getByTestId('settings');
  await expect(sheet).toBeVisible();
  await page.getByTestId('quality-low').click();
  await expect(page.getByTestId('quality-low')).toHaveAttribute('aria-checked', 'true');
  // Photoreal 3D defaults to airports only (the rest of the city stays a flat 2D map).
  await expect(page.getByTestId('scope-airports')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('scope-everywhere').click();
  await expect(page.getByTestId('scope-everywhere')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('scope-airports').click();
  await page.getByTestId('quality-high').click(); // open launch mode: everything unlocked
  await expect(page.getByTestId('quality-high')).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  expect(errors).toEqual([]);
});

test('replay the last hour of a flight', async ({ page }) => {
  const errors = await boot(page);
  await expect(page.getByTestId('flight-count')).toContainText(/[1-9]\d* flights/);
  await page.fill('#flight-search', 'SKV202');
  await page.press('#flight-search', 'Enter');
  await expect(page.getByTestId('info-panel')).toBeVisible();
  await page.getByTestId('btn-replay').click();
  await expect(page.getByTestId('replay-bar')).toBeVisible();
  await expect(page.getByTestId('replay-play')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('replay-play').click(); // pause
  await page.getByTestId('replay-exit').click();
  await expect(page.getByTestId('replay-bar')).toBeHidden();
  expect(errors).toEqual([]);
});

test('set a flight alert', async ({ page }) => {
  const errors = await boot(page);
  await expect(page.getByTestId('flight-count')).toContainText(/[1-9]\d* flights/);
  await page.fill('#flight-search', 'SKV101');
  await page.press('#flight-search', 'Enter');
  await expect(page.getByTestId('info-panel')).toBeVisible();
  await page.getByTestId('btn-alerts').click();
  const sheet = page.getByTestId('alert-sheet');
  await expect(sheet).toBeVisible();
  await sheet.getByText('lands').click();
  // The confirmation shows for four seconds, and without a GPU the page can stand still for longer than that. So note
  // every message as it appears (and whether the sheet still covered the page), instead of looking for it afterwards.
  await page.evaluate(() => {
    const seen: { text: string; sheetOpen: boolean }[] = [];
    (window as unknown as { __toasts: typeof seen }).__toasts = seen;
    new MutationObserver(() => {
      for (const t of document.querySelectorAll('.toast')) {
        const text = t.textContent ?? '';
        if (!seen.some((x) => x.text === text)) seen.push({ text, sheetOpen: !!document.querySelector('[data-testid="alert-sheet"]') });
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  await page.getByTestId('alert-create').click();
  await expect(sheet).toBeHidden();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __toasts: { text: string; sheetOpen: boolean }[] }).__toasts))
    .toContainEqual({ text: expect.stringContaining('Alert set'), sheetOpen: false });
  expect(errors).toEqual([]);
});

test('freemium mode: locked feature → upsell → sign in → test checkout → unlocked', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('sv_mock_launch_mode', JSON.stringify('freemium'));
    localStorage.removeItem('sv_mock_sub');
    localStorage.removeItem('sv_mock_user');
  });
  const errors = await boot(page);
  await expect(page.getByTestId('flight-count')).toContainText(/[1-9]\d* flights/);
  await page.fill('#flight-search', 'SKV202');
  await page.press('#flight-search', 'Enter');
  await expect(page.getByTestId('info-panel')).toBeVisible();
  // Free features still work; Pro ones show a lock and open the upsell sheet instead of a broken screen.
  await expect(page.getByTestId('btn-replay')).toContainText('PRO');
  await page.getByTestId('btn-replay').click();
  await expect(page.getByTestId('upsell')).toBeVisible();
  await page.getByTestId('upsell-signin').click();
  await expect(page.getByTestId('account')).toBeVisible();
  await page.getByTestId('email').fill('pilot@example.com');
  await page.getByTestId('send-code').click();
  await page.getByTestId('otp').fill('123456');
  await page.getByTestId('verify-code').click();
  await expect(page.getByTestId('account-signed-in')).toBeVisible();
  await expect(page.getByTestId('plan')).toHaveText('Free');
  await page.getByTestId('buy-pro_monthly').click();
  await page.getByTestId('mock-pay').click();
  await expect(page.getByTestId('plan')).toHaveText('Pro Monthly');
  await expect(page.getByTestId('renew-date')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('btn-replay')).not.toContainText('PRO');
  await page.getByTestId('btn-replay').click();
  await expect(page.getByTestId('replay-bar')).toBeVisible();
  expect(errors).toEqual([]);
});

test('PWA: installable manifest, service worker and offline app shell', async ({ page, context }) => {
  const errors = await boot(page);
  const manifest = await page.evaluate(async () => {
    const link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    return link ? ((await (await fetch(link.href)).json()) as { name: string; display: string; start_url: string; icons: { sizes: string; purpose?: string }[] }) : null;
  });
  expect(manifest).not.toBeNull();
  expect(manifest!.display).toBe('standalone');
  expect(manifest!.icons.map((i) => i.sizes)).toEqual(expect.arrayContaining(['192x192', '512x512']));
  expect(manifest!.icons.some((i) => i.purpose === 'maskable')).toBe(true);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.reload();
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller), { timeout: 30_000 }).toBe(true);
  // Offline: the shell still loads from the service worker (mock data even keeps flying in mock mode).
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByTestId('globe').locator('canvas').first()).toBeVisible();
  await context.setOffline(false);
  expect(errors).toEqual([]);
});

test('legal pages are reachable in-app and as plain web pages', async ({ page }) => {
  await boot(page);
  await page.getByTestId('open-settings').click();
  await page.getByRole('button', { name: 'Privacy policy' }).click();
  await expect(page.getByTestId('legal-privacy')).toContainText('What we collect');
  await page.keyboard.press('Escape');
  for (const p of ['privacy', 'terms', 'sources']) {
    const res = await page.request.get(`/legal/${p}.html`);
    expect(res.ok()).toBe(true);
  }
  // Data attributions are always visible in the map credit bar.
  await expect(page.locator('.cesium-widget-credits')).toContainText('Data:');
});
