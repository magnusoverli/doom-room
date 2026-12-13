import { expect, type Browser, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { test } from './app-fixture';
import { uploadBytes } from '../fixtures/uploads';
import { showList } from './preparation-helpers';

async function room(browser: Browser, host: Page, origin: string) {
  const post = (path: string, data: unknown) => host.request.post(path, { data, headers: { Origin: origin } });
  const context = await browser.newContext({ viewport: { width: 320, height: 740 } });
  const joined = await context.request.post(origin + '/api/participant/join', { data: { pin: '1234', nickname: 'Upload listener' }, headers: { Origin: origin } });
  expect(joined.ok()).toBe(true);
  const page = await context.newPage(); await page.goto(origin + '/participant');
  await page.locator('#list-upload').click();
  await expect(page.getByRole('button', { name: 'Choose audio file', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: /^(Check completed upload|Discard upload draft)$/ })).toHaveCount(0);
  return { page, context, post };
}
const selectFile = (page: Page, name = 'local-song.mp3') => page.locator('#track-upload-file').setInputFiles({ name, mimeType: 'audio/mpeg', buffer: uploadBytes });
const list = async (page: Page) => (await page.request.get('/api/participant/preparations/state')).json();

test('automatic list initialization finishes before file selection, and overlapping selections upload only once', async ({ browser, page: host, isolatedApp }) => {
  const r = await room(browser, host, isolatedApp.origin); const page = r.page;
  let release = () => {};
  try {
    let enter!: () => void; const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; }); let uploads = 0;
    await page.route('**/api/participant/preparations/init', async route => { enter(); await gate; await route.continue(); });
    page.on('request', request => { if (request.method() === 'POST' && /\/uploads\/[a-f0-9-]{36}$/.test(request.url())) uploads++; });
    await page.reload(); await entered; await page.locator('#list-upload').click();
    await expect(page.getByRole('button', { name: 'Choose audio file', exact: true })).toBeDisabled();
    expect(uploads).toBe(0);
    release();
    await expect(page.getByRole('button', { name: 'Choose audio file', exact: true })).toBeEnabled();
    let uploadEnter!: () => void; const uploadEntered = new Promise<void>(resolve => { uploadEnter = resolve; });
    const uploadGate = new Promise<void>(resolve => { release = resolve; });
    await page.route(/\/api\/participant\/preparations\/uploads\/[a-f0-9-]{36}$/, async route => { uploadEnter(); await uploadGate; await route.continue(); });
    await selectFile(page, 'first.mp3'); await uploadEntered;
    await expect(page.getByRole('button', { name: 'Cancel upload', exact: true })).toHaveCount(0);
    await expect(page.getByRole('progressbar', { name: 'File upload progress' })).toBeVisible();
    await selectFile(page, 'overlapping.mp3'); release();
    await expect(page.getByLabel('Track title', { exact: true })).toHaveValue('Uploaded song');
    await expect(page.locator('.upload-preview')).toContainText('first.mp3');
    expect(uploads).toBe(1);
  } finally { release(); await r.context.close(); }
});

test('single-file metadata review, private save/reload and reversible/permanent deletion work at phone width without autoplay', async ({ browser, page: host, isolatedApp }) => {
  const r = await room(browser, host, isolatedApp.origin); const page = r.page;
  try {
    await selectFile(page);
    await expect(page.getByLabel('Track title', { exact: true })).toHaveValue('Uploaded song');
    await expect(page.getByLabel('Artist', { exact: true })).toHaveValue('Local artist');
    await expect(page.getByRole('img', { name: 'Uploaded album artwork' })).toBeVisible();
    await expect(page.locator('.upload-preview')).toContainText('Uploaded, not yet saved.');
    expect((await list(page)).upcoming).toHaveLength(0);
    await page.getByLabel('Track title', { exact: true }).fill('My private file title');
    await page.getByLabel('Artist', { exact: true }).fill('My local artist');
    await page.getByLabel('Album', { exact: true }).fill('My local album');
    const before = await (await host.request.get('/api/host/state')).json();
    await r.post('/api/host/reorder', { ids: before.active.map((person: { id: string }) => person.id), revision: before.revision });
    await expect(page.getByLabel('Album', { exact: true })).toBeFocused();
    await expect(page.getByLabel('Track title', { exact: true })).toHaveValue('My private file title');
    await page.screenshot({ path: 'test-results/participant-upload-review-320.png', fullPage: true });
    await page.locator('.upload-preview').getByRole('button', { name: 'Add to list', exact: true }).click();
    await showList(page);
    await expect(page.locator('.saved-track strong')).toHaveText('My private file title');
    expect((await (await page.request.get('/api/participant/state')).json()).ownPlayback).toBeNull();
    const publicHost = await (await host.request.get('/api/host/state')).json(); expect(JSON.stringify(publicHost)).not.toContain('My private file title');
    await page.reload(); await showList(page); await expect(page.locator('.saved-track strong')).toHaveText('My private file title');
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(false);
    await page.screenshot({ path: 'test-results/participant-uploaded-file-320.png', fullPage: true });
    await page.getByRole('button', { name: 'Remove My private file title', exact: true }).click();
    await expect(page.locator('.saved-tracks[aria-label="Your prepared tracks"] .saved-track')).toHaveCount(0);
    await page.locator('#list-history summary', { hasText: 'Removed' }).click();
    await page.locator('#list-history').getByRole('button', { name: 'Add back', exact: true }).click();
    await expect(page.locator('.saved-tracks[aria-label="Your prepared tracks"] strong')).toHaveText('My private file title');
    await page.getByRole('button', { name: 'Remove My private file title', exact: true }).click();
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Delete file permanently' }).click();
    await expect.poll(async () => (await list(page)).removed.length).toBe(0);
    await page.reload(); expect((await list(page)).removed).toHaveLength(0);
  } finally { await r.context.close(); }
});

