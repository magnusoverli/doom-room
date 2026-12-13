import { randomUUID } from 'node:crypto';
import { expect, type Browser, type Page } from '@playwright/test';
import { test, catalogueTrack } from './app-fixture';
import { closeSearch, openSearch } from './preparation-helpers';
/** The parts of the test app these helpers use: connect the fixture Music Assistant and add songs to its album. */
type Catalogue = { connect(): Promise<void>; addTracks(songs: { title: string; artist?: string; album?: string; duration?: number }[]): unknown };

async function workspace(browser: Browser, host: Page, origin: string, app: Catalogue, count = 24) {
  await app.connect();
  const post = (path: string, data: unknown) => host.request.post(path, { data, headers: { Origin: origin } });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  const joined = await context.request.post(origin + '/api/participant/join', { data: { pin: '1234', nickname: 'Workspace listener' }, headers: { Origin: origin } });
  expect(joined.ok()).toBe(true);
  const request = async (path: string, data: unknown) => context.request.post(origin + '/api/participant/preparations' + path, { data, headers: { Origin: origin } });
  let library = await (await request('/init', {})).json();
  for (let index = 0; index < count; index++) {
    const song = { title: `Workspace selection ${String(index + 1).padStart(2, '0')}${index === 0 ? ' — a long title that still needs to be readable and kept' : ''}`, artist: 'An artist with a deliberately long name', album: 'A very long album name for a narrow sidebar', duration: 60 };
    app.addTracks([song]); const track = await catalogueTrack(context.request, origin, song.title);
    const response = await request('/add', { trackId: track.id, operation: { id: randomUUID(), issuedAt: Date.now(), revision: library.revision } });
    expect(response.ok()).toBe(true); library = (await response.json()).view;
  }
  const page = await context.newPage(); await page.goto(origin + '/participant');
  await expect(page.locator('.list-save-status')).toHaveText('Private · Saved ✓');
  return { page, context, post, request, async close() { await context.close(); } };
}

test('participant typography, surfaces and desktop alignment match the host pages, with uploads beside search', async ({ browser, page: host, isolatedApp }) => {
  const r = await workspace(browser, host, isolatedApp.origin, isolatedApp, 3); const page = r.page;
  const typography = (node: Element) => {
    const style = getComputedStyle(node);
    return { family: style.fontFamily, weight: style.fontWeight, size: style.fontSize, spacing: style.letterSpacing };
  };
  const surface = (node: Element) => {
    const style = getComputedStyle(node);
    return { background: style.backgroundColor, image: style.backgroundImage, border: style.borderColor, radius: style.borderRadius, padding: style.padding };
  };
  try {
    await host.setViewportSize({ width: 1440, height: 1000 }); await host.goto('/host/settings');
    await expect(host.getByRole('button', { name: 'Find Music Assistant', exact: true })).toBeEnabled();
    const sectionStyle = await host.locator('.settings-connection h3').evaluate(typography);
    await expect(page.getByRole('heading', { name: 'Your turn.', exact: true })).toBeVisible();
    expect((await page.locator('.participant-hero h1').evaluate(typography)).size).toBe('28px');
    expect((await page.locator('#music-find-title').evaluate(typography)).family).toEqual(sectionStyle.family);
    expect(await page.locator('.preparation-list h2').evaluate(typography)).toEqual({ ...sectionStyle, size: '18px' });
    await host.goto('/host'); await expect(host.locator('.qr-card')).toBeVisible();
    expect(await page.locator('#music-collection').evaluate(surface)).toEqual({ ...await host.locator('.qr-card').evaluate(surface), padding: '0px' });
    await page.locator('#list-upload').click();
    await expect(page.locator('.catalogue-panel').getByRole('button', { name: 'Choose audio file', exact: true })).toBeEnabled();
    await expect(page.locator('.music-upload')).toHaveCount(1);
    await page.getByRole('searchbox', { name: 'Search catalogue' }).fill('Workspace');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(page.locator('.catalogue-results .count-tag')).toHaveText('3 tracks');
    await expect(page.locator('.catalogue-panel > .catalogue-results')).toHaveCount(1);
    await expect(page.locator('.music-workspace > .catalogue-results, .catalogue-panel .panel')).toHaveCount(0);
    await expect(page.locator('.preparation-list').getByRole('button', { name: /^(Play|Pause|Resume|Finish turn)/ })).toHaveCount(0);
    await expect(page.locator('.playback-card').getByRole('button', { name: 'Play first selection', exact: true })).toBeEnabled();
    expect((await page.getByRole('button', { name: 'Choose audio file', exact: true }).boundingBox())!.y).toBeLessThan((await page.locator('.catalogue-results').boundingBox())!.y);
    await page.screenshot({ path: 'test-results/participant-coherent-desktop.png', fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole('button', { name: 'Choose audio file', exact: true })).toBeVisible();
    await page.screenshot({ path: 'test-results/participant-coherent-mobile.png', fullPage: true });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.locator('.catalogue-results .track-row').first().getByRole('button', { name: 'Play', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Finish turn', exact: true })).toBeEnabled();
    expect((await page.locator('.playback-card').boundingBox())!.width).toBe((await page.locator('.music-workspace').boundingBox())!.width);
    expect((await page.locator('.playback-card').boundingBox())!.width).toBeGreaterThan((await page.locator('.catalogue-panel').boundingBox())!.width);
    await page.screenshot({ path: 'test-results/participant-coherent-playing-desktop.png', fullPage: true });
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 1000 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      if (width < 1100) {
        await expect(page.getByRole('button', { name: /^(Open|Close) list$/ })).toHaveCount(0);
        expect(await page.locator('.preparation-list').evaluate(node => getComputedStyle(node).position)).toBe('sticky');
      }
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); window.scrollTo({ top: 0, behavior: 'instant' }); });
    await page.screenshot({ path: 'test-results/participant-coherent-playing-mobile.png', fullPage: true });
  } finally { await r.close(); }
});

