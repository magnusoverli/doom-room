import { randomUUID } from 'node:crypto';
import { expect, type BrowserContext } from '@playwright/test';
import { test, fixtureSong } from './app-fixture';
import { openAlbum, songRow } from './preparation-helpers';
import { PreparationFileStore } from '../../src/preparations';

async function join(context: BrowserContext, origin: string) {
  const headers = { Origin: origin };
  expect((await context.request.post(origin + '/api/participant/join', { data: { pin: '1234', nickname: 'Responsive listener' }, headers })).ok()).toBe(true);
  return (await context.request.post(origin + '/api/participant/preparations/init', { data: {}, headers })).json();
}

test('three participant tabs use one live connection each and leave capacity for ordinary requests', async ({ browser, isolatedApp }) => {
  const context = await browser.newContext();
  try {
    await join(context, isolatedApp.origin);
    await context.addInitScript(() => {
      const state = window as unknown as { liveSources: { closed: boolean }[] }; state.liveSources = [];
      const Original = EventSource;
      window.EventSource = class extends Original {
        private tracked = { closed: false };
        constructor(url: string | URL, options?: EventSourceInit) { super(url, options); state.liveSources.push(this.tracked); }
        close() { this.tracked.closed = true; super.close(); }
      };
    });
    for (let n = 0; n < 3; n++) {
      const page = await context.newPage(); await page.goto(isolatedApp.origin + '/participant');
      await expect(page.locator('.list-save-status')).toHaveText('Private · Saved ✓');
      await expect.poll(() => page.evaluate(() => (window as unknown as { liveSources: { closed: boolean }[] }).liveSources.filter(source => !source.closed).length)).toBe(1);
    }
    expect(await context.pages()[2]!.evaluate(async () => (await fetch('/api/health', { signal: AbortSignal.timeout(1500) })).ok)).toBe(true);
  } finally { await context.close(); }
});

test('large lists keep search/result/row nodes, and history opens from a collapsed section in bounded pages', async ({ browser, isolatedApp }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  try {
    const owner = await join(context, isolatedApp.origin);
    const store = new PreparationFileStore(isolatedApp.dataDirectory); const state = (await store.load(owner.ownerId))!;
    state.entries = Array.from({ length: 1000 }, (_, i) => ({ id: randomUUID(), state: i < 200 ? 'upcoming' : 'removed',
      selection: { source: 'demo', trackId: 'demo:aurora', metadata: { title: `Saved ${i}`, artist: 'Fixture', album: '', version: '', provider: 'Demo', duration: 60 } },
      addedAt: Date.now(), ...(i < 200 ? {} : { removedAt: Date.now() }), playbackIds: [] }));
    state.order = state.entries.slice(0, 200).map(entry => entry.id); await store.save(state);
    const page = await context.newPage(); await page.goto(isolatedApp.origin + '/participant');
    await expect(page.locator('.saved-track')).toHaveCount(200);
    await page.evaluate(() => {
      const state = window as unknown as { retained: Element[]; detachedRow: boolean }; state.detachedRow = false;
      state.retained = [document.querySelector('.search-form')!, document.querySelector('.saved-track:nth-child(2)')!];
      new MutationObserver(records => { if (records.some(record => [...record.removedNodes].includes(state.retained[1]!))) state.detachedRow = true; })
        .observe(document.body, { childList: true, subtree: true });
    });
    await page.getByRole('button', { name: 'Remove Saved 0', exact: true }).click();
    await expect(page.locator('.saved-tracks[aria-label="Your prepared tracks"] > li')).toHaveCount(199);
    expect(await page.evaluate(() => (window as unknown as { retained: Element[] }).retained.every(node => node.isConnected))).toBe(true);
    expect(await page.evaluate(() => (window as unknown as { detachedRow: boolean }).detachedRow)).toBe(false);
    // Only a category with songs is listed, collapsed until opened.
    await expect(page.locator('#list-history summary')).toHaveText(['Removed · 800']);
    await expect(page.locator('#list-history .saved-track').first()).toBeHidden();
    await page.locator('#list-history summary', { hasText: 'Removed' }).click();
    await expect(page.locator('#list-history .saved-track')).toHaveCount(50);
    await page.getByRole('button', { name: 'Show more removed songs', exact: true }).click();
    await expect(page.locator('#list-history .saved-track')).toHaveCount(100);
  } finally { await context.close(); }
});