test('lost upload replies are checked automatically, while playlist saves still need explicit idempotent retries', async ({ browser, page: host, isolatedApp }) => {
  const r = await room(browser, host, isolatedApp.origin); const page = r.page;
  try {
    let uploads = 0; let checks = 0;
    await page.route(/\/api\/participant\/preparations\/uploads\/[a-f0-9-]{36}$/, async route => {
      if (route.request().method() !== 'POST') { checks++; await route.continue(); return; }
      uploads++; await route.fetch(); await route.abort('failed');
    });
    await selectFile(page); await expect(page.getByLabel('Track title', { exact: true })).toHaveValue('Uploaded song');
    expect(uploads).toBe(1); expect(checks).toBe(1);
    await expect(page.getByRole('button', { name: /^(Check completed upload|Discard upload draft)$/ })).toHaveCount(0);
    await expect(page.locator('.upload-panel [role="alert"]')).toHaveCount(0);
    await page.getByLabel('Track title', { exact: true }).fill('My reviewed upload');
    await page.reload(); await expect(page.getByLabel('Track title', { exact: true })).toHaveValue('My reviewed upload'); expect(uploads).toBe(1);
    await page.unroute(/\/api\/participant\/preparations\/uploads\/[a-f0-9-]{36}$/);
    let adds = 0;
    await page.route('**/api/participant/preparations/add-upload', async route => { adds++; await route.fetch(); await route.abort('failed'); });
    await page.locator('.upload-preview').getByRole('button', { name: 'Add to list' }).click();
    await expect(page.locator('.list-save-status')).toHaveText('Save not confirmed. Your change is kept.');
    expect((await list(page)).upcoming).toHaveLength(1);
    await page.reload(); await showList(page); await expect(page.getByRole('button', { name: 'Retry save', exact: true })).toBeVisible(); expect(adds).toBe(1);
    await page.unroute('**/api/participant/preparations/add-upload');
    await page.getByRole('button', { name: 'Retry save', exact: true }).click();
    await expect(page.locator('.list-save-status')).toHaveText('Private · Saved ✓'); expect((await list(page)).upcoming).toHaveLength(1);
  } finally { await r.context.close(); }
});

