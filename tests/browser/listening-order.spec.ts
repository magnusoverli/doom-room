import { expect, type Page } from '@playwright/test';
import { test } from './app-fixture';

/** The spectrum is visible only during confirmed playback. */
async function expectCurrentTurn(pages: Page[], playing: boolean) {
  for (const page of pages) {
    const card = page.locator('.rotation-seat.is-current');
    await expect(card).toHaveAttribute('aria-current', 'step');
    await expect(page.locator('.order-trace')).toHaveCount(1); await expect(card.locator('.order-trace')).toHaveCount(1);
    await expect(card.locator('.order-trace')).toHaveAttribute('data-playing', String(playing));
    if (playing) await expect(card.locator('.order-trace')).toBeVisible();
    else await expect(card.locator('.order-trace')).toBeHidden();
  }
}

test('every route shows the spectrum only while playing, hiding it before playback, paused, stopped or unavailable', async ({ page, browser, isolatedApp }) => {
  test.setTimeout(60_000); // Six routes across six viewport sizes, plus live playback/reconnection checks.
  const first = await isolatedApp.join('First'); await isolatedApp.join('Second');
  const guest = await browser.newContext({ baseURL: isolatedApp.origin });
  const member = await browser.newContext({ baseURL: isolatedApp.origin });
  await member.request.post('/api/participant/join', { headers: { Origin: isolatedApp.origin }, data: { pin: '1234', nickname: 'My seat' } });
  const pages = [page];
  try {
    await page.goto('/host');
    for (const path of ['/', '/host/settings', '/join', '/display']) {
      const next = await guest.newPage(); await next.goto(path); pages.push(next);
    }
    const participant = await member.newPage(); await participant.goto('/participant'); pages.push(participant);
    for (const [width, height] of [[1440, 900], [1099, 900], [390, 900], [320, 900], [844, 390], [390, 480]] as const) {
      let appearance: string[] | undefined;
      for (const current of pages) {
        await current.setViewportSize({ width, height });
        // The room display has its own sizes and layouts; display-sizing.spec.ts covers it.
        if (new URL(current.url()).pathname === '/display') { await expect(current.locator('.rotation-seat')).toHaveCount(3); continue; }
        const display = false;
        await expect(current.locator('.rotation-seat')).toHaveCount(3);
        await expect(current.locator('.seat-number')).toHaveCount(0);
        await expect(current.locator('.listening-order')).toHaveCount(1);
        await expect(current.locator('main .rotation-list, .host-people, .room-turn-order')).toHaveCount(0);
        {
          await expect(current.locator('.header-inner')).toHaveCSS('height', width < 1100 ? '44px' : '72px');
          const bar = (await current.locator('.header-inner').boundingBox())!;
          const order = (await current.locator('.order-bar').boundingBox())!;
          expect(Math.abs(order.y - bar.y - bar.height)).toBeLessThan(1);
          expect(order.height).toBeLessThanOrEqual(width < 1100 ? 56 : 104);
        }
        await expect(current.locator('.listening-order details, .listening-order summary')).toHaveCount(0);
        await expect(current.locator('.rotation-list')).toBeVisible();
        await expect(current.getByRole('list', { name: 'Participant rotation' }).getByRole('listitem')).toHaveCount(3);
        expect(await current.locator('.rotation-seat').evaluateAll(nodes => nodes.map(node => getComputedStyle(node, '::after').content))).toEqual(['""', '""', 'none']);
        await expect(current.locator('.rotation-list')).toHaveCSS('column-gap', width < 1100 ? '18px' : display ? '19.5px' : '26px');
        await expect(current.getByRole('button', { name: /^(Manage people|Done managing)$/ })).toHaveCount(0);
        await expect(current.locator('.rotation-seat button')).toHaveCount(0);
        await expect(current.locator('.rotation-seat[tabindex="0"]')).toHaveCount(current === page ? 3 : 0);
        await expect(current.locator('.listening-order').getByText('Listening', { exact: true })).toHaveCount(0);
        await expect(current.locator('.rotation-seat.is-current')).toHaveCSS('opacity', '1');
        await expect(current.locator('.rotation-seat.is-next')).toHaveCSS('opacity', '0.85');
        const waiting = current.locator('.rotation-seat:not(.is-current):not(.is-next)');
        await expect(waiting).toHaveCSS('opacity', current === participant ? '1' : '0.55');
        if (current !== participant) {
          await expect(waiting.locator('.seat-state:visible')).toHaveCount(0);
          await expect(waiting.locator('strong')).toHaveCSS('grid-row-start', '1');
        }
        const nameOffsets = await current.locator('.rotation-seat').evaluateAll(rows => rows.map(row =>
          row.querySelector('strong')!.getBoundingClientRect().top - row.getBoundingClientRect().top));
        for (const offset of nameOffsets) expect(offset).toBeCloseTo(nameOffsets[0]!, 2);
         await expect(current.locator('.seat-state')).toHaveCount(0);
        await expect(current.locator('.rotation-seat').first()).toBeInViewport();
        const seat = current.locator('.rotation-seat').first();
        await expect(seat).toHaveCSS('padding-left', width < 1100 ? '4px' : display ? '7.5px' : '6px');
         expect((await seat.boundingBox())!.width).toBeLessThanOrEqual(width < 1100 ? 89.6 : 144);
         const cardBox = (await seat.boundingBox())!; const nameBox = (await seat.locator('strong').boundingBox())!;
         expect(Math.abs(nameBox.y + nameBox.height / 2 - cardBox.y - cardBox.height / 2)).toBeLessThan(1);
        if (width < 1100) {
          await expect(seat.locator('.avatar')).toBeHidden();
          await expect(seat.locator('strong')).toHaveCSS('grid-column-start', '1');
          await expect(current.locator('.rotation-seat').nth(1)).toBeInViewport({ ratio: 1 });
        } else {
          await expect(seat.locator('.avatar')).toHaveCSS('grid-column-start', '1');
          await expect(seat.locator('strong')).toHaveCSS('grid-column-start', '2');
          const avatar = (await seat.locator('.avatar').boundingBox())!;
          const name = (await seat.locator('strong').boundingBox())!;
          expect(avatar.x + avatar.width).toBeLessThanOrEqual(name.x);
        }
        const style = await current.locator('.rotation-seat').first().evaluate(node => {
          const style = getComputedStyle(node); return [style.height, style.paddingTop, style.paddingBottom, style.paddingLeft, style.backgroundColor, style.borderRadius, style.fontFamily];
        });
        if (width < 1100 && current === participant) {
          expect(style.slice(0, 3)).toEqual(['40px', '2px', '2px']);
          expect(style.slice(3)).toEqual(appearance!.slice(3));
        } else if (!display) { if (appearance) expect(style).toEqual(appearance); else appearance = style; }
        await expect(current.locator('.rotation-seat strong')).toHaveText(['First', 'Second', 'My seat']);
        expect(await current.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await current.getByRole('button', { name: 'Menu', exact: true }).click();
        await expect(current.getByRole('navigation', { name: 'Primary navigation' })).toBeVisible();
        const link = current.locator('.primary-links a').first();
        expect(await link.evaluate(node => { const r = node.getBoundingClientRect(); return node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); })).toBe(true);
        await current.keyboard.press('Escape');
        if (height === 900 && (width === 390 || width === 1440)) await current.screenshot({ path: `test-results/listening-order-${width}-${new URL(current.url()).pathname.replaceAll('/', '-') || 'home'}.png`, fullPage: true });
      }
    }
    await expect(participant.locator('.rotation-seat.is-you strong')).toHaveText('My seat');
    await expect(participant.locator('.rotation-seat.is-you')).toHaveAttribute('aria-label', 'My seat, you');
    for (const current of pages.slice(0, -1)) await expect(current.locator('.rotation-seat.is-you')).toHaveCount(0);
    const state = isolatedApp.engine.view({ kind: 'participant', credential: first });
    await expectCurrentTurn(pages, false);
    await isolatedApp.connect(); await isolatedApp.engine.play(first, state.turnId!, null, (await isolatedApp.trackFor(first)).id);
    const playing = isolatedApp.engine.view({ kind: 'participant', credential: first });
    await expectCurrentTurn(pages, true);
    await isolatedApp.engine.reveal(first, playing.turnId!, playing.ownPlayback!.id);
    isolatedApp.engine.emit('change', 'playback');
    await expect(page.locator('.host-live')).toBeVisible();
    await expectCurrentTurn(pages, true);
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await page.locator('.listening-order').screenshot({ path: `test-results/listening-order-playing-${width}.png` });
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expectCurrentTurn([page], true);
    await expect(page.locator('.order-trace')).toHaveAttribute('data-reactive', 'false');
    await expect(page.locator('.rotation-seat.is-current')).toHaveAttribute('aria-current', 'step');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expectCurrentTurn([page], true);
    await guest.setOffline(true);
    for (const current of pages.slice(1, -1)) await expect(current.locator('.order-status')).toHaveText('Offline');
    await expectCurrentTurn(pages.slice(1, -1), false);
    await guest.setOffline(false); await expectCurrentTurn(pages, true);
    Object.defineProperty(isolatedApp.engine.adapter, 'connected', { configurable: true, value: false }); isolatedApp.engine.emit('change', 'output');
    await expectCurrentTurn(pages, false);
    Reflect.deleteProperty(isolatedApp.engine.adapter, 'connected'); isolatedApp.engine.emit('change', 'output');
    await expectCurrentTurn(pages, true);
    await isolatedApp.engine.control(first, playing.turnId!, playing.ownPlayback!.id, 'pause');
    await expectCurrentTurn(pages, false);
    await isolatedApp.engine.control(first, playing.turnId!, playing.ownPlayback!.id, 'resume');
    await expectCurrentTurn(pages, true);
    await isolatedApp.engine.control(first, playing.turnId!, playing.ownPlayback!.id, 'stop');
    await expectCurrentTurn(pages, false);
    await isolatedApp.engine.advance(state.turnId!, first);
    for (const current of pages) await expect(current.locator('.rotation-seat.is-current strong')).toHaveText('Second');
    for (const current of pages) {
      await expect(current.locator('.rotation-seat.is-current')).toHaveCSS('opacity', '1');
      await expect(current.locator('.rotation-seat.is-next')).toHaveCSS('opacity', '0.85');
      await expect(current.locator('.rotation-seat:not(.is-current):not(.is-next)')).toHaveCSS('opacity', '0.55');
      await expect(current.locator('.rotation-seat:not(.is-current):not(.is-next) .seat-state:visible')).toHaveCount(0);
    }
    await expectCurrentTurn(pages, false);
    await expect(participant.locator('.rotation-seat.is-you')).toHaveAttribute('aria-label', 'My seat, up next, you');
    await guest.setOffline(true);
    for (const current of pages.slice(1, -1)) await expect(current.locator('.order-status')).toHaveText('Offline');
    await guest.setOffline(false);
    for (const current of pages.slice(1, -1)) await expect(current.locator('.order-status')).toBeEmpty();
  } finally { await guest.close(); await member.close(); }
});