test('search exposes pending/results feedback and restores keyboard focus without starting playback', async ({ browser, page: host, isolatedApp }) => {
  const r = await workspace(browser, host, isolatedApp.origin, isolatedApp, 1); const page = r.page;
  let release!: () => void; const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/participant/search**', async route => { await pending; await route.continue(); });
  try {
    await page.getByRole('searchbox', { name: 'Search catalogue' }).fill('Summer');
    const search = page.locator('#catalogue-search-submit'); await search.focus(); await search.press('Enter');
    await expect(search).toHaveText('Searching…'); await expect(search).toBeEnabled();
    await expect(page.locator('.catalogue-results')).toHaveAttribute('aria-busy', 'true');
    release();
    await expect(search).toHaveText('Search'); await expect(search).toBeFocused();
    await expect(page.locator('.catalogue-results')).toHaveAttribute('aria-busy', 'false');
    await expect(page.locator('.catalogue-results .count-tag')).toHaveText('1 track');
    await expect(page.getByRole('status').filter({ hasText: /^1 track found\.$/ })).toHaveCount(1);
    await expect(page.getByRole('searchbox', { name: 'Search catalogue' })).toHaveValue('Summer');
    expect((await (await page.request.get('/api/participant/state')).json()).ownPlayback).toBeFalsy();
  } finally { release(); await r.close(); }
});

