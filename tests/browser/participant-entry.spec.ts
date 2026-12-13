import { randomUUID } from 'node:crypto';
import { expect, type Browser, type Page } from '@playwright/test';
import { test, catalogueTrack } from './app-fixture';
/** The parts of the test app these helpers use: connect the fixture Music Assistant and add songs to its album. */
type Catalogue = { connect(): Promise<void>; addTracks(songs: { title: string; artist?: string; album?: string; duration?: number }[]): unknown };
import { uploadBytes } from '../fixtures/uploads';
import { showList, dragSong } from './preparation-helpers';

async function savedMusic(browser: Browser, origin: string, app: Catalogue, count = 8) {
  await app.connect();
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const post = async (path: string, data: unknown) => {
    const response = await context.request.post(origin + path, { headers: { Origin: origin }, data }); expect(response.ok()).toBe(true); return response.json();
  };
  await post('/api/participant/join', { pin: '1234', nickname: 'Returning listener' });
  let library = await post('/api/participant/preparations/init', {});
  for (let index = 0; index < count; index++) {
    const song = { title: `Saved selection ${index + 1}`, artist: 'A familiar artist', album: 'A favourite album', duration: 60 };
    app.addTracks([song]); const track = await catalogueTrack(context.request, origin, song.title);
    library = (await post('/api/participant/preparations/add', { trackId: track.id, operation: { id: randomUUID(), issuedAt: Date.now(), revision: library.revision } })).view;
  }
  const page = await context.newPage();
  return { page, context, post, library };
}
const noOverflow = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);

