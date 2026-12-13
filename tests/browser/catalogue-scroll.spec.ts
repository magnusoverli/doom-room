import { expect, type Page } from '@playwright/test';
import { test } from './app-fixture';
import { openSearch } from './preparation-helpers';

async function expectListStart(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const first = document.querySelector('.catalogue-results .track-row')!.getBoundingClientRect();
    const header = document.querySelector<HTMLElement>(document.body.dataset.musicSearch === 'open' ? '.search-sheet-bar' : '.app-header')!;
    const obstruction = getComputedStyle(header).position === 'sticky' ? header.getBoundingClientRect().bottom : 0;
    return first.top >= obstruction && first.top < innerHeight;
  }), { message: 'The new list starts visibly below any sticky controls' }).toBe(true);
}

for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 1000 }, { width: 390, height: 440 }]) {
  test(`new catalogue lists start at the top; history restores each position at ${viewport.width}×${viewport.height}`, async ({ page, isolatedApp }) => {
    await page.setViewportSize(viewport);
    const post = (path: string, data: unknown) => page.request.post(path, { data, headers: { Origin: isolatedApp.origin } });
    await post('/api/host/integrations/save', { url: isolatedApp.musicAssistantOrigin, accessToken: 'browser-test-token', revision: 0 });
    await post('/api/participant/join', { pin: '1234', nickname: 'Browsing listener' });
    // Exercise lists beyond the former server limit on a phone.
    const count = viewport.height === 844 ? 501 : 24;
    const artistCount = Math.min(30, count);
    let reads = 0;
    const revealAll = async () => {
      const rows = page.locator('.catalogue-results .track-row');
      await expect(rows).toHaveCount(Math.min(count, 50));
      const before = reads;
      for (let shown = 50; shown < count; shown += 50) {
        await rows.last().scrollIntoViewIfNeeded();
        await expect(rows).toHaveCount(Math.min(count, shown + 50));
      }
      expect(reads).toBe(before);
    };
    await page.route('**/api/participant/browse', async route => {
      reads++;
      const response = await route.fetch(); const data = await response.json();
      const kind = route.request().postDataJSON().kind as 'artists' | 'albums' | 'tracks';
      const item = data[kind][0];
      data[kind] = Array.from({ length: kind === 'artists' ? artistCount : count }, (_, i) => ({ ...item, [kind === 'tracks' ? 'title' : 'name']: `${kind} ${i + 1}` }));
      await route.fulfill({ response, json: data });
    });
    await page.goto('/participant');
    await openSearch(page);
    const input = page.getByRole('searchbox', { name: 'Search catalogue' });
    await input.fill('Fixture'); await input.press('Enter');
    await expect(page.locator('.catalogue-results .track-row')).toHaveCount(artistCount);
    await expectListStart(page);
    const artist = page.getByRole('button', { name: 'View albums' }).last();
    await artist.scrollIntoViewIfNeeded(); const artistScroll = await page.evaluate(() => scrollY);
    await artist.click(); await expect(page.getByRole('button', { name: 'View tracks' })).toHaveCount(Math.min(count, 50));
    await expectListStart(page); await revealAll();
    const album = page.getByRole('button', { name: 'View tracks' }).last();
    await album.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
    const albumScroll = await page.evaluate(() => scrollY);
    expect(albumScroll).toBeGreaterThan(0);
    await album.click(); await expect(page.getByRole('button', { name: 'Add to list', exact: true })).toHaveCount(Math.min(count, 50));
    await expectListStart(page); await revealAll();
    const lastTrack = page.locator('.catalogue-results .track-row').last();
    await lastTrack.scrollIntoViewIfNeeded(); await expect(lastTrack).toContainText(`tracks ${count}`);
    const trackScroll = await page.evaluate(() => scrollY);
    await page.goBack(); await expect(page.getByRole('button', { name: 'View tracks' })).toHaveCount(count);
    await expect.poll(() => page.evaluate(() => scrollY)).toBeCloseTo(albumScroll, 0);
    await page.goForward(); await expect(page.getByRole('button', { name: 'Add to list', exact: true })).toHaveCount(count);
    await expect.poll(() => page.evaluate(() => scrollY)).toBeCloseTo(trackScroll, 0);
    await page.getByRole('button', { name: 'Back to albums' }).click();
    await expect(album).toBeInViewport();
    await expect.poll(() => page.evaluate(() => scrollY)).toBeCloseTo(albumScroll, 0);
    await page.getByRole('button', { name: 'Back to artists' }).click();
    await expect(page.getByRole('button', { name: 'View albums' })).toHaveCount(artistCount);
    await expect.poll(() => page.evaluate(() => scrollY)).toBeCloseTo(artistScroll, 0);
    await input.fill('Fixture again'); await input.press('Enter');
    await expect(page.locator('.catalogue-results .track-row')).toHaveCount(artistCount); await expectListStart(page);
    await page.getByRole('searchbox').fill('Fixture'); await page.getByRole('searchbox').press('Enter');
    await page.getByRole('button', { name: 'View albums' }).first().click();
    await page.getByRole('button', { name: 'View tracks' }).first().click();
    await expect(page.getByRole('button', { name: 'Add to list', exact: true })).toHaveCount(Math.min(count, 50));
    await expectListStart(page);
    expect((await (await page.request.get('/api/participant/state')).json()).ownPlayback).toBeNull();
  });
}