test('saved-list changes update the player selection without adding playback controls to the list', async ({ browser, page: host, isolatedApp }) => {
  const r = await workspace(browser, host, isolatedApp.origin, isolatedApp, 3); const page = r.page;
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    // Phones type in full-screen search; the player behind it still follows the list.
    await openSearch(page);
    const input = page.getByRole('searchbox', { name: 'Search catalogue' }); await input.fill('Keep this query');
    await input.evaluate(node => (node as HTMLInputElement).setSelectionRange(2, 6));
    const saved = await (await page.request.get('/api/participant/preparations/state')).json();
    const next = saved.upcoming[1];
    expect((await r.request('/move', { entryId: next.id, beforeId: saved.upcoming[0].id, operation: { id: randomUUID(), issuedAt: Date.now(), revision: saved.revision } })).ok()).toBe(true);
    await expect(page.locator('.private-now-playing h2')).toHaveText(next.title);
    await expect(input).toBeFocused(); await expect(input).toHaveValue('Keep this query');
    expect(await input.evaluate(node => [(node as HTMLInputElement).selectionStart, (node as HTMLInputElement).selectionEnd])).toEqual([2, 6]);
    await expect(page.locator('.preparation-list').getByRole('button', { name: /^(Play|Pause|Resume|Finish turn)/, includeHidden: true })).toHaveCount(0);
    expect((await (await page.request.get('/api/participant/state')).json()).ownPlayback).toBeNull();
    await closeSearch(page); await expect(page.locator('#catalogue-search')).toHaveValue('');
    await page.locator('.playback-card').getByRole('button', { name: 'Play pick', exact: true }).click();
    await expect(page.locator('.playback-card').getByRole('button', { name: 'Pause', exact: true })).toBeEnabled();
    await expect(page.locator('.list-count')).toHaveText('2 tracks');
    const playing = await (await page.request.get('/api/participant/state')).json();
    expect(playing.ownPlayback.track.title).toBe(next.title);
    await expect(page.locator('.private-now-playing h2')).toHaveText(next.title);
    for (const [width, height] of [[1440, 1000], [390, 844], [320, 700], [844, 390]]) {
      await page.setViewportSize({ width: width!, height: height! });
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: `test-results/player-with-saved-pick-${width}.png`, fullPage: false });
    }
  } finally { await r.close(); }
});

test('search and one private list share desktop/phone layouts, including long metadata and short viewports', async ({ browser, page: host, isolatedApp }) => {
  const r = await workspace(browser, host, isolatedApp.origin, isolatedApp);
  const page = r.page;
  try {
    await page.getByRole('searchbox', { name: 'Search catalogue' }).fill('Workspace'); await page.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(page.locator('.catalogue-results .track-row')).toHaveCount(24);
    for (const [width, height] of [[1440, 1000], [1000, 800], [999, 800], [390, 844], [320, 700], [390, 440]]) {
      await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
      await page.setViewportSize({ width: width!, height: height! });
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
      await expect(page.locator('.preparation-list')).toHaveCount(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(false);
      const layout = await page.evaluate(() => {
        const search = document.querySelector('.catalogue-panel')!.getBoundingClientRect(); const list = document.querySelector('.preparation-list')!.getBoundingClientRect();
        return { sideBySide: list.left >= search.right, previewRows: [...document.querySelectorAll('.saved-tracks[aria-label="Your prepared tracks"] > li')].filter(node => node.getClientRects().length > 0).length };
      });
      expect(layout.sideBySide).toBe(width! >= 1100);
      expect(layout.previewRows).toBe(24);
      await page.screenshot({ path: `test-results/participant-workspace-${width}x${height}-initial.png` });
      if (width! < 1100) {
        await expect(page.getByRole('button', { name: /^(Open|Close) list$/ })).toHaveCount(0);
        // The page scrolls the playlist: it has no scroller of its own.
        expect(await page.locator('.list-body').evaluate(node => getComputedStyle(node).overflowY)).toBe('visible');
        await expect(page.getByRole('searchbox', { name: 'Search catalogue' })).toBeVisible();
      }
      // Keyboard focus must not be obscured by either sticky surface.
      const add = page.locator('.catalogue-results .track-row').nth(12).getByRole('button', { name: 'Add to list', exact: true });
      await add.focus();
      await expect.poll(() => add.evaluate(node => {
        const rect = node.getBoundingClientRect(); const list = document.querySelector('.preparation-list')!.getBoundingClientRect();
        const header = document.querySelector('header')!.getBoundingClientRect();
        return rect.top >= Math.max(0, innerWidth < 1100 ? list.bottom : header.bottom) && rect.bottom <= innerHeight;
      }), { message: `Focused result is unobscured at ${width}×${height}` }).toBe(true);
      if (height! >= 600) await expect(page.locator('.preparation-list')).toBeInViewport();
      await page.screenshot({ path: `test-results/participant-workspace-${width}x${height}.png` });
    }
    expect((await (await page.request.get('/api/participant/state')).json()).ownPlayback).toBeFalsy();
  } finally { await r.close(); }
});

test('owner and room updates preserve search/caret, page scroll, and the shared header', async ({ browser, page: host, isolatedApp }) => {
  const r = await workspace(browser, host, isolatedApp.origin, isolatedApp); const page = r.page;
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    // With search closed, a list change keeps the page's scroll position.
    await page.evaluate(() => window.scrollTo({ top: 260, behavior: 'instant' }));
    await page.locator('header').evaluate(node => { (node as HTMLElement).dataset.sameNode = 'yes'; });
    const before = await page.evaluate(() => ({ y: scrollY, list: document.querySelector('.list-body')!.scrollTop }));
    expect(before.y).toBe(260);
    const saved = await (await page.request.get('/api/participant/preparations/state')).json();
    const track = await catalogueTrack(r.context.request, isolatedApp.origin);
    expect((await r.request('/add', { trackId: track.id, operation: { id: randomUUID(), issuedAt: Date.now(), revision: saved.revision } })).ok()).toBe(true);
    await expect(page.locator('.list-count')).toHaveText('25 tracks');
    expect(await page.evaluate(() => ({ y: scrollY, list: document.querySelector('.list-body')!.scrollTop }))).toEqual(before);
    // In search, a room change keeps the typed query, its selection and focus.
    await openSearch(page);
    const input = page.getByRole('searchbox', { name: 'Search catalogue' }); await input.fill('Still searching');
    await input.evaluate(node => (node as HTMLInputElement).setSelectionRange(2, 7));
    let room = await (await host.request.get('/api/host/state')).json();
    room = await (await r.post('/api/host/reorder', { ids: room.active.map((person: { id: string }) => person.id), revision: room.revision })).json();
    await expect(input).toBeFocused(); await expect(input).toHaveValue('Still searching');
    expect(await input.evaluate(node => [(node as HTMLInputElement).selectionStart, (node as HTMLInputElement).selectionEnd])).toEqual([2, 7]);
    await expect(page.getByRole('button', { name: /^(Open|Close) list$/ })).toHaveCount(0);
    await expect(page.locator('header')).toHaveAttribute('data-same-node', 'yes');
    await r.post('/api/host/remove', { id: room.current.id, revision: room.revision });
    await expect(page.getByRole('status').filter({ hasText: 'You’re no longer in the listening order.' })).toBeVisible();
    await expect(page.locator('.music-workspace, .preparation-list')).toHaveCount(0);
    expect((await (await page.request.get('/api/participant/preparations/state')).json()).upcoming).toHaveLength(25);
    await expect(page.getByRole('searchbox', { name: 'Search catalogue' })).toHaveCount(0);
  } finally { await r.close(); }
});

