import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:http';
import { Engine } from '../src/engine.js';
import { FileStore } from '../src/store.js';
import { FakePlayback } from './fixtures/fake-playback.js';
import { createApp } from '../src/http.js';
import type { Config } from '../src/config.js';
import type { View } from '../src/model.js';

test('HTTP cookies, input validation, role privacy, and filtered/revocable event streams', async t => {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const config: Config = { port, listenHost: '127.0.0.1', guestUrl: base,
    dataDir: await mkdtemp('/tmp/opencode/doom-room-http-') };
  const adapter = new FakePlayback(3600); const engine = new Engine(new FileStore(config.dataDir), adapter, config.guestUrl);
  await engine.init();
  const { app, close } = createApp(engine, config, 'web');
  server.on('request', app);
  t.after(() => { close(); adapter.close(); server.closeAllConnections(); server.close(); });
  const request = (path: string, data?: unknown, credential = '', origin = config.guestUrl) => fetch(`${base}${path}`, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { ...(data === undefined ? {} : { Origin: origin, 'Content-Type': 'application/json' }), ...(credential ? { Cookie: credential } : {}) },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const json = async (path: string, data?: unknown, credential = '') => {
    const response = await request(path, data, credential); assert.equal(response.status, 200); return response.json() as Promise<View>;
  };
  assert.equal((await request('/api/host/create', {}, '', 'https://evil.example')).status, 403);
  assert.equal((await request('/api/participant/join', { unexpected: 'field' })).status, 400);
  assert.deepEqual(await (await request('/api/host/playback-settings')).json(), { enabled: true, revision: 0 });
  assert.equal((await request('/api/host/playback-settings', { enabled: false, revision: 0 }, '', 'https://evil.example')).status, 403);
  assert.equal((await request('/api/host/playback-settings', { enabled: 'false', revision: 0 })).status, 400);
  assert.deepEqual(await (await request('/api/host/playback-settings', { enabled: false, revision: 0 })).json(), { enabled: false, revision: 1 });
  assert.equal((await request('/api/host/playback-settings', { enabled: true, revision: 0 })).status, 409);
  assert.equal((await request('/api/host/playback-settings', { enabled: true, revision: 1 })).status, 200);
  assert.deepEqual(await (await request('/api/host/autoplay-settings')).json(), { mode: 'off', revision: 0 });
  assert.equal((await request('/api/host/autoplay-settings', { mode: 'next-participant', revision: 0 }, '', 'https://evil.example')).status, 403);
  for (const input of [{ mode: 'shuffle', revision: 0 }, { mode: true, revision: 0 }, { enabled: true, revision: 0 },
    { mode: 'off', enabled: false, revision: 0 }, { mode: 'off', revision: -1 }]) {
    assert.equal((await request('/api/host/autoplay-settings', input)).status, 400);
  }
  assert.deepEqual(await (await request('/api/host/autoplay-settings', { mode: 'next-participant', revision: 0 })).json(), { mode: 'next-participant', revision: 1 });
  assert.equal((await request('/api/host/autoplay-settings', { mode: 'off', revision: 0 })).status, 409);
  assert.deepEqual(await (await request('/api/host/autoplay-settings', { mode: 'same-participant', revision: 1 })).json(), { mode: 'same-participant', revision: 2 });
  assert.deepEqual(await (await request('/api/host/autoplay-settings', { mode: 'off', revision: 2 })).json(), { mode: 'off', revision: 3 });
  assert.deepEqual(await (await request('/api/host/playback-settings')).json(), { enabled: true, revision: 2 }, 'The two settings are independent.');
  assert.deepEqual(await (await request('/api/host/secret-playback-settings')).json(), { enabled: true, revision: 0 });
  assert.equal((await request('/api/host/secret-playback-settings', { enabled: false, revision: 0 }, '', 'https://evil.example')).status, 403);
  assert.equal((await request('/api/host/secret-playback-settings', { enabled: 'false', revision: 0 })).status, 400);
  assert.deepEqual(await (await request('/api/host/secret-playback-settings', { enabled: false, revision: 0 })).json(), { enabled: false, revision: 1 });
  assert.equal((await request('/api/host/secret-playback-settings', { enabled: true, revision: 0 })).status, 409);
  assert.deepEqual(await (await request('/api/host/secret-playback-settings', { enabled: true, revision: 1 })).json(), { enabled: true, revision: 2 });
  assert.deepEqual(await (await request('/api/host/playback-settings')).json(), { enabled: true, revision: 2 }, 'Secret playback keeps the automatic reveal choice.');
  const host = await json('/api/host/state');
  assert.equal(host.displayUrl, base + '/display'); assert.equal(host.joinUrl, base + '/join');
  const display = await request('/api/display/state'); assert.equal(display.status, 200); assert.equal(display.headers.get('set-cookie'), null);
  const displayCookie = ''; // Fresh displays need no authentication or preexisting cookie.
  for (const nickname of ['', ' ', 'x'.repeat(41), 'bad\x00name']) {
    assert.equal((await request('/api/participant/join', { nickname, pin: '1234' })).status, 400);
  }
  const joinGuest = async (nickname: string) => {
    const response = await request('/api/participant/join', { nickname, pin: '1234' });
    assert.equal(response.status, 200); const cookie = response.headers.get('set-cookie')!;
    assert.match(cookie, /HttpOnly/); assert.match(cookie, /Path=\/api\/participant/);
    const state = await response.json() as View;
    assert.ok(!JSON.stringify(state).includes('credentialHash'));
    return { cookie: cookie.split(';')[0]!, state };
  };
  const alex = await joinGuest('Alex <script>alert(1)</script>'); const sam = await joinGuest('Sam');
  let hostView = await json('/api/host/state');
   assert.equal('phase' in hostView, false); assert.equal(hostView.current?.id, alex.state.me!.id);
  assert.equal('waiting' in hostView, false);
  const turnAction = (action: string) => ({ id: sam.state.me!.id, action, turnId: hostView.turnId, revision: hostView.revision });
  assert.equal((await request('/api/host/turn', turnAction('pause'), '', 'https://evil.example')).status, 403);
  assert.equal((await request('/api/host/turn', turnAction('remove'))).status, 400);
  const pause = turnAction('pause');
  hostView = await json('/api/host/turn', pause);
  assert.equal(hostView.next?.id, alex.state.me!.id);
  assert.equal((await json('/api/participant/state', undefined, sam.cookie)).me?.turnsPaused, true);
  assert.equal((await request('/api/host/turn', pause)).status, 409);
  hostView = await json('/api/host/turn', turnAction('resume'));
  hostView = await json('/api/host/turn', turnAction('give'));
  assert.equal(hostView.current?.id, sam.state.me!.id);
  hostView = await json('/api/host/turn', { ...turnAction('give'), id: alex.state.me!.id });
  for (const path of ['/api/host/admit', '/api/host/start', '/api/host/create', '/api/host/end', '/api/host/invitation', '/api/display/auth']) assert.equal((await request(path, { revision: hostView.revision })).status, 404);
  const turnId = hostView.turnId!;
  // Open event streams before playback: these bytes, not just DOM visibility, must be filtered.
  const controllers: AbortController[] = [];
  const openStream = async (path: string, cookie: string) => {
    const controller = new AbortController(); controllers.push(controller);
    const response = await fetch(`${base}${path}`, { headers: { Cookie: cookie }, signal: controller.signal });
    assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
    const reader = response.body!.getReader(); const decoder = new TextDecoder(); let buffer = '';
    return async () => {
      while (!buffer.includes('\n\n')) {
        const part = await reader.read(); if (part.done) throw new Error('Stream unexpectedly ended.');
        buffer += decoder.decode(part.value, { stream: true });
      }
      const index = buffer.indexOf('\n\n'); const frame = buffer.slice(0, index); buffer = buffer.slice(index + 2);
      return frame;
    };
  };
  t.after(() => { for (const controller of controllers) controller.abort(); });
  const displayEvent = await openStream('/api/display/events', displayCookie);
  const hostEvent = await openStream('/api/host/events', '');
  const samEvent = await openStream('/api/participant/events', sam.cookie);
  const nextState = async (read: () => Promise<string>, matches: (state: View) => boolean) => {
    for (let i = 0; i < 30; i++) {
      const frame = await read(); const state = JSON.parse(frame.split('data: ')[1]!) as View;
      if (matches(state)) return frame;
    }
    throw new Error('The expected stream projection did not arrive.');
  };
  await displayEvent(); await samEvent(); await hostEvent();
  assert.equal((await request('/api/participant/play', { turnId, previousPlaybackId: null, trackId: 'demo:aurora' }, sam.cookie)).status, 403);
  const own = await json('/api/participant/play', { turnId, previousPlaybackId: null, trackId: 'demo:aurora' }, alex.cookie);
  assert.equal(own.ownPlayback!.track.title, 'Northern Lights');
  for (const frame of [await nextState(displayEvent, state => state.progress?.id === own.ownPlayback!.id), await nextState(hostEvent, state => state.hostPlayback?.id === own.ownPlayback!.id), await nextState(samEvent, state => state.revision >= own.revision), JSON.stringify(await json('/api/display/state', undefined, displayCookie))]) {
    for (const sensitive of ['Northern Lights', 'The Paper Satellites', '/demo-cover.svg', 'demo:aurora']) assert.ok(!frame.includes(sensitive));
  }
  const resumed = await json('/api/participant/state', undefined, alex.cookie);
  assert.equal(resumed.me!.id, alex.state.me!.id);
  const playbackId = own.ownPlayback!.id;
  const hostPlaying = await json('/api/host/state');
  assert.equal(hostPlaying.progress?.duration, undefined); assert.equal(hostPlaying.progress?.elapsed, undefined);
  assert.equal((await request('/api/host/stop', { turnId })).status, 400);
  assert.equal((await request('/api/host/stop', { turnId, playbackId, action: 'pause' })).status, 400);
  assert.equal((await request('/api/host/stop', { turnId, playbackId }, '', 'https://evil.example')).status, 403);
  assert.equal((await request('/api/host/stop', { turnId, playbackId: crypto.randomUUID() })).status, 409);
  assert.equal((await request('/api/host/reveal', { turnId, playbackId })).status, 404);
  assert.equal((await request('/api/host/control', { turnId, action: 'pause' })).status, 400);
  assert.equal((await request('/api/host/control', { turnId, playbackId, action: 'stop' })).status, 400);
  assert.equal((await request('/api/host/control', { turnId, playbackId, action: 'reveal' })).status, 400);
  assert.equal((await request('/api/host/control', { turnId, playbackId, action: 'pause' }, '', 'https://evil.example')).status, 403);
  assert.equal((await request('/api/host/control', { turnId, playbackId: crypto.randomUUID(), action: 'pause' })).status, 409);
  const pausedByHost = await json('/api/host/control', { turnId, playbackId, action: 'pause' });
  assert.equal(pausedByHost.hostPlayback?.status, 'paused'); assert.equal(pausedByHost.turnId, turnId);
  assert.equal(pausedByHost.ownPlayback, undefined); assert.ok(!JSON.stringify(pausedByHost).includes('Northern Lights'));
  assert.equal((await json('/api/participant/state', undefined, alex.cookie)).ownPlayback?.status, 'paused');
  assert.equal((await json('/api/host/control', { turnId, playbackId, action: 'resume' })).hostPlayback?.status, 'playing');
  const revealed = await json('/api/participant/reveal', { turnId, playbackId }, alex.cookie);
  assert.ok((await nextState(displayEvent, state => state.revision >= revealed.revision)).includes('Northern Lights'));
  assert.ok(!(await nextState(samEvent, state => state.revision >= revealed.revision)).includes('Northern Lights'));
  const revealedHost = JSON.parse((await nextState(hostEvent, state => state.hostPlayback?.revealed === true)).split('data: ')[1]!) as View;
  assert.equal(revealedHost.progress?.duration, 3600); assert.ok(!JSON.stringify(revealedHost).includes('Northern Lights'));
  const stopped = await json('/api/host/stop', { turnId, playbackId });
  assert.equal(stopped.hostPlayback?.status, 'stopped'); assert.equal(stopped.turnId, turnId);
  assert.equal(stopped.current!.id, own.current!.id); assert.equal(stopped.progress, undefined);
  assert.equal(stopped.ownPlayback, undefined);
  assert.equal((await request('/api/host/control', { turnId, playbackId, action: 'resume' })).status, 409);
  assert.equal((await json('/api/participant/state', undefined, alex.cookie)).ownPlayback?.status, 'stopped');
  const concurrent = await Promise.all([
    request('/api/host/advance', { turnId }), request('/api/participant/finish', { turnId }, alex.cookie),
  ]);
  assert.deepEqual(concurrent.map(r => r.status).sort(), [200, 409]);
  assert.equal((await json('/api/host/state')).current!.nickname, 'Sam');
  const concealed = await nextState(displayEvent, state => state.turnId !== turnId); assert.ok(!concealed.includes('Northern Lights'));
  await nextState(samEvent, state => state.turnId !== turnId);
  assert.equal((await request('/api/participant/reveal', { turnId, playbackId }, alex.cookie)).status, 409);
  hostView = await json('/api/host/state'); await json('/api/host/remove', { id: sam.state.me!.id, revision: hostView.revision });
  assert.match(await samEvent(), /event: revoked/);
  assert.match(await displayEvent(), /event: state/);
  assert.equal((await request('/api/participant/state', undefined, sam.cookie)).status, 401);
  hostView = await json('/api/host/state'); await json('/api/host/remove', { id: alex.state.me!.id, revision: hostView.revision });
  assert.equal((await request('/api/participant/state', undefined, alex.cookie)).status, 401);
  assert.equal((await request('/api/display/state', undefined, displayCookie)).status, 200);
  assert.equal((await request('/api/participant/state')).status, 401);
  const spoofedIngress = await fetch(`${base}/api/display/state`, { headers: { 'X-Ingress-Path': '/host', 'X-Remote-User-Id': 'admin' } });
  assert.equal(spoofedIngress.status, 200);
});
