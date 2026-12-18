import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { Element } from './fixtures/dom.js';
import { OnlinePanel } from '../web/online-panel.js';
import { SettingsSections } from '../web/settings-sections.js';
import { UserSettingsPanel } from '../web/user-pin.js';

const base = '/api/hassio_ingress/test';
const initial = { available: true, enabled: false, status: 'disabled', revision: 0, message: 'Invitations off' };
const login = { ...initial, enabled: true, status: 'login', revision: 1, message: 'Sign in', approvalUrl: 'https://login.tailscale.com/a/test' };
function fixture(t: TestContext, ingress = true) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const document = Object.assign(new EventTarget(), {
    hidden: false, createElement: (tag: string) => new Element(tag),
    querySelector: (selector: string) => ingress && selector === 'meta[name="doom-room-base"]' ? { content: base } : null,
  });
  const streams = new Set<Source>();
  class Source extends EventTarget {
    constructor(readonly url: string) { super(); streams.add(this); }
    close() { streams.delete(this); }
  }
  const calls: { path: string; method: string; signal?: AbortSignal | null; body?: unknown }[] = [];
  let reply = async () => Response.json(initial);
  const globals = { document, window: new EventTarget(), location: { hash: '', pathname: '/host/settings', search: '' },
    history: { pushState() {} }, navigator: { onLine: true }, EventSource: Source,
    fetch: async (path: string, options: RequestInit) => {
      if (path === `${base}/api/host/users`) return Response.json({ users: [] });
      calls.push({ path, method: options.method ?? 'GET', signal: options.signal, body: options.body && JSON.parse(String(options.body)) });
      return reply();
    } };
  const lifecycle = new AbortController();
  const restore: (() => void)[] = [];
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    restore.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key));
  }
  t.after(() => { lifecycle.abort(); for (const undo of restore) undo(); });
  function tab() {
    const panel = new OnlinePanel(lifecycle.signal);
    const users = new UserSettingsPanel(lifecycle.signal);
    const sections = new SettingsSections(lifecycle.signal, section => {
      users.setActive(section === 'users'); panel.setActive(section === 'access');
    });
    const root = panel.element as unknown as Element;
    return { sections, root, find: (text: string) => root.childNodes.find(node => node.textContent === text) };
  }
  return { tab, calls, streams, lifecycle, respond: (next: typeof reply) => { reply = next; },
    hide: (hidden: boolean) => { document.hidden = hidden; document.dispatchEvent(new Event('visibilitychange')); } };
}

test('the original and MA return tabs leave connections free for Ingress invitation setup', async t => {
  const f = fixture(t); const original = f.tab(); const returned = f.tab();
  original.sections.initialize(false); returned.sections.initialize(true, true);
  // Both tabs already have a listening-order stream and an integration stream.
  assert.equal(f.streams.size, 0); assert.equal(f.calls.length, 0);
  original.sections.show('users');
  assert.deepEqual([...f.streams].map(s => s.url), [`${base}/api/host/users/events`]);
  f.hide(true); assert.equal(f.streams.size, 0);
  f.hide(false); assert.equal(f.streams.size, 1);
  original.sections.show('access'); await setImmediate();
  assert.equal(f.streams.size, 0); assert.equal(f.calls[0]?.path, `${base}/api/host/online`);
  const enable = original.find('Enable online invitations')!;
  assert.equal(enable.disabled, false);
  f.respond(async () => Response.json(login));
  enable.click(); await setImmediate();
  assert.deepEqual(f.calls[1]?.body, { action: 'enable', revision: 0 });
  assert.equal(original.find('Sign in to Tailscale')?.getAttribute('href'), login.approvalUrl);
  f.hide(true); t.mock.timers.tick(20_000); assert.equal(f.calls.length, 2);
  f.hide(false); await setImmediate(); assert.equal(f.calls.length, 3);
  original.sections.show('users'); f.lifecycle.abort();
  t.mock.timers.tick(20_000); assert.equal(f.calls.length, 3); assert.equal(f.streams.size, 0);
});

test('failed status refreshes offer a read-only retry and recover without a stale Enable or repeated write', async t => {
  const f = fixture(t); const tab = f.tab(); tab.sections.show('access'); await setImmediate();
  assert.ok(tab.find('Enable online invitations'));
  f.respond(async () => { throw new DOMException('Timeout', 'TimeoutError'); });
  t.mock.timers.tick(5000); await setImmediate();
  assert.match(tab.root.querySelector('.error')!.textContent, /extra Doom Room tabs/);
  assert.equal(tab.find('Enable online invitations'), undefined);
  f.respond(async () => Response.json(initial));
  tab.find('Retry status')!.click(); await setImmediate();
  assert.equal(tab.root.querySelector('.error'), null);
  f.respond(async () => { throw new Error('Lost acknowledgement'); });
  tab.find('Enable online invitations')!.click(); await setImmediate();
  assert.equal(tab.find('Enable online invitations'), undefined);
  f.respond(async () => Response.json(login));
  tab.find('Retry status')!.click(); await setImmediate();
  assert.ok(tab.find('Sign in to Tailscale'));
  assert.deepEqual(f.calls.map(call => call.method), ['GET', 'GET', 'GET', 'POST', 'GET']);
});

test('a refresh started before Enable cannot undo the sign-in step, and hiding Settings leaves the write alone', async t => {
  const f = fixture(t); const tab = f.tab(); tab.sections.show('access'); await setImmediate();
  let stale!: (response: Response) => void; let saved!: (response: Response) => void;
  f.respond(() => new Promise(resolve => { stale = resolve; }));
  t.mock.timers.tick(5000);
  f.respond(() => new Promise(resolve => { saved = resolve; }));
  tab.find('Enable online invitations')!.click();
  assert.equal(f.calls[1]!.signal?.aborted, true);
  f.hide(true); assert.equal(f.calls[2]!.signal?.aborted, false);
  f.hide(false); saved(Response.json(login)); await setImmediate();
  stale(Response.json(initial)); await setImmediate();
  assert.ok(tab.find('Sign in to Tailscale'));
  assert.deepEqual(f.calls.map(call => call.method), ['GET', 'GET', 'POST']);
});

test('leaving Access cancels pending reads and stale results cannot replace an Ingress denial', async t => {
  const f = fixture(t); const tab = f.tab();
  let finish!: (response: Response) => void;
  f.respond(() => new Promise(resolve => { finish = resolve; }));
  tab.sections.show('access'); tab.sections.show('playback');
  assert.equal(f.calls[0]!.signal?.aborted, true);
  f.respond(async () => new Response('Forbidden', { status: 403 }));
  tab.sections.show('access'); await setImmediate();
  finish(Response.json(login)); await setImmediate();
  assert.match(tab.root.querySelector('.error')!.textContent, /Home Assistant denied access/);
  assert.equal(tab.find('Sign in to Tailscale'), undefined);
});

test('direct LAN settings never request invitation controls', async t => {
  const f = fixture(t, false); const tab = f.tab(); tab.sections.show('access'); await setImmediate();
  assert.equal(f.calls.length, 0); assert.equal(tab.root.querySelector('button'), null);
});