test('choosing another file cleans an unsaved upload but never deletes an already-saved recording', async ({ browser, page: host, isolatedApp }) => {
  const r = await room(browser, host, isolatedApp.origin); const page = r.page;
  try {
    const uploads: string[] = [];
    page.on('request', request => { if (request.method() === 'POST' && /\/uploads\/[a-f0-9-]{36}$/.test(request.url())) uploads.push(request.url()); });
    await selectFile(page, 'first.mp3'); await expect(page.getByLabel('Track title', { exact: true })).toHaveValue('Uploaded song');
    await page.getByLabel('Track title', { exact: true }).fill('Keep my reviewed details');
    page.once('dialog', dialog => dialog.dismiss()); await selectFile(page, 'second.mp3');
    await expect(page.getByLabel('Track title', { exact: true })).toHaveValue('Keep my reviewed details'); expect(uploads).toHaveLength(1);
    expect((await page.request.get(uploads[0]!)).status()).toBe(200);
    page.once('dialog', dialog => dialog.accept()); await selectFile(page, 'second.mp3');
    await expect(page.locator('.upload-preview')).toContainText('second.mp3'); expect(uploads).toHaveLength(2);
    expect((await page.request.get(uploads[0]!)).status()).toBe(404);
    const saved = await page.request.post('/api/participant/preparations/add-upload', { headers: { Origin: isolatedApp.origin }, data: {
      uploadId: uploads[1]!.split('/').pop(), operation: { id: randomUUID(), revision: (await list(page)).revision, issuedAt: Date.now() },
      text: { title: 'Saved recording', artist: 'Artist', album: 'Album' },
    } }); expect(saved.ok()).toBe(true);
    page.once('dialog', dialog => dialog.accept()); await selectFile(page, 'third.mp3');
    await expect(page.locator('.upload-preview')).toContainText('third.mp3');
    expect((await page.request.get(uploads[1]!)).status()).toBe(200);
    expect((await list(page)).upcoming.map((entry: { title: string }) => entry.title)).toEqual(['Saved recording']);
    await expect(page.getByRole('button', { name: /^(Check completed upload|Discard upload draft)$/ })).toHaveCount(0);
  } finally { await r.context.close(); }
});

test('an uncertain completed upload is checked again after reconnecting without reuploading or adding it', async ({ browser, page: host, isolatedApp }) => {
  const r = await room(browser, host, isolatedApp.origin); const page = r.page;
  try {
    let uploads = 0; let checks = 0; let unavailable = true;
    await page.route(/\/api\/participant\/preparations\/uploads\/[a-f0-9-]{36}$/, async route => {
      if (route.request().method() === 'POST') { uploads++; await route.fetch(); await route.abort('failed'); return; }
      checks++;
      if (unavailable) await route.fulfill({ status: 503, json: { error: 'Status temporarily unavailable.' } });
      else await route.continue();
    });
    await selectFile(page); await expect(page.getByText('Upload connection lost.', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Choose another file', exact: true })).toBeEnabled(); expect(checks).toBe(1);
    await r.context.setOffline(true); await expect(page.getByRole('button', { name: 'Choose another file', exact: true })).toBeDisabled();
    unavailable = false; await r.context.setOffline(false);
    await expect(page.getByLabel('Track title', { exact: true })).toHaveValue('Uploaded song');
    expect(uploads).toBe(1); expect(checks).toBeGreaterThanOrEqual(2); expect((await list(page)).upcoming).toHaveLength(0);
    await expect(page.getByRole('button', { name: /^(Check completed upload|Discard upload draft)$/ })).toHaveCount(0);
  } finally { await r.context.close(); }
});

test('leaving during an unconfirmed upload preserves the completed file for automatic checks on return', async ({ browser, page: host, isolatedApp }) => {
  const r = await room(browser, host, isolatedApp.origin); const page = r.page;
  let release = () => {};
  try {
    let enter!: () => void; const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; }); let uploaded = '';
    await page.route(/\/api\/participant\/preparations\/uploads\/[a-f0-9-]{36}$/, async route => {
      if (route.request().method() !== 'POST') { await route.continue(); return; }
      const response = await route.fetch(); uploaded = route.request().url(); enter(); await gate;
      await route.fulfill({ response }).catch(() => {});
    });
    await selectFile(page); await entered;
    await page.goto('/'); release();
    expect((await page.request.get(uploaded)).status()).toBe(200);
    await page.goto('/participant');
    await expect(page.getByLabel('Track title', { exact: true })).toHaveValue('Uploaded song');
    await expect(page.getByRole('button', { name: 'Cancel upload', exact: true })).toHaveCount(0);
    expect((await list(page)).upcoming).toHaveLength(0);
  } finally { release(); await r.context.close(); }
});