test('the player clock moves between server samples, freezes on pause and stays frozen when offline', async ({ browser, isolatedApp }) => {
  const context = await browser.newContext();
  try {
    await isolatedApp.connect(); await join(context, isolatedApp.origin); const page = await context.newPage(); await page.goto(isolatedApp.origin + '/participant');
    await openAlbum(page);
    await songRow(page, fixtureSong).getByRole('button', { name: 'Play', exact: true }).click();
    await expect(page.locator('.player-pending')).toHaveCount(0);
    await expect(page.locator('.playback-card .playback-status')).toHaveText('● Playing');
    // Keep the song playing in Music Assistant, but suppress progress events entirely.
    isolatedApp.adapter.onProgress = () => {};
    const values = await page.evaluate(async () => {
      const values: number[] = [];
      for (let n = 0; n < 8; n++) { values.push(Number(document.querySelector('.playback-card progress')!.getAttribute('value'))); await new Promise(resolve => setTimeout(resolve, 300)); }
      return values;
    });
    expect(new Set(values).size).toBeGreaterThan(5); expect(values.at(-1)!).toBeGreaterThan(values[0]! + .0004);
    const times = page.locator('.playback-card .track-times span').first(); await expect(times).not.toHaveText('0:00');
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Resume', exact: true })).toBeVisible();
    await expect.poll(async () => (await (await page.request.get('/api/participant/state')).json()).ownPlayback.status).toBe('paused');
    // Pause first freezes the local estimate; its response may then correct that position.
    const paused = await (await page.request.get('/api/participant/state')).json();
    await expect.poll(async () => Number(await page.locator('.playback-card progress').getAttribute('value'))).toBeCloseTo(paused.progress.fraction, 8);
    const frozen = await page.locator('.playback-card progress').getAttribute('value');
    await page.waitForTimeout(1100); expect(await page.locator('.playback-card progress').getAttribute('value')).toBe(frozen);
    await page.getByRole('button', { name: 'Resume', exact: true }).click();
    await expect.poll(async () => (await (await page.request.get('/api/participant/state')).json()).ownPlayback.status).toBe('playing');
    await context.setOffline(true); await expect(page.locator('.notice.connection')).toBeVisible();
    const offline = await page.locator('.playback-card progress').getAttribute('value');
    await page.waitForTimeout(500); expect(await page.locator('.playback-card progress').getAttribute('value')).toBe(offline);
  } finally { await context.close(); }
});

test('a replacement search cancels stale work without blocking the search form', async ({ browser, isolatedApp }) => {
  const context = await browser.newContext(); let release = () => {};
  try {
    await isolatedApp.connect(); await join(context, isolatedApp.origin); const page = await context.newPage(); await page.goto(isolatedApp.origin + '/participant');
    const held = new Promise<void>(resolve => { release = resolve; });
    // The stale search finds nothing, so applying it late would replace the newer artist with "No artists found".
    await page.route('**/api/participant/browse', async route => { if (route.request().postDataJSON().value === 'empty') await held; await route.continue().catch(() => {}); });
    await page.getByRole('searchbox').fill('empty'); await page.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(page.locator('#catalogue-search-submit')).toBeEnabled();
    await page.getByRole('searchbox').fill('Fixture artist'); await page.locator('#catalogue-search-submit').click();
    await expect(page.getByRole('button', { name: 'View albums by Fixture artist', exact: true })).toBeVisible(); release();
    await page.waitForTimeout(300); await expect(page.locator('.catalogue-results')).not.toContainText('No artists found');
    await expect(page.getByRole('button', { name: 'View albums by Fixture artist', exact: true })).toBeVisible();
  } finally { release(); await context.close(); }
});

test('optional file diagnostics do not disable automatic speaker selection, which reuses the validated inventory', async ({ page, isolatedApp }) => {
  // Measure the selection's request budget, not independent background inventory refreshes.
  // Live output monitoring has separate coverage in output-monitor and active-speaker tests.
  isolatedApp.manager.stopMonitoring();
  await isolatedApp.manager.save(isolatedApp.musicAssistantOrigin, 'fixture-token', 0);
  await isolatedApp.manager.selectDestination('sonos:room', 1);
  let release = () => {}; let entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }); const started = new Promise<void>(resolve => { entered = resolve; });
  await page.route('**/api/host/addressing/test', async route => { entered(); await held; await route.continue().catch(() => {}); });
  try {
    await page.goto('/host/settings'); await started;
    await expect(page.getByLabel('Speaker or group', { exact: true })).toBeEnabled();
    const before = isolatedApp.calls.filter(call => call.command === 'players/all').length;
    await page.getByLabel('Speaker or group', { exact: true }).selectOption('sonos:bedroom');
    await expect(page.getByText('Active speaker: Bedroom', { exact: true })).toBeVisible();
    expect(isolatedApp.calls.filter(call => call.command === 'players/all').length - before).toBe(1);
  } finally { release(); }
});