test('a first visit offers only the join form, then automatically opens one empty list alongside search', async ({ page }) => {
  const writes: string[] = []; page.on('request', request => { if (request.method() === 'POST') writes.push(new URL(request.url()).pathname); });
  await page.goto('/join'); await expect(page.getByLabel('Display name')).toBeVisible();
  const form = await page.locator('.join-panel > form').innerHTML();
  await page.goto('/participant'); await expect(page.getByRole('heading', { name: 'Join room', exact: true })).toBeVisible();
  expect(await page.locator('.join-panel > form').innerHTML()).toBe(form);
  await expect(page.locator('.brand-subtitle')).toHaveText('Your music');
  await expect(page.locator('.preparation-list, .catalogue-panel, .playback-card')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Choose audio file', exact: true })).toHaveCount(0);
  await expect(page.getByText('Recover a saved list', { exact: true })).toHaveCount(0);
  for (const [width, height] of [[1440, 1000], [1000, 800], [390, 844], [320, 700], [390, 440]]) {
    await page.setViewportSize({ width: width!, height: height! }); await noOverflow(page);
     await expect(page.getByRole('button', { name: 'Join room', exact: true })).toBeVisible();
    if (width === 1440 || width === 390 && height === 844) await page.screenshot({ path: `test-results/participant-entry-fresh-${width}.png`, fullPage: true });
  }
  expect(writes).toEqual([]);
  await page.getByLabel('Display name').fill('New listener'); await page.getByLabel('4-digit PIN', { exact: true }).fill('1234');
  await page.getByRole('button', { name: 'Join room', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your turn.', exact: true })).toBeVisible();
  await expect(page).toHaveURL('/participant');
  await expect(page.locator('.list-empty')).toHaveText('No songs yet. Search to add one.');
  await expect(page.getByRole('searchbox', { name: 'Search catalogue' })).toBeVisible();
  expect(writes).toContain('/api/participant/preparations/init');
  expect(writes.filter(path => !['/api/participant/preparations/join', '/api/participant/preparations/init'].includes(path))).toEqual([]);
});

test('a stale cookie from an earlier installation opens the automatic empty list instead of Needs attention', async ({ page, isolatedApp }) => {
  const joined = await page.request.post('/api/participant/join', { headers: { Origin: isolatedApp.origin }, data: { pin: '1234', nickname: 'Old browser cookie' } });
  expect(joined.ok()).toBe(true);
  const staleOwner = randomUUID();
  await page.context().addCookies([{ name: 'doom_room_preparation', value: `${staleOwner}.${'x'.repeat(43)}`,
    domain: new URL(isolatedApp.origin).hostname, path: '/api/participant/preparations', httpOnly: true, sameSite: 'Strict' }]);
  await page.goto('/participant'); await expect(page.locator('.list-empty')).toBeVisible();
  await expect(page.getByText('Needs attention', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Refresh list', exact: true })).toHaveCount(0);
  const saved = await (await page.request.get('/api/participant/preparations/state')).json();
  expect(saved.ownerId).not.toBe(staleOwner);
  await page.reload(); await expect(page.locator('.list-empty')).toBeVisible();
  expect((await (await page.request.get('/api/participant/preparations/state')).json()).ownerId).toBe(saved.ownerId);
});

test('checking valid membership never flashes a join form and failed checks require a read-only retry', async ({ page, isolatedApp }) => {
  const joined = await page.request.post('/api/participant/join', { headers: { Origin: isolatedApp.origin }, data: { pin: '1234', nickname: 'Already joined' } }); expect(joined.ok()).toBe(true);
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/participant/state', async route => { await gate; await route.continue(); });
  try {
    await page.goto('/participant'); await expect(page.getByRole('heading', { name: 'Checking your place in the room…' })).toBeVisible();
    await expect(page.getByLabel('Display name')).toHaveCount(0);
    await expect(page.locator('.list-count')).toHaveCount(0);
    release(); await expect(page.getByRole('heading', { name: 'Your turn.', exact: true })).toBeVisible();
  } finally { release(); await page.unroute('**/api/participant/state'); }
  await page.goto('about:blank');
  await page.context().clearCookies({ name: 'doom_room_participant' });
  let fail = true; const writes: string[] = [];
  page.on('request', request => { if (request.method() === 'POST') writes.push(request.url()); });
  await page.route('**/api/participant/state', async route => {
    if (fail) { fail = false; await route.fulfill({ status: 503, json: { error: 'Room temporarily unavailable.' } }); } else await route.continue();
  });
  await page.goto('/participant'); await expect(page.getByRole('heading', { name: 'Can’t reach the room.' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveText('Room temporarily unavailable.');
  await expect(page.getByLabel('Display name')).toHaveCount(0);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Join room', exact: true })).toBeVisible(); expect(writes).toEqual([]);
});

test('failed automatic list initialization reports an error rather than an empty replacement, and retry keeps saved songs', async ({ browser, isolatedApp }) => {
  const r = await savedMusic(browser, isolatedApp.origin, isolatedApp, 2);
  try {
    let fail = true;
    await r.page.route('**/api/participant/preparations/init', async route => {
      if (fail) { fail = false; await route.fulfill({ status: 503, json: { error: 'Selections temporarily unavailable. Nothing was reset.' } }); }
      else await route.continue();
    });
    await r.page.goto(isolatedApp.origin + '/participant');
    await expect(r.page.getByRole('alert')).toContainText('Selections temporarily unavailable. Nothing was reset.');
    await expect(r.page.locator('.list-empty')).toHaveCount(0);
    await expect(r.page.getByRole('searchbox', { name: 'Search catalogue' })).toBeVisible();
    await r.page.getByRole('button', { name: 'Refresh list', exact: true }).click();
    await expect(r.page.locator('.saved-track strong')).toHaveText(['Saved selection 1', 'Saved selection 2']);
    const saved = await (await r.page.request.get(isolatedApp.origin + '/api/participant/preparations/state')).json();
    expect(saved.ownerId).toBe(r.library.ownerId); expect(saved.upcoming).toEqual(r.library.upcoming);
  } finally { await r.context.close(); }
});

test('offline entry retains the nickname and returns to the join form after reconnecting without joining automatically', async ({ page }) => {
  await page.goto('/participant'); const input = page.getByLabel('Display name'); await input.fill('Keep my name');
  await page.context().setOffline(true);
  await expect(page.getByRole('heading', { name: 'You’re offline.' })).toBeVisible(); await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeDisabled();
  await page.context().setOffline(false); await expect(input).toBeVisible(); await expect(input).toHaveValue('Keep my name');
  await expect(page.locator('.participant-hero')).toHaveCount(0);
});

for (const count of [0, 8]) test(`returning visitors with ${count} saved tracks see no selections workspace until they explicitly join`, async ({ browser, isolatedApp }) => {
  const r = await savedMusic(browser, isolatedApp.origin, isolatedApp, count);
  try {
    const writes: string[] = []; r.page.on('request', request => { if (request.method() === 'POST') writes.push(new URL(request.url()).pathname); });
    await r.context.clearCookies({ name: 'doom_room_participant' }); await r.page.goto(isolatedApp.origin + '/participant');
    await expect(r.page.getByRole('heading', { name: 'Join room', exact: true })).toBeVisible();
    await expect(r.page.locator('.preparation-list, .saved-track, .music-workspace')).toHaveCount(0);
    await expect(r.page.getByRole('button', { name: /^(Play first selection|Play pick)$/ })).toHaveCount(0);
    await expect(r.page.getByRole('button', { name: 'Choose audio file', exact: true })).toHaveCount(0);
    for (const [width, height] of [[1440, 1000], [1000, 800], [390, 844], [320, 700], [390, 440]]) {
      await r.page.setViewportSize({ width: width!, height: height! }); await noOverflow(r.page);
      await expect(r.page.getByRole('button', { name: 'Join room', exact: true })).toBeVisible();
      if (width === 1440 || width === 390 && height === 844) await r.page.screenshot({ path: `test-results/participant-entry-saved-${count}-${width}.png`, fullPage: true });
    }
    await r.page.reload(); await expect(r.page.getByRole('heading', { name: 'Join room', exact: true })).toBeVisible();
    await expect(r.page.locator('.preparation-list')).toHaveCount(0);
    await r.context.setOffline(true); await expect(r.page.getByRole('heading', { name: 'You’re offline.' })).toBeVisible();
    await expect(r.page.locator('.preparation-list')).toHaveCount(0);
    await r.context.setOffline(false); await expect(r.page.getByRole('heading', { name: 'Join room', exact: true })).toBeVisible();
    expect(writes).toEqual([]);
    await r.page.getByRole('button', { name: 'Returning listener', exact: true }).click(); await r.page.getByLabel('4-digit PIN', { exact: true }).fill('1234');
    await r.page.getByRole('button', { name: 'Join room', exact: true }).click();
    await expect(r.page.locator('.participant-hero')).toBeVisible();
    await showList(r.page); await expect(r.page.locator('.list-count')).toHaveText(`${count} tracks`);
    await expect(r.page.locator('.saved-tracks[aria-label="Your prepared tracks"] > li')).toHaveCount(count);
    const library = await (await r.page.request.get(isolatedApp.origin + '/api/participant/preparations/state')).json();
    expect(library.ownerId).toBe(r.library.ownerId); expect(library.upcoming).toEqual(r.library.upcoming);
  } finally { await r.context.close(); }
});

for (const entryPath of ['/participant', '/join']) test(`joining through ${entryPath} uses one private list without recovery or nickname-based access`, async ({ browser, isolatedApp }) => {
  const r = await savedMusic(browser, isolatedApp.origin, isolatedApp, 2);
  const fresh = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const page = await fresh.newPage(); await page.goto(isolatedApp.origin + entryPath);
    await expect(page.getByRole('heading', { name: 'Join room', exact: true })).toBeVisible();
    await expect(page.getByText('Recover a saved list', { exact: true })).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText('Saved selection');
    await expect(page.locator('.preparation-list')).toHaveCount(0);
    expect((await page.request.get(isolatedApp.origin + '/api/participant/state')).status()).toBe(401);
    // A taken name offers that user's PIN entry; it never joins by name.
    await page.getByLabel('Display name').fill('returning LISTENER'); await page.getByLabel('4-digit PIN', { exact: true }).fill('1234');
    await expect(page.getByText('Returning listener has already joined. Is that you?', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Join room', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Yes, continue as Returning listener', exact: true })).toBeFocused();
    expect((await page.request.get(isolatedApp.origin + '/api/participant/state')).status()).toBe(401);
    await page.getByLabel('Display name').fill('Another listener'); await page.getByRole('button', { name: 'Join room', exact: true }).click();
    await expect(page.locator('.participant-hero')).toBeVisible();
    await expect(page.locator('.list-empty')).toHaveText('No songs yet. Search to add one.');
    const library = await (await page.request.get(isolatedApp.origin + '/api/participant/preparations/state')).json();
    expect(library.ownerId).not.toBe(r.library.ownerId); expect(library.upcoming).toHaveLength(0);
    await fresh.clearCookies({ name: 'doom_room_preparation' }); await page.reload();
    await expect(page.locator('.list-empty')).toBeVisible();
    expect((await (await page.request.get(isolatedApp.origin + '/api/participant/preparations/state')).json()).ownerId).toBe(library.ownerId);
    expect((await (await page.request.get(isolatedApp.origin + '/api/participant/state')).json()).ownPlayback).toBeUndefined();
  } finally { await fresh.close(); await r.context.close(); }
});

test('join errors stay with the nickname, preserve the draft, and whitespace sends no request', async ({ page }) => {
  await page.goto('/join'); const input = page.getByLabel('Display name');
  let joins = 0;
  await page.route('**/api/participant/preparations/join', async route => {
    joins++; await route.fulfill({ status: 422, json: { error: 'This name could not be accepted. Try another name.' } });
  });
  await input.fill('   '); await page.getByLabel('4-digit PIN', { exact: true }).fill('1234'); await page.getByRole('button', { name: 'Join room', exact: true }).click();
  await expect(input).toBeFocused(); await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(input).toHaveAccessibleDescription('Enter a name to join the room.'); expect(joins).toBe(0);
  await input.fill('Retained name'); await expect(input).toHaveAttribute('aria-invalid', 'false');
  await input.press('Enter');
  await expect(page.locator('.join-panel').getByRole('alert')).toHaveText('This name could not be accepted. Try another name.');
  await expect(input).toHaveValue('Retained name'); await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(input).toHaveAccessibleDescription('This name could not be accepted. Try another name.'); expect(joins).toBe(1);
});

test('revocation shows one calm entry notice, and saved music survives refresh and explicit rejoining', async ({ browser, page: host, isolatedApp }) => {
  const r = await savedMusic(browser, isolatedApp.origin, isolatedApp, 2);
  try {
    await r.page.goto(isolatedApp.origin + '/participant'); await expect(r.page.locator('.participant-hero')).toBeVisible();
    const state = await (await host.request.get('/api/host/state')).json();
    const removed = await host.request.post('/api/host/remove', { headers: { Origin: isolatedApp.origin }, data: { id: state.current.id, revision: state.revision } }); expect(removed.ok()).toBe(true);
    await expect(r.page.getByRole('heading', { name: 'Join room', exact: true })).toBeVisible();
    await expect(r.page.getByRole('status').filter({ hasText: 'You’re no longer in the listening order.' })).toHaveCount(1);
    await expect(r.page.getByRole('alert')).toHaveCount(0); await expect(r.page.locator('.preparation-list')).toHaveCount(0);
    await r.page.reload(); await expect(r.page.getByRole('heading', { name: 'Join room', exact: true })).toBeVisible();
    await expect(r.page.locator('.preparation-list')).toHaveCount(0);
    await expect(r.page.getByRole('heading', { name: 'Continue as Returning listener' })).toBeVisible(); await r.page.getByRole('button', { name: 'Join room', exact: true }).click();
    await expect(r.page.getByRole('heading', { name: 'Your turn.', exact: true })).toBeVisible();
    await expect(r.page.locator('.list-count')).toHaveText('2 tracks');
    expect((await (await r.page.request.get(isolatedApp.origin + '/api/participant/preparations/state')).json()).ownerId).toBe(r.library.ownerId);
  } finally { await r.context.close(); }
});

test('an unconfirmed private-list edit survives an unjoined reload and can be retried explicitly after joining', async ({ browser, isolatedApp }) => {
  const r = await savedMusic(browser, isolatedApp.origin, isolatedApp, 3);
  try {
    await r.page.goto(isolatedApp.origin + '/participant'); await showList(r.page);
    let moves = 0;
    await r.page.route('**/api/participant/preparations/move', async route => { moves++; await route.fetch(); await route.abort('failed'); });
    await dragSong(r.page, 'Saved selection 2', 'Saved selection 1');
    await expect(r.page.locator('.list-save-status')).toHaveText('Save not confirmed. Your change is kept.');
    await r.context.clearCookies({ name: 'doom_room_participant' }); await r.page.reload();
    await expect(r.page.getByText('Recover a saved list', { exact: true })).toHaveCount(0);
    await expect(r.page.locator('.preparation-list')).toHaveCount(0);
    expect(moves).toBe(1); await expect(r.page.getByRole('heading', { name: 'Join room', exact: true })).toBeVisible();
    await r.page.unroute('**/api/participant/preparations/move');
    await r.page.getByRole('button', { name: 'Returning listener', exact: true }).click(); await r.page.getByLabel('4-digit PIN', { exact: true }).fill('1234'); await r.page.getByRole('button', { name: 'Join room', exact: true }).click();
    await showList(r.page); await expect(r.page.getByRole('button', { name: 'Retry save', exact: true })).toBeVisible();
    await r.page.getByRole('button', { name: 'Retry save', exact: true }).click();
    await expect(r.page.locator('.list-save-status')).toHaveText('Private · Saved ✓');
    const library = await (await r.page.request.get(isolatedApp.origin + '/api/participant/preparations/state')).json();
    expect(library.upcoming.map((entry: { title: string }) => entry.title)).toEqual(['Saved selection 2', 'Saved selection 1', 'Saved selection 3']);
  } finally { await r.context.close(); }
});

test('unfinished uploads stay retained without private controls before rejoining, without reuploading or losing metadata', async ({ page, isolatedApp }) => {
  const joined = await page.request.post('/api/participant/join', { headers: { Origin: isolatedApp.origin }, data: { pin: '1234', nickname: 'Upload listener' } }); expect(joined.ok()).toBe(true);
  await page.goto('/participant'); await page.locator('#list-upload').click(); await expect(page.getByRole('button', { name: 'Choose audio file', exact: true })).toBeEnabled();
  let uploads = 0; page.on('request', request => { if (request.method() === 'POST' && /\/uploads\/[a-f0-9-]+$/.test(new URL(request.url()).pathname)) uploads++; });
  await page.locator('#track-upload-file').setInputFiles({ name: 'retained.mp3', mimeType: 'audio/mpeg', buffer: uploadBytes });
  await page.getByLabel('Track title', { exact: true }).fill('My edited upload');
  const state = await (await page.request.get('/api/host/state')).json();
  const removed = await page.request.post('/api/host/remove', { headers: { Origin: isolatedApp.origin }, data: { id: state.current.id, revision: state.revision } }); expect(removed.ok()).toBe(true);
  await expect(page.getByRole('heading', { name: 'Join room', exact: true })).toBeVisible();
  await expect(page.getByLabel('Track title', { exact: true })).toHaveCount(0);
  await page.reload(); await expect(page.getByLabel('Track title', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Choose another file', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Discard upload draft', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Continue as Upload listener' })).toBeVisible(); await page.getByRole('button', { name: 'Join room', exact: true }).click();
  await expect(page.getByLabel('Track title', { exact: true })).toBeEnabled(); await expect(page.getByLabel('Track title', { exact: true })).toHaveValue('My edited upload');
  expect(uploads).toBe(1); expect((await (await page.request.get('/api/participant/state')).json()).ownPlayback).toBeNull();
});
