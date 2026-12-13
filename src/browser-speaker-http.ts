import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import { BrowserSpeakers, requestSpeakerCookie, speakerCookie, speakerPath, speakerRegistration, type SpeakerContext } from './browser-speakers.js';
import { ingressContext } from './ingress.js';
import { publicContext } from './public-listener.js';
import type { OnlineAccess } from './online-access.js';
import { AppError } from './model.js';
import { jsonBody } from './http-utils.js';
import { directHosts, isLoopbackPeer } from './http-guards.js';
import { browserAudioHealth } from './browser-audio-health.js';

export function speakerContext(req: IncomingMessage, kind: SpeakerContext['kind'], guestOrigin: string, port: number, online?: OnlineAccess): SpeakerContext | undefined {
  // Ingress retains room controls, but never registers or relays a browser speaker.
  // This also rejects requests from older pages that still initialize audio.
  if (kind === 'ingress') return;
  if (kind === 'public') {
    const origin = online?.origin;
    if (!origin || !isLoopbackPeer(req) || req.headers.host !== new URL(origin).host) return;
    return { kind, origin, base: '', valid: () => online?.origin === origin };
  }
  const host = req.headers.host;
  if (!directHosts(guestOrigin, port).includes(host ?? '')) return;
  const origin = host === new URL(guestOrigin).host ? guestOrigin : `http://${host}`;
  return { kind, origin, base: '', valid: () => true };
}

export function mountBrowserSpeakers(app: Express, speakers: BrowserSpeakers, guestOrigin: () => string, port: number, online?: OnlineAccess, username: (req: Request) => string | undefined = () => undefined) {
  const context = (req: Request) => {
    const result = speakerContext(req, ingressContext(req) ? 'ingress' : publicContext(req) ? 'public' : 'lan', guestOrigin(), port, online);
    if (!result) throw new AppError(403, 'Browser speaker access is unavailable.');
    return result;
  };
  const id = z.uuid();
  const refreshCookie = (req: Request, res: Response, c: SpeakerContext) => {
    const existing = requestSpeakerCookie(req);
    res.cookie(speakerCookie, /^[A-Za-z0-9_-]{43}$/.test(existing) ? existing : randomBytes(32).toString('base64url'), {
      httpOnly: true, secure: c.origin.startsWith('https:'), sameSite: 'strict', path: `${c.base}/api`, maxAge: 24 * 60 * 60_000,
    });
  };
  app.get(`${speakerPath}/info`, (req, res) => {
    const c = context(req); const info = speakers.info(); refreshCookie(req, res, c);
    res.json(info);
  });
  // Identity-aware requests must sit inside the participant cookie's Path.
  // Retain the old routes for already-open clients; new clients use the scoped routes.
  const participantPath = '/api/participant/browser-speaker';
  app.post(`${participantPath}/telemetry`, jsonBody(z.strictObject({ id, audio: browserAudioHealth }), (input, req, res) => {
    speakers.report(input.id, requestSpeakerCookie(req), context(req), input.audio); res.json({ ok: true });
  }));
  app.post([`${participantPath}/register`, `${speakerPath}/register`], jsonBody(speakerRegistration, (input, req, res) => res.json(speakers.register(input, requestSpeakerCookie(req), context(req), username(req)))));
  app.get([`${participantPath}/session/:id`, `${speakerPath}/session/:id`], (req, res) => {
    const c = context(req); const session = speakers.status(id.parse(req.params.id), requestSpeakerCookie(req), c, username(req));
    refreshCookie(req, res, c); res.json(session);
  });
  app.post(`${speakerPath}/pair`, jsonBody(z.strictObject({ id, token: z.string().max(110) }), async (input, req, res) => {
    res.json(await speakers.pair(input.id, requestSpeakerCookie(req), context(req), input.token));
  }));
  app.post(`${speakerPath}/stop`, jsonBody(z.strictObject({ id }), (input, req, res) => {
    speakers.owned(input.id, requestSpeakerCookie(req), context(req)); speakers.remove(input.id); res.json({ ok: true });
  }));
}
