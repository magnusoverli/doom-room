import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, Writable, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Request, Response } from 'express';
import { z } from 'zod';
import sharp from 'sharp';
import type { ArtworkData, ArtworkSize } from './music-assistant.js';
import { AppError } from './model.js';
import { listDirectory, readPrivateJson, syncDirectory, writePrivateJson } from './store.js';
import { BoundedCache } from './bounded-cache.js';
import { PreparationFileStore, type PreparationStore, type SavedSelection } from './preparations.js';
import { KeyedSerialQueue, WorkQueue } from './serial.js';
import { background } from './operation.js';
import { mediaRange } from './http-utils.js';
import { durability } from './backup.js';
import { analyzeUpload, analysisSchema } from './upload-analysis.js';
import { nativeWork } from './native-work.js';
export { analyzeUpload, type UploadAnalysis } from './upload-analysis.js';

export const uploadExtensions = ['mp3', 'm4a', 'flac', 'wav', 'aif', 'aiff', 'ogg', 'oga', 'opus'] as const;
export const uploadTextSchema = z.object({ title: z.string().trim().min(1).max(1000), artist: z.string().trim().max(1000), album: z.string().trim().max(1000) }).strict()
  .refine(value => Object.values(value).every(text => !/[\x00-\x1f\x7f]/.test(text)), 'Use plain text without control characters.');
const id = z.string().uuid().regex(/^[a-f0-9-]+$/);
const manifestSchema = analysisSchema.extend({ schema: z.literal(1), id, ownerId: id, filename: z.string().min(1).max(1000),
  sha256: z.string().regex(/^[a-f0-9]{64}$/), bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), createdAt: z.number().int().nonnegative(), retained: z.boolean() }).strict();
type Manifest = z.infer<typeof manifestSchema>;
const recordBytes = 32 * 1024;
const maxCoverBytes = 2 * 1024 * 1024;
const stagedOwner = z.object({ id, ownerId: id });
const receivingSchema = z.object({ id, ownerId: id, createdAt: z.number().int().nonnegative() }).strict();
export type UploadPreview = { id: string; filename: string; title: string; artist: string; album: string; duration: number; artwork?: string };
export type UploadSelection = Extract<SavedSelection, { source: 'upload' }>;
type Lease = { assetId: string; origin: string; key: string; active: boolean; observed: boolean; connections: Set<() => void> };

