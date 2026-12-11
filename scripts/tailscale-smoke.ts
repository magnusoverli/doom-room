import { docker, image } from './container-fixture.js';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

// Real pinned binaries, as the same non-root user as the app. No login, public tunnel,
// host privileges or external network is needed for this packaging contract.
const name = `doom-room-tailscale-smoke-${randomUUID()}`;
const dockerfile = await readFile(new URL('../Dockerfile', import.meta.url), 'utf8');
const pinnedVersion = /^FROM tailscale\/tailscale:v(\d+\.\d+\.\d+)@sha256:/m.exec(dockerfile)?.[1];
assert.ok(pinnedVersion, 'Expected a pinned Tailscale release in the Dockerfile');
try {
console.log(await docker('run', '--rm', '--name', name, '--network=none', '--user=node', '--entrypoint=node', image, '--input-type=module', '-e', `
  import assert from 'node:assert/strict';
  import { execFileSync } from 'node:child_process';
  import { mkdtemp, readFile } from 'node:fs/promises';
  import { setTimeout } from 'node:timers/promises';
  import { TailscaleConnector } from './dist/server/tailscale.js';
  assert.notEqual(process.getuid(), 0);
  assert.equal(execFileSync('/usr/local/bin/tailscale', ['version'], { encoding: 'utf8' }).split('\\n')[0], ${JSON.stringify(pinnedVersion)});
  assert.match(await readFile('./licenses/tailscale.txt', 'utf8'), /BSD 3-Clause/);
  const dir = await mkdtemp('/tmp/doom-room-tailscale-');
  const connector = new TailscaleConnector(dir, dir + '/run');
  try {
    await connector.start(); let status;
    for (let i = 0; i < 40; i++) {
      try { status = await connector.status(); break; } catch { await setTimeout(250); }
    }
    assert.ok(status, 'Non-root userspace daemon must start');
    assert.equal(status.TUN, false);
    assert.ok(['NoState', 'NeedsLogin', 'Stopped'].includes(status.BackendState));
  } finally { await connector.stop(); }
  await assert.rejects(connector.status());
  console.log('Bundled Tailscale userspace daemon, private socket and shutdown verified.');
`));
} finally { await docker('rm', '--force', name).catch(() => {}); }