test('adding from results keeps compact list, query, focus and scroll without starting audio', async ({ browser, page: host, isolatedApp }) => {
  const r = await workspace(browser, host, isolatedApp.origin, isolatedApp, 1); const page = r.page;
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    const input = page.getByRole('searchbox', { name: 'Search catalogue' }); await input.fill('Summer');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    const add = page.getByRole('button', { name: 'Add to list', exact: true }); await add.focus(); await expect(add).toBeFocused();
    const before = await page.evaluate(() => scrollY); const buttonTop = (await add.boundingBox())!.y; await add.press('Enter');
    const added = page.getByRole('button', { name: 'Added ✓', exact: true }); await expect(added).toBeFocused();
    await expect(added).toHaveAttribute('aria-disabled', 'true');
    await expect(page.locator('.list-count')).toHaveText('2 tracks'); await expect(input).toHaveValue('Summer');
    await expect(page.getByRole('button', { name: /^(Open|Close) list$/ })).toHaveCount(0);
    expect(await page.evaluate(() => scrollY)).toBe(before);
    expect(Math.abs((await added.boundingBox())!.y - buttonTop)).toBeLessThanOrEqual(1);
    await expect(page.getByRole('status').filter({ hasText: 'Added Late Summer to your list.' })).toHaveCount(1);
    await added.press('Enter');
    expect((await (await page.request.get('/api/participant/preparations/state')).json()).upcoming).toHaveLength(2);
    expect((await (await page.request.get('/api/participant/state')).json()).ownPlayback).toBeFalsy();
  } finally { await r.close(); }
});