/** Private, immutable media bytes. File size/storage is not quota-limited. Single-process ownership matches the app store. */
export class UploadAssets {
  private directory: string;
  private staging: string;
  private receiving = new Set<string>();
  private queue = new KeyedSerialQueue();
  private leases = new Set<Lease>();
  private closed = false;
  private artworkCache: BoundedCache<ArtworkData>;
  private artworkRequests = new Map<string, Promise<ArtworkData>>();
  private artworkLine = new WorkQueue(256, 2);
  private ownerAllowed: (ownerId: string) => boolean = () => true;
  setOwnerPolicy(policy: (ownerId: string) => boolean) { this.ownerAllowed = policy; }
  private shutdown = new AbortController();
  constructor(private dataDirectory: string, private analyze = analyzeUpload, private now = Date.now,
    private preparations: Pick<PreparationStore, 'load'> = new PreparationFileStore(dataDirectory)) {
    this.directory = join(dataDirectory, 'uploads'); this.staging = join(dataDirectory, 'upload-staging');
    this.artworkCache = new BoundedCache(128, 8 * 1024 * 1024, now);
  }
  private path(assetId: string) { return join(this.directory, id.parse(assetId)); }
  private async serial<T>(assetId: string, work: () => Promise<T>) {
    return this.queue.run(assetId, work);
  }
  private async load(assetId: string, ownerId?: string): Promise<Manifest> {
    let value: Manifest | undefined;
    try { value = await readPrivateJson(join(this.path(assetId), 'manifest.json'), manifestSchema, recordBytes); }
    catch { throw new AppError(503, 'The uploaded file record could not be read. Nothing was reset.'); }
    if (!value) throw new AppError(404, 'Uploaded file not found. Select the file again if the upload did not finish.');
    if (value.id !== assetId || (ownerId !== undefined && value.ownerId !== ownerId)) throw new AppError(404, 'Uploaded file not found.');
    return value;
  }
  private preview(value: Manifest): UploadPreview {
    return { id: value.id, filename: value.filename, title: value.metadata.title, artist: value.metadata.artist, album: value.metadata.album, duration: value.metadata.duration,
      ...(value.artwork ? { artwork: `/api/participant/preparations/uploads/${value.id}/artwork` } : {}) };
  }
  async inspect(ownerId: string, assetId: string) { return this.preview(await this.load(assetId, id.parse(ownerId))); }
  async receive(ownerId: string, assetId: string, filename: string, input: Readable, signal?: AbortSignal): Promise<UploadPreview> {
    signal = signal ? AbortSignal.any([signal, this.shutdown.signal]) : this.shutdown.signal;
    ownerId = id.parse(ownerId); assetId = id.parse(assetId);
    if (!this.ownerAllowed(ownerId)) throw new AppError(401, 'This user is no longer available.');
    filename = filename.split(/[\\/]/).pop()!.replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (!filename || filename.length > 1000 || !uploadExtensions.some(extension => filename.toLowerCase().endsWith(`.${extension}`))) throw new AppError(422, 'Choose MP3, M4A, FLAC, WAV, AIFF, Ogg Vorbis or Opus. Standalone AAC is not supported.');
    if (this.closed || this.receiving.size >= 2 || this.receiving.has(ownerId)) throw new AppError(429, 'File uploads are busy. Try again after the current upload finishes.');
    this.receiving.add(ownerId);
    try {
      return await this.serial(assetId, async () => {
        signal.throwIfAborted();
        if (!this.ownerAllowed(ownerId)) throw new AppError(401, 'This user is no longer available.');
        let previous: Manifest | undefined;
        try { previous = await this.load(assetId); } catch (error) { if (!(error instanceof AppError && error.status === 404)) throw error; }
        if (previous && previous.ownerId !== ownerId) throw new AppError(409, 'This upload identifier is already in use. Select the file again.');
        if (!previous && await stat(this.path(assetId)).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; })) {
          throw new AppError(409, 'This upload is unfinished or already in progress. Select the file again to start a new upload.');
        }
        // Staging bytes are disposable after restart/restore and never referenced by a
        // list or media lease. Long transfers/analysis do not hold the backup barrier.
        const directory = join(this.staging, assetId);
        let created = false;
        try {
          if (!previous) {
            await mkdir(this.staging, { recursive: true, mode: 0o700 });
            try { await mkdir(directory, { mode: 0o700 }); created = true; }
            catch { throw new AppError(409, 'This upload is unfinished or already in progress. Select the file again to start a new upload.'); }
            await writePrivateJson(directory, 'receiving.json', { id: assetId, ownerId, createdAt: this.now() });
          }
          const hash = createHash('sha256'); let bytes = 0;
          const meter = new Transform({ transform(chunk: Buffer, _encoding, done) { bytes += chunk.length; hash.update(chunk); done(null, chunk); } });
          if (previous) {
            meter.resume(); await pipeline(input, meter, { signal });
          } else {
            const audio = await open(join(directory, 'audio'), 'wx', 0o600);
            const output = new Writable({ highWaterMark: 64 * 1024, write(chunk: Buffer, _encoding, done) { void audio.writeFile(chunk).then(() => done(), error => done(error)); } });
            try { await pipeline(input, meter, output, { signal }); await audio.sync(); }
            finally { await audio.close(); }
          }
          if (!bytes || !Number.isSafeInteger(bytes)) throw new AppError(422, 'The selected file is empty or unreadable.');
          const digest = hash.digest('hex');
          if (previous) {
            if (previous.sha256 !== digest || previous.filename !== filename) throw new AppError(409, 'This upload identifier was already used for a different file. Select the file again.');
            return this.preview(previous);
          }
          signal?.throwIfAborted();
          const analyzed = analysisSchema.parse(await this.analyze(directory, filename, signal));
          signal?.throwIfAborted();
          if (analyzed.artwork) { const image = await open(join(directory, 'cover.png'), 'r+'); try { await image.sync(); } finally { await image.close(); } }
          const manifest: Manifest = { ...analyzed, schema: 1, id: assetId, ownerId, filename, sha256: digest, bytes, createdAt: this.now(), retained: false };
          await writePrivateJson(directory, 'manifest.json', manifest);
          await unlink(join(directory, 'receiving.json'));
          await syncDirectory(directory);
          await durability.run(async () => {
            signal.throwIfAborted();
            await mkdir(this.directory, { recursive: true, mode: 0o700 });
            await rename(directory, this.path(assetId));
            for (const path of [this.directory, this.staging, this.dataDirectory]) await syncDirectory(path);
          });
          return this.preview(manifest);
        } catch (error) {
          if (created) await rm(directory, { recursive: true, force: true }).catch(() => {}); // Only this attempt's newly created, validated UUID directory.
          if (error instanceof AppError) throw error;
          throw new AppError(503, 'The file upload could not be saved. Check the connection and server disk space; existing files were kept.');
        }
      });
    } finally { this.receiving.delete(ownerId); }
  }
  async capture(ownerId: string, assetId: string, text: z.infer<typeof uploadTextSchema>): Promise<UploadSelection> {
    return this.serial(assetId, async () => {
      const value = await this.load(assetId, ownerId); await this.verify(value);
      value.retained = true; await writePrivateJson(this.path(assetId), 'manifest.json', value);
      return { source: 'upload', assetId, sha256: value.sha256, ...(value.artwork ? { artworkAssetId: assetId } : {}), metadata: { ...value.metadata, ...uploadTextSchema.parse(text) } };
    });
  }
  private async verify(value: Manifest) {
    const file = await open(join(this.path(value.id), 'audio'), 'r').catch(() => { throw new AppError(404, 'The uploaded audio is missing. Your list entry was kept.'); });
    try {
      const info = await file.stat({ bigint: true }); if (!info.isFile() || info.size !== BigInt(value.bytes)) throw new AppError(422, 'The uploaded audio changed or is incomplete. Your list entry was kept.');
      // Reuse larger reads to reduce filesystem dispatches without skipping any integrity checks.
      const digest = createHash('sha256'); const buffer = Buffer.allocUnsafe(256 * 1024);
      for (;;) { const { bytesRead } = await file.read(buffer, 0, buffer.length, null); if (!bytesRead) break; digest.update(buffer.subarray(0, bytesRead)); }
      if (digest.digest('hex') !== value.sha256) throw new AppError(422, 'The uploaded recording failed its integrity check. Your list entry was kept; no substitute was selected.');
      const after = await file.stat({ bigint: true });
      if (info.size !== after.size || info.mtimeNs !== after.mtimeNs || info.ctimeNs !== after.ctimeNs) throw new AppError(422, 'The uploaded audio changed during verification. Your list entry was kept.');
    }
    finally { await file.close(); }
  }
  /** Identity of one resized cover, after the owner checks. Equal keys mean equal pixels. */
  async artworkKey(assetId: string, ownerId?: string, size: ArtworkSize = 512) {
    const value = await this.load(assetId, ownerId); if (!value.artwork) throw new AppError(404, 'Artwork unavailable.');
    if (!this.ownerAllowed(value.ownerId)) throw new AppError(401, 'This user is no longer available.');
    const info = await stat(join(this.path(assetId), 'cover.png')).catch(() => { throw new AppError(404, 'Artwork unavailable.'); });
    if (!info.isFile() || info.size > maxCoverBytes) throw new AppError(404, 'Artwork unavailable.');
    return `${assetId}:${size}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  }
  async artwork(assetId: string, ownerId?: string, size: ArtworkSize = 512): Promise<ArtworkData> {
    const key = await this.artworkKey(assetId, ownerId, size);
    const cached = this.artworkCache.get(key); if (cached) return cached;
    const pending = this.artworkRequests.get(key); if (pending) return pending;
    // A saved list can ask for many covers at once; they wait for a resize slot.
    // Detached from the asking request, so a shared resize is never cancelled.
    const request = background(() => this.artworkLine.run(async () => {
      const input = await readFile(join(this.path(assetId), 'cover.png'));
      if (input.length > maxCoverBytes) throw new AppError(404, 'Artwork unavailable.');
      const body = await nativeWork(() => sharp(input, { limitInputPixels: 16 * 1024 * 1024, animated: false })
        .rotate().resize(size, size, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: 80 }).toBuffer());
      const data = { body, contentType: 'image/jpeg' as const };
      this.artworkCache.set(key, data, { expires: this.now() + 60 * 60_000, size: body.length });
      return data;
    }, 'artwork'));
    this.artworkRequests.set(key, request);
    try { return await request; } finally { if (this.artworkRequests.get(key) === request) this.artworkRequests.delete(key); }
  }
  busy(assetId: string) { return [...this.leases].some(lease => lease.assetId === assetId); }
  async reset() {
    if (this.receiving.size || this.leases.size) throw new AppError(409, 'Audio files are still in use. Retry Reset room when transfers finish.');
    await this.drain();
    for (const directory of [this.directory, this.staging]) {
      for (const name of await listDirectory(directory)) if (id.validate(name)) {
        await this.serial(name, () => durability.run(async () => {
          await rm(join(directory, name), { recursive: true, force: true });
          await syncDirectory(directory);
        }));
      }
    }
  }
  async removeOwner(ownerId: string) {
    ownerId = id.parse(ownerId);
    if (this.receiving.has(ownerId)) throw new AppError(409, 'An upload is finishing. The user is signed out; retry Delete user when it finishes.');
    for (const assetId of (await listDirectory(this.directory)).filter(name => id.validate(name))) {
      let manifest: Manifest;
      try { manifest = await this.load(assetId); }
      catch (error) {
        const missing = error instanceof AppError && error.status === 404 && !await stat(this.path(assetId)).catch(cause => { if (cause.code === 'ENOENT') return undefined; throw cause; });
        if (missing) continue; throw error;
      }
      if (manifest.ownerId === ownerId) await this.remove(ownerId, assetId);
    }
    // Interrupted transfers can leave private staging bytes even before a saved entry exists.
    for (const assetId of (await listDirectory(this.staging)).filter(name => id.validate(name))) {
      const directory = join(this.staging, assetId);
      let owner: z.infer<typeof stagedOwner> | undefined;
      try { owner = await readPrivateJson(join(directory, 'manifest.json'), stagedOwner, recordBytes) ?? await readPrivateJson(join(directory, 'receiving.json'), stagedOwner, recordBytes); }
      catch { throw new AppError(503, 'An unfinished upload record could not be read. Check storage before retrying deletion.'); }
      // Startup cleanup handles unidentifiable, uncommitted staging directories.
      if (!owner || owner.id !== assetId || owner.ownerId !== ownerId) continue;
      await this.serial(assetId, () => durability.run(async () => {
        await rm(directory, { recursive: true, force: true });
        await syncDirectory(this.staging);
      }));
    }
  }
  async remove(ownerId: string, assetId: string) {
    await this.serial(assetId, async () => {
      let value: Manifest | undefined;
      try { value = await this.load(assetId, ownerId); }
      catch (error) {
        if (!(error instanceof AppError && error.status === 404)) throw error;
        // Missing metadata is not proof that bytes were durably deleted.
        const exists = await stat(this.path(assetId)).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
        if (exists) throw new AppError(503, 'Uploaded file deletion could not be confirmed. Check its stored record.');
      }
      if (this.busy(assetId)) throw new AppError(409, 'Stop or finish this file before permanently deleting it.');
      await durability.run(async () => {
        if (value) await rm(this.path(value.id), { recursive: true, force: true });
        await syncDirectory(this.directory, true);
      });
    });
  }
  async lease(assetId: string, origin: string, expectedHash?: string) {
    return this.serial(assetId, async () => {
      const value = await this.load(assetId);
      if (expectedHash !== undefined && value.sha256 !== expectedHash) throw new AppError(422, 'The uploaded recording no longer matches this saved entry. Your list was kept; no substitute was selected.');
      await this.verify(value);
      if (!value.retained || this.closed) throw new AppError(409, 'Save the uploaded file to your list before playing it.');
      const lease: Lease = { assetId, origin, key: randomBytes(32).toString('base64url'), active: true, observed: false, connections: new Set() };
      this.leases.add(lease);
      const suspend = () => { lease.active = false; for (const close of lease.connections) close(); lease.connections.clear(); };
      const revoke = () => { suspend(); this.leases.delete(lease); };
      return { url: `${origin}/api/media/uploads/${assetId}/${lease.key}/track.${value.extension}`, revoke, suspend, get observed() { return lease.observed; } };
    });
  }
  async serve(req: Request, res: Response) {
    const assetId = id.parse(req.params.assetId); const key = String(req.params.key ?? '');
    if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new AppError(404, 'Media unavailable.');
    const lease = [...this.leases].find(item => item.active && item.assetId === assetId && key.length === item.key.length && timingSafeEqual(Buffer.from(key), Buffer.from(item.key)) && new URL(item.origin).host === req.headers.host);
    if (!lease) throw new AppError(404, 'Media unavailable.');
    const value = await this.load(assetId); const file = await open(join(this.path(assetId), 'audio'), 'r');
    let handedOff = false;
    try {
      if (!lease.active || req.params.filename !== `track.${value.extension}`) throw new AppError(404, 'Media unavailable.');
      const info = await file.stat(); if (!info.isFile() || info.size !== value.bytes) throw new AppError(404, 'Media unavailable.');
      const range = mediaRange(req, res, info.size, value.contentType); if (!range) return;
      if (req.method === 'HEAD') { res.end(); return; }
      lease.observed = true;
      const stream = file.createReadStream({ start: range.start, end: range.end }); handedOff = true;
      const stop = () => { stream.destroy(); res.destroy(); }; lease.connections.add(stop);
      res.once('close', () => { lease.connections.delete(stop); stream.destroy(); });
      stream.once('error', () => res.destroy()); stream.pipe(res);
    } finally { if (!handedOff) await file.close(); }
  }
  /** Only incomplete/staged assets expire; retained originals never do. Called off the player lane. */
  async cleanup() {
    // Unpublished bytes are never restored as usable assets. Active receivers own
    // their asset lane, including while final publication waits for a backup.
    const staged = await readdir(this.staging).catch(() => [] as string[]);
    for (const name of staged) {
      if (this.closed) return;
      if (id.validate(name) && !this.queue.has(name)) await this.serial(name, () => rm(join(this.staging, name), { recursive: true, force: true })).catch(() => {});
    }
    let names: string[]; try { names = await readdir(this.directory); } catch { return; }
    for (const name of names) {
      if (this.closed) return;
      if (!id.validate(name) || this.queue.has(name)) continue;
      await this.serial(name, async () => {
        try {
          let manifest;
          try { manifest = await this.load(name); }
          catch (error) { if (!(error instanceof AppError && error.status === 404)) return; }
          if (manifest?.retained || this.busy(name)) return;
          // A missing/corrupt manifest is not proof of an abandoned upload. Only a durable receiving marker establishes that.
          const receiving = manifest ? undefined : await readPrivateJson(join(this.path(name), 'receiving.json'), receivingSchema, recordBytes);
          if (!manifest && !receiving || receiving && receiving.id !== name) return;
          const createdAt = manifest?.createdAt ?? receiving!.createdAt;
          const ownerId = manifest?.ownerId ?? receiving!.ownerId;
          if (this.now() - createdAt <= 7 * 24 * 60 * 60_000) return;
          // Fail closed on inconsistent/partial backups: never delete bytes referenced by an acknowledged list.
          const owner = await this.preparations.load(ownerId);
          if (owner?.entries.some(entry => entry.selection.source === 'upload' && entry.selection.assetId === name)) return;
          await durability.run(() => rm(this.path(name), { recursive: true, force: true }));
        } catch { /* Cleanup failure must never affect playback or acknowledged assets. */ }
      });
    }
  }
  stopReceiving() { this.closed = true; this.shutdown.abort(); }
  drain() { return this.queue.drain(); }
  close() { this.stopReceiving(); for (const lease of this.leases) { lease.active = false; for (const stop of lease.connections) stop(); } this.leases.clear(); }
}