test('an uploaded file uses the normal explicit player and never exposes Music Assistant source URLs', async ({ browser, page: host, isolatedApp }) => {
  const r = await room(browser, host, isolatedApp.origin); const page = r.page;
  try {
    await r.post('/api/host/integrations/save', { url: isolatedApp.musicAssistantOrigin, accessToken: 'fixture-token', revision: 0 });
    const settings = await (await host.request.get('/api/host/integrations')).json();
    await r.post('/api/host/integrations/destination', { id: 'sonos:room', revision: settings.revision });
    await selectFile(page); await expect(page.getByLabel('Track title', { exact: true })).toHaveValue('Uploaded song');
    await page.locator('.upload-preview').getByRole('button', { name: 'Add to list' }).click();
    await showList(page);
    await expect(page.getByRole('button', { name: /^(Play your next pick|Play pick)$/ })).toBeEnabled();
    await page.getByRole('button', { name: /^(Play your next pick|Play pick)$/ }).click();
    await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Pause', exact: true }).click(); await expect(page.getByRole('button', { name: 'Resume', exact: true })).toBeVisible();
    const state = await (await page.request.get('/api/participant/state')).json();
    expect(state.ownPlayback.track.title).toBe('Uploaded song'); expect(JSON.stringify(state)).not.toContain('/api/media/'); expect(JSON.stringify(state)).not.toContain('UPSTREAM SECRET');
    expect((await list(page)).played).toHaveLength(1);
    page.once('dialog', dialog => dialog.accept()); await page.getByRole('button', { name: 'Finish turn', exact: true }).click();
    await expect(page.locator('.playback-card')).toContainText('Choose a song');
  } finally { await r.context.close(); }
});

test('unsupported standalone AAC leaves existing lists untouched and allows a fresh selection', async ({ browser, page: host, isolatedApp }) => {
  const r = await room(browser, host, isolatedApp.origin); const page = r.page;
  try {
    await selectFile(page, 'unsupported.aac'); await expect(page.getByText('Standalone AAC is not supported.', { exact: false })).toBeVisible();
    expect((await list(page)).upcoming).toHaveLength(0);
    await expect(page.getByRole('button', { name: /^(Check completed upload|Discard upload draft)$/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Choose audio file', exact: true })).toBeEnabled();
    await selectFile(page, 'fresh.mp3'); await expect(page.getByLabel('Track title', { exact: true })).toHaveValue('Uploaded song');
    expect((await list(page)).upcoming).toHaveLength(0);
  } finally { await r.context.close(); }
});

test('failed analysis and old missing uploads leave no residual errors or drafts after refresh', async ({ browser, page: host, isolatedApp }) => {
  const r = await room(browser, host, isolatedApp.origin); const page = r.page;
  try {
    const owner = (await list(page)).ownerId; const key = `doom-room.upload-draft.v1.${owner}`;
    await page.route(/\/api\/participant\/preparations\/uploads\/[a-f0-9-]{36}$/, async route => {
      if (route.request().method() !== 'POST') { await route.continue(); return; }
      await route.fulfill({ status: 503, json: { error: 'File analysis needs FFprobe on the application server. Ask the host to check the installation.' } });
    });
    await selectFile(page);
    await expect(page.locator('.upload-panel [role="alert"]')).toContainText('File analysis needs FFprobe');
    await expect.poll(() => page.evaluate(key => localStorage.getItem(key), key)).toBeNull();
    await page.reload(); await page.locator('#list-upload').click();
    await expect(page.getByRole('button', { name: 'Choose audio file', exact: true })).toBeEnabled();
    await expect(page.locator('.upload-panel [role="alert"]')).toHaveCount(0);
    // A failed draft left by an older client is silently cleared on its first check.
    await page.evaluate(({ key, id }) => localStorage.setItem(key, JSON.stringify({ id, text: { title: '', artist: '', album: '' } })), { key, id: randomUUID() });
    await page.reload();
    await expect.poll(() => page.evaluate(key => localStorage.getItem(key), key)).toBeNull();
    await expect(page.locator('.upload-panel [role="alert"]')).toHaveCount(0);
    expect((await list(page)).upcoming).toHaveLength(0);
  } finally { await r.context.close(); }
});

test('host saves and reloads the file callback address without changing the music connection or starting audio', async ({ page: host, isolatedApp }) => {
  const saved = await host.request.post('/api/host/integrations/save', { data: { url: isolatedApp.musicAssistantOrigin, accessToken: 'fixture-token', revision: 0 }, headers: { Origin: isolatedApp.origin } });
  expect(saved.status()).toBe(200); await host.goto('/host/settings#access');
  await host.getByText('Advanced address override', { exact: true }).click();
  const field = host.getByLabel('Application address reachable from Music Assistant', { exact: true }); await expect(field).toBeEnabled();
  await field.fill(isolatedApp.origin); await host.getByRole('button', { name: 'Save file playback address' }).click();
  await expect(host.getByText('File playback address saved.', { exact: true })).toBeVisible();
  await host.reload(); await expect(field).toHaveValue(isolatedApp.origin);
  const settings = await (await host.request.get('/api/host/integrations')).json(); expect(settings.mediaOrigin).toBe(isolatedApp.origin); expect(settings.tokenConfigured).toBe(true);
  expect(JSON.stringify(settings)).not.toContain('fixture-token');
});