test('centered card names and avatars stay in their slots as turns change', async ({ page, browser, isolatedApp }) => {
  await isolatedApp.join('First'); await isolatedApp.join('Second');
  const member = await browser.newContext({ baseURL: isolatedApp.origin });
  try {
    await member.request.post('/api/participant/join', { headers: { Origin: isolatedApp.origin }, data: { pin: '1234', nickname: 'My seat' } });
    const participant = await member.newPage();
    await page.goto('/host'); await participant.goto('/participant');
    const pages = [page, participant];
    const layout = (current: Page) => current.locator('.rotation-seat').evaluateAll(rows => rows.map(row => {
      const card = row.getBoundingClientRect();
      const box = (selector: string) => {
        const element = row.querySelector(selector); if (!element || !element.getClientRects().length) return null;
        const rect = element.getBoundingClientRect();
        return { x: rect.x - card.x, y: rect.y - card.y, width: rect.width, height: rect.height };
      };
      return { id: row.getAttribute('data-person-id'), width: card.width, height: card.height,
        name: box('strong'), avatar: box('.avatar') };
    }));
    for (const width of [1440, 390, 320]) {
      for (const current of pages) {
        await current.setViewportSize({ width, height: 900 });
        await expect(current.locator('.rotation-seat')).toHaveCount(3);
        for (const card of await current.locator('.rotation-seat').all()) {
          const box = (await card.boundingBox())!;
          if (width < 1100) {
             expect(box.width).toBeLessThanOrEqual(89.6);
            expect(box.height).toBe(40);
            await expect(card.locator('strong')).toHaveCSS('text-align', 'center');
             await expect(card.locator('.seat-state')).toHaveCount(0);
            await expect(card).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
            await expect(card).not.toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
          } else {
             expect(box.width).toBe(144);
            await expect(card.locator('strong')).toHaveCSS('text-align', 'start');
          }
        }
        expect(await current.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        const waiting = current.locator('.rotation-seat:not(.is-current):not(.is-next)');
        await expect(waiting).toHaveCSS('background-color', 'rgb(24, 37, 27)');
        await expect(waiting).toHaveCSS('opacity', '0.55');
      }
      const before = await Promise.all(pages.map(layout));
      for (let turn = 0; turn < 3; turn++) {
        await isolatedApp.engine.advance(isolatedApp.engine.view({ kind: 'host' }).turnId!);
        for (const [index, current] of pages.entries()) {
          await expect(current.locator('.rotation-seat.is-current strong')).toHaveText(isolatedApp.engine.view({ kind: 'host' }).current!.nickname);
          const after = await layout(current);
          if (width < 1100) {
            expect(after.map(({ id, ...slot }) => slot)).toEqual(before[index]!.map(({ id, ...slot }) => slot));
            await expect(current.locator('.rotation-seat').first()).toHaveClass(/is-current/);
            await expect(current.locator('.rotation-seat').nth(1)).toHaveClass(/is-next/);
          } else expect(after).toEqual(before[index]);
        }
      }
    }
  } finally { await member.close(); }
});

test('mobile keeps Now and Next in the first slots across turns, scrolling and resizing without changing desktop or saving an order', async ({ page, context, isolatedApp }) => {
  await page.request.post('/api/participant/join', { headers: { Origin: isolatedApp.origin }, data: { pin: '1234', nickname: 'First' } });
  for (const name of ['Second', 'Third', 'Fourth', 'Fifth']) await isolatedApp.join(name);
  const saved = isolatedApp.engine.view({ kind: 'host' }).rotation!;
  await isolatedApp.engine.advance(isolatedApp.engine.view({ kind: 'host' }).turnId!);
  await isolatedApp.engine.advance(isolatedApp.engine.view({ kind: 'host' }).turnId!);
  const desktop = await context.newPage(); await desktop.setViewportSize({ width: 1440, height: 900 }); await desktop.goto('/host');
  const writes: string[] = []; page.on('request', request => { if (request.method() === 'POST') writes.push(request.url()); });
  const names = page.locator('.rotation-seat strong'); const list = page.locator('.rotation-list');
  const assertOrder = async () => {
    const state = isolatedApp.engine.view({ kind: 'host' });
    const index = saved.findIndex(person => person.id === state.current!.id);
    await expect(names).toHaveText([...saved.slice(index), ...saved.slice(0, index)].map(person => person.nickname));
    await expect(page.locator('.rotation-seat').first()).toHaveClass(/is-current/);
    await expect(page.locator('.rotation-seat').nth(1)).toHaveClass(/is-next/);
    await expect(page.locator('.rotation-seat').first()).toBeInViewport({ ratio: 1 });
    await expect(page.locator('.rotation-seat').nth(1)).toBeInViewport({ ratio: 1 });
    await expect(list).toHaveJSProperty('scrollLeft', 0);
    await expect(desktop.locator('.rotation-seat strong')).toHaveText(saved.map(person => person.nickname));
    expect(state.rotation).toEqual(saved);
  };
  for (const path of ['/participant', '/host', '/', '/join', '/display', '/host/settings']) {
    await page.setViewportSize({ width: 390, height: 844 }); await page.goto(path);
    await assertOrder();
    await list.evaluate(node => { node.scrollLeft = 120; });
    isolatedApp.engine.emit('change');
    await expect(list).toHaveJSProperty('scrollLeft', 120);
    await isolatedApp.engine.advance(isolatedApp.engine.view({ kind: 'host' }).turnId!);
    await assertOrder();
    await page.setViewportSize({ width: 1100, height: 844 });
    if (path === '/display') await assertOrder();
    else await expect(names).toHaveText(saved.map(person => person.nickname));
    await page.setViewportSize({ width: 1099, height: 844 });
    await assertOrder();
    await page.setViewportSize({ width: 320, height: 700 });
    await assertOrder();
  }
  expect(writes.filter(url => !url.endsWith('/api/participant/preparations/init'))).toEqual([]);
});

test('the spectrum follows the actual rounded card with bounded inward needles at desktop and mobile sizes', async ({ page, isolatedApp }) => {
  const credential = await isolatedApp.join('Magnus'); await isolatedApp.join('Sam');
  await page.emulateMedia({ reducedMotion: 'no-preference' }); await page.goto('/host'); await expectCurrentTurn([page], false);
  await isolatedApp.connect(); await isolatedApp.engine.play(credential, isolatedApp.engine.view({ kind: 'host' }).turnId!, null, (await isolatedApp.trackFor(credential)).id);
  await expectCurrentTurn([page], true);
  const seat = page.locator('.rotation-seat.is-current');
  await expect(page.locator('.order-trace')).toHaveCount(1);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => seat.locator('.order-spectrum-bar').count()).toBeGreaterThan(30);
    const bounds = await seat.boundingBox();
    const geometry = await seat.evaluate(node => {
      const box = node.getBoundingClientRect(); const outline = node.querySelector<SVGRectElement>('.order-spectrum-outline')!;
      const rect = outline.getBBox(); const matrix = outline.getScreenCTM()!;
      const first = new DOMPoint(rect.x, rect.y).matrixTransform(matrix);
      const last = new DOMPoint(rect.x + rect.width, rect.y + rect.height).matrixTransform(matrix);
      const bars = [...node.querySelectorAll<SVGLineElement>('.order-spectrum-bar')];
      return { edges: [first.x - box.left, first.y - box.top, box.right - last.x, box.bottom - last.y],
        radius: Number(outline.getAttribute('rx')), cardRadius: parseFloat(getComputedStyle(node).borderTopLeftRadius),
        inward: Math.max(...bars.map(bar => bar.y2.baseVal.value)), outward: Math.max(0, ...bars.map(bar => -bar.y1.baseVal.value)) };
    });
    for (const edge of geometry.edges) expect(edge).toBeCloseTo(.5, 1);
    expect(geometry.radius).toBeCloseTo(geometry.cardRadius - .5, 1);
    expect(geometry.inward).toBe(width < 1100 ? 10.5 : 19.5); expect(geometry.outward).toBe(0);
    await expect(seat.locator('.order-trace')).toHaveCSS('overflow', 'hidden');
    await expect(seat.locator('.order-spectrum-bar').first()).toHaveCSS('stroke-width', '1.6px');
    await expect(seat.locator('.order-spectrum-bar').first()).toHaveCSS('stroke-linecap', 'butt');
    await expect(seat.locator('.order-spectrum-bar').first()).toHaveCSS('opacity', '0.05');
    await expect(seat.locator('.order-spectrum-bar').first()).toHaveCSS('animation-name', 'none');
    await seat.screenshot({ path: `test-results/order-spectrum-${width}.png` });
    expect(await seat.boundingBox()).toEqual(bounds);
  }
});

