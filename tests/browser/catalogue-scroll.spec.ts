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
    // Extend actual fixture responses so each browse level requires scrolling.
    await page.route('**/api/participant/browse', async route => {
      const response = await route.fetch(); const data = await response.json();
      const kind = route.request().postDataJSON().kind as 'artists' | 'albums' | 'tracks';
      const item = data[kind][0];
      data[kind] = Array.from({ length: 24 }, (_, i) => ({ ...item, [kind === 'tracks' ? 'title' : 'name']: `${kind} ${i + 1}` }));
      await route.fulfill({ response, json: data });
    });
    await page.goto('/participant');
    await openSearch(page);
    const input = page.getByRole('searchbox', { name: 'Search catalogue' });
    await input.fill('Fixture'); await input.press('Enter');
    await expect(page.locator('.catalogue-results .track-row')).toHaveCount(24);
    await expectListStart(page);
    const artist = page.getByRole('button', { name: 'View albums' }).nth(19);
    await artist.scrollIntoViewIfNeeded(); const artistScroll = await page.evaluate(() => scrollY);
    await artist.click(); await expect(page.getByRole('button', { name: 'View tracks' })).toHaveCount(24);
    await expectListStart(page);
    const album = page.getByRole('button', { name: 'View tracks' }).nth(19);
    await album.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
    const albumScroll = await page.evaluate(() => scrollY);
    expect(albumScroll).toBeGreaterThan(0);
    await album.click(); await expect(page.getByRole('button', { name: 'Add to list', exact: true })).toHaveCount(24);
    await expectListStart(page);
    await page.locator('.catalogue-results .track-row').nth(12).scrollIntoViewIfNeeded();
    const trackScroll = await page.evaluate(() => scrollY);
    await page.goBack(); await expect(page.getByRole('button', { name: 'View tracks' })).toHaveCount(24);
    await expect.poll(() => page.evaluate(() => scrollY)).toBeCloseTo(albumScroll, 0);
    await page.goForward(); await expect(page.getByRole('button', { name: 'Add to list', exact: true })).toHaveCount(24);
    await expect.poll(() => page.evaluate(() => scrollY)).toBeCloseTo(trackScroll, 0);
    await page.getByRole('button', { name: 'Back to albums' }).click();
    await expect(album).toBeInViewport();
    await expect.poll(() => page.evaluate(() => scrollY)).toBeCloseTo(albumScroll, 0);
    await page.getByRole('button', { name: 'Back to artists' }).click();
    await expect(page.getByRole('button', { name: 'View albums' })).toHaveCount(24);
    await expect.poll(() => page.evaluate(() => scrollY)).toBeCloseTo(artistScroll, 0);
    await input.fill('Fixture again'); await input.press('Enter');
    await expect(page.locator('.catalogue-results .track-row')).toHaveCount(24); await expectListStart(page);
    await page.getByRole('searchbox').fill('Fixture'); await page.getByRole('searchbox').press('Enter');
    await page.getByRole('button', { name: 'View albums' }).first().click();
    await page.getByRole('button', { name: 'View tracks' }).first().click();
    await expect(page.getByRole('button', { name: 'Add to list', exact: true })).toHaveCount(24);
    await expectListStart(page);
    expect((await (await page.request.get('/api/participant/state')).json()).ownPlayback).toBeNull();
  });
}
