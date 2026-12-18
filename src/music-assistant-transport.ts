import { randomUUID } from 'node:crypto';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { performance } from 'node:perf_hooks';
import { AppError } from './model.js';
import { operationSignal, remaining, requestPriority, stage, timing } from './operation.js';
import { bareHostname, musicAssistantUrl, lookupAll, resolveLanAddresses } from './lan-network.js';
import { UpstreamError, type UpstreamFailure } from './upstream-error.js';
export { musicAssistantUrl, maToken, isAllowedAddress } from './lan-network.js';

export type ArtworkData = { body: Buffer; contentType: string };
export type ArtworkSize = 160 | 512 | 1024;
export const listingCommands = new Set(['music/search', 'music/artists/artist_albums', 'music/artists/discography', 'music/albums/album_tracks']);
type Path = '/info' | '/api-docs' | '/api' | `/imageproxy/${string}`;


/** Network policy only: pinned LAN DNS, bounded responses/deadlines and sanitized failures. */
export class MusicAssistantTransport {
  private agents = new Map<string, HttpAgent>();
  private closed = false;
  constructor(private origin: string, private token: string, private timeoutMs = 8000,
    private resolveHost = lookupAll, private playbackTimeoutMs = 20_000) {}

  close() { this.closed = true; for (const agent of this.agents.values()) agent.destroy(); this.agents.clear(); }

  private agent(protocol: string, lane: string) {
    const key = `${protocol}:${lane}`;
    let agent = this.agents.get(key);
    if (!agent) {
      const Agent = protocol === 'https:' ? HttpsAgent : HttpAgent;
      agent = new Agent({ keepAlive: true, maxSockets: lane === 'resolution' ? 2 : lane === 'bulk' ? 3 : 4, maxTotalSockets: 8, maxFreeSockets: 2, timeout: 30_000 });
      const getName = agent.getName.bind(agent);
      // Include every validated address in the pool key. A DNS change cannot reuse
      // a socket to an old address, and the pinned lookup retains IPv4/IPv6 fallback.
      agent.getName = options => `${getName(options)}:${(options as { pinnedAddresses?: string }).pinnedAddresses ?? ''}`;
      this.agents.set(key, agent);
    }
    return agent;
  }

  async read(path: Path, command?: string, args = {}, binary = false): Promise<unknown> {
    return stage(command ?? (binary ? 'artwork' : path), () => this.request(path, command, args, binary));
  }