test('order feed exposes names, placement and playback status without song details even after reveal', async ({ isolatedApp }) => {
  const credential = await isolatedApp.join('Listener');
  let view = isolatedApp.engine.view({ kind: 'participant', credential });
  await isolatedApp.connect(); await isolatedApp.engine.play(credential, view.turnId!, null, (await isolatedApp.trackFor(credential)).id);
  view = isolatedApp.engine.view({ kind: 'participant', credential });
  await isolatedApp.engine.reveal(credential, view.turnId!, view.ownPlayback!.id);
  const controller = new AbortController();
  try {
    const response = await fetch(isolatedApp.origin + '/api/listening-order/events', { signal: controller.signal });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader(); let frame = '';
    while (!frame.includes('\n\n')) frame += new TextDecoder().decode((await reader.read()).value);
    const snapshot = JSON.parse(frame.split('\n').find(line => line.startsWith('data: '))!.slice(6));
    expect(Object.keys(snapshot).sort()).toEqual(['current', 'next', 'playbackStatus', 'revision', 'roomId', 'rotation']);
    expect(snapshot.playbackStatus).toBe('playing');
    expect(snapshot.rotation).toEqual([{ id: view.me!.id, nickname: 'Listener' }]);
    expect(Object.keys(snapshot.current).sort()).toEqual(['id', 'nickname']);
    expect(frame).not.toContain('Real catalogue fixture'); expect(frame).not.toContain(credential);
  } finally { controller.abort(); }
});

test('the visible bar preserves focus and horizontal scroll through updates and keeps host management in the shared list', async ({ page, isolatedApp }) => {
  for (let index = 0; index < 20; index++) await isolatedApp.join(`Listener ${index}`);
  await page.setViewportSize({ width: 320, height: 568 }); await page.goto('/host');
  await expect(page.locator('.rotation-seat')).toHaveCount(20);
  const list = page.locator('.rotation-list'); await list.focus();
  await list.evaluate(node => { node.scrollLeft = 400; (window as any).orderList = node; (window as any).firstSeat = node.firstElementChild; });
  isolatedApp.engine.emit('change');
  await expect(list).toBeFocused(); await expect(list).toHaveJSProperty('scrollLeft', 400);
  expect(await list.evaluate(node => node === (window as any).orderList && node.firstElementChild === (window as any).firstSeat)).toBe(true);
  const controls = page.locator('.rotation-seat').nth(1);
  await controls.scrollIntoViewIfNeeded();
  await expect(controls).toBeInViewport({ ratio: 1 });
  const seatBox = (await controls.boundingBox())!;
  expect(seatBox.height).toBeLessThanOrEqual(44);
  await expect(controls.getByRole('button')).toHaveCount(0);
  const workspace = await page.locator('.host-page').boundingBox();
  const header = await page.locator('.app-header').boundingBox();
  await controls.focus(); await expect(page.locator('.order-help')).toHaveCSS('clip', 'rect(0px, 0px, 0px, 0px)');
  expect(await page.locator('.host-page').boundingBox()).toEqual(workspace);
  await page.keyboard.press('Space'); await page.keyboard.press('ArrowLeft'); await page.keyboard.press('Enter');
  const moved = page.locator('.rotation-seat').filter({ has: page.getByText('Listener 1', { exact: true }) });
  await expect(moved).toBeFocused();
  await expect(page.locator('.rotation-seat strong').first()).toHaveText('Listener 0');
  expect(isolatedApp.engine.view({ kind: 'host' }).rotation![0]!.nickname).toBe('Listener 1');
  await expect(page.locator('.rotation-seat')).toHaveCount(20);
  await expect(list).toBeVisible();
  await expect(page.locator('.order-announcement')).toContainText('Moved Listener 1');
  await expect(page.locator('.order-announcement')).toHaveCSS('clip', 'rect(0px, 0px, 0px, 0px)');
  expect(await page.locator('.app-header').boundingBox()).toEqual(header);
  await expect(page.locator('.rotation-seat button')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^(Manage people|Done managing)$/ })).toHaveCount(0);
  expect((await page.locator('.order-bar').boundingBox())!.height).toBeLessThanOrEqual(56);
});