  private async request(path: Path, command: string | undefined, args: object, binary: boolean): Promise<unknown> {
    if (this.closed) throw new UpstreamError('closed', 503, 'Music Assistant connection was closed. Refresh before trying again.');
    const start = performance.now();
    // MA awaits provider/player startup inside Play/Resume. Reads retain a shorter budget.
    const timeout = command === 'player_queues/play_media' || command === 'player_queues/resume' || command === 'player_queues/transfer' ? this.playbackTimeoutMs
      // Imports expect to wait their turn behind Music Assistant's per-service request limits.
      : requestPriority() === 'bulk' ? Math.max(this.timeoutMs, 30_000)
      : command === 'music/search' ? Math.max(this.timeoutMs, 12_000) : this.timeoutMs;
    const deadline = start + remaining(timeout);
    const url = new URL(path, musicAssistantUrl.parse(this.origin));
    const hostname = bareHostname(url.hostname);
    let addresses: { address: string; family: number }[];
    try {
      addresses = await resolveLanAddresses(hostname, deadline - performance.now(), this.resolveHost, operationSignal());
    } catch (error) {
      if (error instanceof AppError && [502, 504].includes(error.status)) throw new UpstreamError(error.status === 504 ? 'timeout' : 'connection', error.status, error.message);
      throw error;
    } finally { timing('dns', start); }
    if (this.closed) throw new UpstreamError('closed', 503, 'Music Assistant connection was closed. Refresh before trying again.');
    const timeLeft = Math.min(remaining(timeout), deadline - performance.now());
    if (timeLeft <= 0) throw new UpstreamError('timeout', 504, 'Music Assistant did not respond in time. Check LAN connectivity.');
    const target = addresses[0]!;
    const payload = command ? JSON.stringify({ message_id: randomUUID(), command, args }) : undefined;
    return new Promise((resolve, reject) => {
      const fail = (kind: UpstreamFailure, status: number, message: string) => reject(new UpstreamError(kind, status, message));
      const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
        signal: operationSignal(),
        method: command ? 'POST' : 'GET', agent: this.agent(url.protocol, binary ? 'artwork' : command?.startsWith('music/')
          ? requestPriority() === 'playback' ? 'resolution' : requestPriority() === 'bulk' ? 'bulk' : 'catalogue' : path === '/api-docs' ? 'catalogue' : 'control'),
        ...{ pinnedAddresses: addresses.map(a => `${a.family}:${a.address}`).sort().join(',') },
        // A checked DNS result is used by the socket, preventing a second/rebound lookup.
        lookup: (_hostname, options, callback) => options.all ? callback(null, addresses) : callback(null, target.address, target.family),
        headers: { Accept: binary ? 'image/png,image/jpeg,image/webp' : path === '/api-docs' ? 'text/html' : 'application/json',
          ...(payload || binary ? { Authorization: `Bearer ${this.token}` } : {}),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}) },
      }, response => {
        const status = response.statusCode ?? 500;
        if (status !== 200) {
          response.destroy();
          if (status === 401 || status === 403) fail('authorization', 502, 'Music Assistant rejected the token or its permissions. Replace the token and check again.');
          else if (status >= 300 && status < 400) fail('rejected', 502, 'Music Assistant redirected the request. Use its direct LAN API origin; redirects are not followed.');
          else fail(status >= 500 || status === 429 ? 'unavailable' : 'rejected', 502, 'Music Assistant did not accept the request. Check the connection in Settings and confirm version compatibility.');
          return;
        }
        const maxBytes = (command && listingCommands.has(command) ? 32 : 2) * 1024 * 1024;
        const chunks: Buffer[] = []; let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) { response.destroy(); fail('unsupported-response', 502, 'Music Assistant returned an oversized response.'); }
          else chunks.push(chunk);
        });
        response.on('error', () => fail('connection', 502, 'Music Assistant connection was interrupted. Check the address and try again.'));
        response.on('end', () => {
          if (path === '/api-docs') { resolve(true); return; }
          const body = Buffer.concat(chunks);
          if (binary) {
            let contentType = '';
            if (body.length >= 24 && body.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && body.readUInt32BE(16) <= 4096 && body.readUInt32BE(20) <= 4096) contentType = 'image/png';
            else if (body.length > 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) contentType = 'image/jpeg';
            else if (body.length > 12 && body.toString('ascii', 0, 4) === 'RIFF' && body.toString('ascii', 8, 12) === 'WEBP') contentType = 'image/webp';
            if (!contentType) { fail('unsupported-response', 502, 'Artwork is unavailable or not a supported raster image.'); return; }
            resolve({ body, contentType } satisfies ArtworkData); return;
          }
          try { resolve(JSON.parse(body.toString('utf8'))); }
          catch { fail('unsupported-response', 502, 'Music Assistant returned an unsupported response. Check for app updates; if the problem persists, report the app and Music Assistant versions.'); }
        });
      });
      // Absolute request deadline, including the response body; activity cannot extend it.
      const timer = setTimeout(() => { request.destroy(); fail('timeout', 504, 'Music Assistant did not respond in time. Check LAN connectivity.'); }, timeLeft);
      timer.unref(); request.on('close', () => clearTimeout(timer));
      request.on('socket', socket => {
        timing(request.reusedSocket ? 'connection-reused' : 'socket-wait', start);
        if (socket.connecting) {
          socket.once('connect', () => timing('connect', start));
          if (url.protocol === 'https:') socket.once('secureConnect', () => timing('tls', start));
        }
      });
      request.on('error', () => operationSignal()?.aborted ? reject(new AppError(499, 'Request cancelled.'))
        : fail('connection', 502, 'Cannot connect to Music Assistant. Check its LAN URL and trusted TLS certificate.'));
      if (payload) request.write(payload); request.end();
    });
  }
}
