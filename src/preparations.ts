import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { AppError, type Person } from './model.js';
import { writePrivateJson, removePrivateFile, fileStamp } from './store.js';
import { KeyedSerialQueue } from './serial.js';
import { BoundedCache } from './bounded-cache.js';
import { diagnostics } from './diagnostics.js';
import { recordingDescriptorSchema, sameRecordingEvidence, verifiedAlternative } from './recording-identity.js';
import { recordingIds } from './catalogue-grouping.js';

export const preparationLimits = {
  upcoming: 200, entries: 1000, receipts: 5000,
  albumTracks: 2000, // The same bound as a merged album-track browse response.
  operationLifetime: 7 * 24 * 60 * 60_000, futureClockTolerance: 5 * 60_000,
} as const;
const id = z.string().uuid().regex(/^[a-f0-9-]+$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const image = z.string().regex(/^image:[a-f0-9]{64}$/);
const maxPreparationBytes = 32 * 1024 * 1024;
const metadata = z.object({
  title: z.string().min(1).max(1000), artist: z.string().max(1000), album: z.string().max(1000),
  version: z.string().max(500), provider: z.string().max(200), duration: z.number().finite().nonnegative().nullable(),
  // 'demo-cover' only appears on songs saved before demo mode was removed; it shows no artwork.
  artworkId: image.or(z.literal('demo-cover')).optional(), artistArtworkId: image.optional(),
}).strict();

/** Server-owned descriptors, not expiring browse references or arbitrary browser-provided media objects. */
export const savedSelectionSchema = z.discriminatedUnion('source', [
  // Songs saved from the removed demo catalogue still load, so a list never fails over them. They cannot be
  // played or added any more: they stay as unavailable entries the owner can remove or replace.
  z.object({ source: z.literal('demo'), trackId: z.string().regex(/^demo:[a-z0-9-]+$/).max(200), metadata }).strict(),
  z.object({ source: z.literal('music-assistant'), sourceBindingId: id,
    recording: recordingDescriptorSchema, metadata,
  }).strict(),
  // Only owner-authorized server assets, never browser file paths or media URLs.
  z.object({ source: z.literal('upload'), assetId: id, artworkAssetId: id.optional(), sha256: digest.optional(), metadata }).strict(),
]).refine(selection => selection.source !== 'music-assistant' || selection.recording.version === selection.metadata.version);
export type SavedSelection = z.infer<typeof savedSelectionSchema>;
const entry = z.object({
  id, selection: savedSelectionSchema, state: z.enum(['upcoming', 'played', 'removed']), addedAt: timestamp,
  playedAt: timestamp.optional(), removedAt: timestamp.optional(), playbackIds: z.array(id).max(1000),
}).strict();
export const preparationOperationSchema = z.object({ id, revision: z.number().int().nonnegative(), issuedAt: timestamp }).strict();
export type PreparationOperation = z.infer<typeof preparationOperationSchema>;
const receipt = z.object({ id, intent: digest, issuedAt: timestamp, revision: z.number().int().nonnegative(), entryId: id,
  entryIds: z.array(id).min(1).max(preparationLimits.albumTracks).optional(),
}).strict().refine(value => !value.entryIds || value.entryIds[0] === value.entryId);
export const preparationStateSchema = z.preprocess(value => {
  if (value && typeof value === 'object' && 'schema' in value && value.schema === 1 && 'recoveryHash' in value &&
    (value.recoveryHash === null || digest.validate(value.recoveryHash))) {
    const { recoveryHash: _obsolete, ...state } = value;
    return { ...state, schema: 2 };
  }
  return value;
}, z.object({
  schema: z.literal(2), ownerId: id, revision: z.number().int().nonnegative(),
  credentials: z.array(z.object({ hash: digest, createdAt: timestamp }).strict()).min(1).max(1024),
  entries: z.array(entry).max(preparationLimits.entries),
  order: z.array(id).max(preparationLimits.upcoming), receipts: z.array(receipt).max(preparationLimits.receipts),
  pendingPlay: z.object({ entryId: id, startedAt: timestamp }).strict().optional(),
  deletedUploads: z.array(id).optional(), // Durable deletion intents/tombstones; never exposed in private views.
  pendingUploadDeletions: z.array(id).optional(), // Absent on older records; migrated on first cleanup.
}).strict().superRefine((state, context) => {
  const unique = (values: string[]) => new Set(values).size === values.length;
  const upcoming = new Set(state.entries.filter(item => item.state === 'upcoming').map(item => item.id));
  const deleted = new Set(state.deletedUploads);
  if (!unique(state.entries.map(item => item.id)) || !unique(state.order) || state.order.length !== upcoming.size || state.order.some(key => !upcoming.has(key)) ||
    !unique(state.credentials.map(item => item.hash)) || !unique(state.receipts.map(item => item.id)) ||
    !unique(state.entries.flatMap(item => item.playbackIds)) || !unique(state.deletedUploads ?? []) || !unique(state.pendingUploadDeletions ?? []) ||
    state.pendingUploadDeletions?.some(asset => !deleted.has(asset)) || state.receipts.some(item => item.revision > state.revision) ||
    state.entries.some(item => item.selection.source === 'upload' && deleted.has(item.selection.assetId)) ||
    (state.pendingPlay && !upcoming.has(state.pendingPlay.entryId)) ||
    state.entries.some(item => (item.state === 'played' && (item.playedAt === undefined || !item.playbackIds.length)) || (item.state === 'removed' && item.removedAt === undefined))) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid preparation state.' });
  }
}));
export type PreparationState = z.infer<typeof preparationStateSchema>;
type Entry = PreparationState['entries'][number];

export interface PreparationStore {
  load(ownerId: string): Promise<PreparationState | null>;
  snapshot?(ownerId: string): Promise<PreparationState | null>;
  save(state: PreparationState): Promise<void>;
  remove?(ownerId: string): Promise<void>;
}
/** Whether a saved song can play through the current connection. */
export function savedSourceAvailable(integrations?: { configured: boolean; uploadPlaybackAvailable: boolean; sourceBindingId: string | null }) {
  return (selection: SavedSelection) => selection.source === 'demo' ? false
    : selection.source === 'upload' ? Boolean(integrations?.uploadPlaybackAvailable) : selection.sourceBindingId === integrations?.sourceBindingId;
}

export class PreparationFileStore implements PreparationStore {
  private directory: string;
  private cache = new BoundedCache<{ stamp: string; state: PreparationState }>(64, maxPreparationBytes);
  constructor(dataDirectory: string, private write = writePrivateJson) { this.directory = join(dataDirectory, 'preparations'); }
  async load(ownerId: string): Promise<PreparationState | null> {
    return structuredClone(await this.snapshot(ownerId));
  }
  private forget(ownerId: string) { this.cache.delete(ownerId); }
  /** Immutable validated snapshots; stat on every access detects replacement/corruption and revocation. */
  async snapshot(ownerId: string): Promise<PreparationState | null> {
    ownerId = input(id, ownerId);
    try {
      const filename = join(this.directory, `${ownerId}.json`);
      const info = await fileStat(filename);
      if (info.size > BigInt(maxPreparationBytes)) throw new Error('Oversized preparation state.');
      const cached = this.cache.get(ownerId);
      if (cached?.stamp === fileStamp(info)) return cached.state;
      this.forget(ownerId);
      const file = await open(filename, 'r');
      try {
        const before = await file.stat({ bigint: true });
        if (before.size > BigInt(maxPreparationBytes)) throw new Error('Oversized preparation state.');
        const state = preparationStateSchema.parse(JSON.parse(await file.readFile('utf8')));
        if (state.ownerId !== ownerId || fileStamp(before) !== fileStamp(await file.stat({ bigint: true }))) throw new Error('Mismatching or changing owner file.');
        freezeSnapshot(state);
        this.cache.set(ownerId, { stamp: fileStamp(before), state }, { size: Number(before.size) });
        return state;
      } finally { await file.close(); }
    } catch (error) {
      this.forget(ownerId);
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new AppError(503, 'Your saved list could not be read. Nothing was reset. Check the data directory or restore its backup.');
    }
  }
  async save(state: PreparationState): Promise<void> {
    this.forget(state.ownerId);
    try {
      const checked = preparationStateSchema.parse(state);
      const committed = await this.write(this.directory, `${checked.ownerId}.json`, checked, maxPreparationBytes, true);
      if (committed) {
        freezeSnapshot(checked);
        this.cache.set(checked.ownerId, { stamp: fileStamp(committed), state: checked }, { size: Number(committed.size) });
      }
    } catch { this.forget(state.ownerId); throw new AppError(503, 'The list save could not be confirmed. Refresh the list before retrying.'); }
  }
  async remove(ownerId: string) {
    ownerId = input(id, ownerId); this.forget(ownerId);
    await removePrivateFile(this.directory, `${ownerId}.json`);
  }
}
const fileStat = (filename: string) => stat(filename, { bigint: true });
function freezeSnapshot(value: unknown): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freezeSnapshot(child);
  Object.freeze(value);
}

export type PreparedEntryView = {
  playedBy?: Person[];
  id: string; source: SavedSelection['source']; title: string; artist: string; album: string;
  version: string; provider: string; duration: number | null; addedAt: number; playedAt?: number; playCount: number;
  artwork?: string; artistArtwork?: string; sourceAvailable?: boolean; canFindSource?: true;
};
export type PreparationView = {
  ownerId: string; revision: number; capacity: { upcoming: number; entries: number };
  upcoming: PreparedEntryView[]; played: PreparedEntryView[]; removed: PreparedEntryView[];
  reviewEntryId?: string;
  /** The reserved entry is still starting (on any device, or by automatic play), not awaiting review. */
  starting?: true;
};
export type PreparationResult = { view: PreparationView; entryId: string; entryIds?: string[]; replayed: boolean; warning?: string };
const encodedViews = new WeakMap<PreparationView, string>();
/** Emitted projections are immutable and shared only within one owner's change. */
export function encodePreparationView(view: PreparationView): string {
  if (!Object.isFrozen(view)) return JSON.stringify(view);
  let json = encodedViews.get(view);
  if (json === undefined) { json = JSON.stringify(view); encodedViews.set(view, json); }
  return json;
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
/** What a receipt records about its change, so a reused operation id with another change is refused. The
 * first form leaves out the revision the browser saw (2.1.8); the second matches receipts saved before. */
const intentsOf = (kind: string, operation: PreparationOperation, payload: unknown) => [
  hash(JSON.stringify([kind, operation.issuedAt, payload])), hash(JSON.stringify([kind, operation.revision, operation.issuedAt, payload])),
] as const;
const sameHash = (a: string, b: string) => timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
function input<T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value); if (!parsed.success) throw new AppError(400, 'Invalid list request. Refresh your list and try again.'); return parsed.data;
}
function identity(credential: string) {
  if (typeof credential !== 'string' || credential.length > 100) throw new AppError(401, 'Your playlist is unavailable. Reload the participant page.');
  const [ownerId, secret, extra] = credential.split('.');
  if (extra !== undefined || !id.validate(ownerId) || !secret || !/^[A-Za-z0-9_-]{43}$/.test(secret)) throw new AppError(401, 'Your playlist is unavailable. Reload the participant page.');
  return { ownerId: ownerId!, secretHash: hash(credential) };
}
const fingerprint = (selection: SavedSelection) => hash(JSON.stringify(selection.source === 'demo'
  ? ['demo', selection.trackId] : selection.source === 'upload' ? ['upload', selection.sha256 ?? selection.assetId] : ['music-assistant', selection.sourceBindingId, selection.recording]));

/** Independent private persistence. Never touches Engine transactions, playback readiness, or speaker commands. */
export class PreparationManager {
  playedBy?: (ownerId: string, selection: SavedSelection) => Person[];
  refreshHistory() {
    for (const owner of this.events.eventNames()) if (typeof owner === 'string') {
      void this.serial(owner, async () => {
        const state = await (this.store.snapshot?.(owner) ?? this.store.load(owner));
        if (state) this.publish(state, true);
      }).catch(() => {});
    }
  }
  private credentialAllowed: (ownerId: string, hash: string) => boolean = () => true;
  setCredentialPolicy(policy: (ownerId: string, hash: string) => boolean) { this.credentialAllowed = policy; }
  withOwner<T>(ownerId: string, work: () => Promise<T>) { return this.serial(ownerId, work); }
  async notifyIdentity(ownerId: string) { const state = await (this.store.snapshot?.(ownerId) ?? this.store.load(ownerId)); if (state) this.publish(state); }
  async deleteOwner(ownerId: string) {
    await this.serial(input(id, ownerId), async () => {
      if (!this.store.remove) throw new AppError(503, 'This storage backend does not support permanent deletion.');
      await this.store.remove(ownerId);
    });
  }
  private queue = new KeyedSerialQueue();
  private playing = new Set<string>();
  private events = new EventEmitter();
  private captures = new Map<string, { intent: string; selections: Promise<SavedSelection[]> }>();
  private pending = new Set<Promise<unknown>>();
  private cleanups = new Map<string, Promise<void>>();
  private track<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work);
    void work.then(() => this.pending.delete(work), () => this.pending.delete(work));
    return work;
  }
  async drain() { while (this.pending.size) await Promise.allSettled([...this.pending]); await this.queue.drain(); }
  constructor(private store: PreparationStore, private now = Date.now, private sourceAvailable?: (selection: SavedSelection) => boolean) { this.events.setMaxListeners(0); }
  private serial<T>(ownerId: string, work: () => Promise<T>): Promise<T> {
    return this.queue.run(ownerId, work);
  }
  private async authorize(ownerId: string, secretHash: string, readonly = false) {
    const state = await (readonly && this.store.snapshot ? this.store.snapshot(ownerId) : this.store.load(ownerId));
    if (!state || !this.credentialAllowed(ownerId, secretHash) || !state.credentials.some(credential => sameHash(credential.hash, secretHash))) throw new AppError(401, 'Your playlist is unavailable. Reload the participant page.');
    return state;
  }
  private view(state: PreparationState): PreparationView {
    const byId = new Map(state.entries.map(item => [item.id, item]));
    const entry = (item: Entry): PreparedEntryView => {
      const playedBy = item.state === 'upcoming' && this.playedBy?.(state.ownerId, item.selection);
      return { id: item.id, source: item.selection.source,
      ...(item.selection.source === 'music-assistant' && item.selection.recording.identity &&
        item.selection.recording.identity.duration && item.selection.recording.identity.album?.name &&
        recordingIds(item.selection.recording.identity).length ? { canFindSource: true as const } : {}),
      ...(playedBy && playedBy.length ? { playedBy } : {}),
      title: item.selection.metadata.title, artist: item.selection.metadata.artist, album: item.selection.metadata.album,
      version: item.selection.metadata.version, provider: item.selection.metadata.provider, duration: item.selection.metadata.duration,
      addedAt: item.addedAt, ...(item.playedAt === undefined ? {} : { playedAt: item.playedAt }), playCount: item.playbackIds.length,
      ...((item.selection.metadata.artworkId && item.selection.metadata.artworkId !== 'demo-cover') || (item.selection.source === 'upload' && item.selection.artworkAssetId)
        ? { artwork: `/api/participant/preparations/artwork/${item.id}/artwork` } : {}),
      ...(item.selection.metadata.artistArtworkId ? { artistArtwork: `/api/participant/preparations/artwork/${item.id}/artistArtwork` } : {}),
      ...(this.sourceAvailable ? { sourceAvailable: this.sourceAvailable(item.selection) } : {}) };
    };
    return { ownerId: state.ownerId, revision: state.revision, capacity: { upcoming: preparationLimits.upcoming, entries: preparationLimits.entries },
      upcoming: state.order.map(key => entry(byId.get(key)!)),
      played: state.entries.filter(item => item.state === 'played').sort((a, b) => b.playedAt! - a.playedAt!).map(entry),
      removed: state.entries.filter(item => item.state === 'removed').sort((a, b) => b.removedAt! - a.removedAt!).map(entry),
      ...(state.pendingPlay ? { reviewEntryId: state.pendingPlay.entryId, ...(this.playing.has(state.ownerId) ? { starting: true as const } : {}) } : {}) };
  }
  private async save(state: PreparationState) {
    try { await this.store.save(state); }
    catch { throw new AppError(503, 'The list save could not be confirmed. Refresh the list before retrying.'); }
    this.publish(state);
  }
  /** Look ahead without reserving the head: playlist edits must remain available while it buffers. */
  watchOwner(ownerId: string, changed: () => void) {
    const notify = (_state: PreparationState, _view: unknown, historyOnly: boolean) => { if (!historyOnly) changed(); };
    this.events.on(ownerId, notify);
    return () => { this.events.off(ownerId, notify); };
  }
  firstFor(ownerId: string) {
    return this.serial(ownerId, async () => {
      const state = await (this.store.snapshot?.(ownerId) ?? this.store.load(ownerId));
      if (!state || state.pendingPlay || !state.order[0]) return;
      const entry = this.find(state, state.order[0]);
      if (entry.playbackIds.length >= 1000 || this.sourceAvailable?.(entry.selection) === false) return;
      return { entryId: entry.id, selection: structuredClone(entry.selection) };
    });
  }
  /** MA already started this exact entry. Never consume the new head after a late edit,
   * resurrect a cleared/replaced entry, or count a repeated notification twice. */
  recordTransition(ownerId: string, entryId: string, playbackId: string) {
    return this.serial(ownerId, async () => {
      const state = await this.store.load(ownerId);
      const entry = state?.entries.find(item => item.id === entryId);
      if (!state || !entry || entry.playbackIds.includes(playbackId)) return;
      if (state.pendingPlay?.entryId === entryId) throw new AppError(409, 'This song is already starting.');
      entry.state = 'played'; delete entry.removedAt;
      entry.playedAt = this.now(); entry.playbackIds.push(input(id, playbackId));
      state.order = state.order.filter(key => key !== entryId); state.revision++;
      await this.save(state);
    });
  }
  private publish(state: PreparationState, historyOnly = false) {
    let shared: PreparationView | undefined;
    // Rebuild for each event, including identity/source availability and play state
    // changes that need not change the persisted revision. Revocation stays per listener.
    this.events.emit(state.ownerId, state, () => {
      if (!shared) { shared = this.view(state); freezeSnapshot(shared); }
      return shared;
    }, historyOnly);
  }
  async read(credential: string): Promise<PreparationView> {
    const access = identity(credential); return this.serial(access.ownerId, async () => this.view(await this.authorize(access.ownerId, access.secretHash, true)));
  }
  /** Internal cookie adoption: a leftover cookie alone is not proof that saved data exists.
   * Corrupt files and invalid authorization for an existing list still fail closed. */
  async ownerForBinding(credential: string): Promise<string | undefined> {
    const access = identity(credential);
    return this.serial(access.ownerId, async () => {
      const state = await this.store.load(access.ownerId);
      if (!state) return undefined;
      if (!this.credentialAllowed(access.ownerId, access.secretHash) || !state.credentials.some(item => sameHash(item.hash, access.secretHash))) throw new AppError(401, 'Your playlist is unavailable. Reload the participant page.');
      return state.ownerId;
    });
  }
  /** Owner-targeted events only. A null snapshot revokes a device; no global engine event is emitted. */
  async subscribe(credential: string, listener: (view: PreparationView | null) => void) {
    const access = identity(credential);
    return this.serial(access.ownerId, async () => {
      await this.authorize(access.ownerId, access.secretHash, true);
      const send = (state: PreparationState, projection: () => PreparationView) => {
        try { listener(this.credentialAllowed(access.ownerId, access.secretHash) && state.credentials.some(item => sameHash(item.hash, access.secretHash)) ? projection() : null); }
        catch { /* A disconnected subscriber must not turn a committed save into an error. */ }
      };
      this.events.on(access.ownerId, send); return () => { this.events.off(access.ownerId, send); };
    });
  }
  private find(state: PreparationState, entryId: string) {
    const entry = state.entries.find(item => item.id === entryId); if (!entry) throw new AppError(404, 'Saved track not found.'); return entry;
  }
  /** Each change is checked against the list as it is now (the entry still exists, is upcoming, there is
   * room), never against the revision the browser last saw: an unrelated change saved meanwhile, such as a
   * song played or an edit from another page, does not conflict. A receipt makes a resent change a replay. */
  private validateMutation(state: PreparationState, operation: PreparationOperation, intents: readonly string[], kind: string) {
    const previous = state.receipts.find(receipt => receipt.id === operation.id);
    if (previous) {
      if (!intents.includes(previous.intent)) throw new AppError(409, 'This list request was already used for a different change. Refresh the list before trying again.');
      return previous;
    }
    const now = this.now();
    if (now - operation.issuedAt > preparationLimits.operationLifetime || operation.issuedAt - now > preparationLimits.futureClockTolerance) throw new AppError(409, 'This list change expired. Refresh the list before trying again.');
    // Clearing is the one change made against what the page showed: songs saved since are never cleared blindly.
    if (kind === 'clear' && operation.revision !== state.revision) throw new AppError(409, 'The saved list changed in another page. Refresh it before trying again.');
    if (state.pendingPlay && kind !== 'review') throw new AppError(409, 'A previous play attempt needs review. Your saved entry was kept.');
    if (this.playing.has(state.ownerId)) throw new AppError(409, 'This saved track is still starting. Wait for the player before reviewing it.');
    state.receipts = state.receipts.filter(receipt => now - receipt.issuedAt <= preparationLimits.operationLifetime);
    if (state.receipts.length >= preparationLimits.receipts) throw new AppError(409, 'Too many recent list changes. Try again later; your saved entries were kept.');
  }
  private async mutate(credential: string, operation: PreparationOperation, kind: string, payload: unknown, change: (state: PreparationState) => string | string[] | Promise<string | string[]>): Promise<PreparationResult> {
    const access = identity(credential); operation = input(preparationOperationSchema, operation);
    const intents = intentsOf(kind, operation, payload); const intent = intents[0];
    return this.serial(access.ownerId, async () => {
      const state = await this.authorize(access.ownerId, access.secretHash);
      const previous = this.validateMutation(state, operation, intents, kind);
      if (previous) {
        return { view: this.view(state), entryId: previous.entryId, ...(previous.entryIds ? { entryIds: previous.entryIds } : {}), replayed: true };
      }
      const changed = await change(state); state.revision++;
      const result = typeof changed === 'string' ? { entryId: changed } : { entryId: changed[0]!, entryIds: changed };
      state.receipts.push({ id: operation.id, intent, issuedAt: operation.issuedAt, revision: state.revision, ...result });
      await this.save(state);
      return { view: this.view(state), ...result, replayed: false };
    });
  }
  /** Accept descriptors captured/validated by the backend, never raw request bodies from a browser. */
  async add(credential: string, operation: PreparationOperation, selection: SavedSelection) {
    selection = input(savedSelectionSchema, selection);
    return this.mutate(credential, operation, 'add', selection, state => this.appendSelection(state, selection));
  }
  /** Capture runs only for a new operation: lost acknowledgements remain retryable even after browse references expire. */
  addCaptured(credential: string, operation: PreparationOperation, reference: string, capture: () => Promise<SavedSelection>) {
    return this.track(this.captureOutsideTransaction(credential, operation, reference, async () => [await capture()], 'capture', (state, selections) => this.appendSelection(state, selections[0]!)));
  }
  /** Resolve the displayed album before entering the save lane. All missing songs and their ordered
   * receipt commit together; a failed capture, capacity check or stale revision saves none of them. */
  async addAlbumCaptured(credential: string, operation: PreparationOperation, albumId: string, references: string[], capture: () => Promise<SavedSelection[]>) {
    albumId = input(z.string().min(1).max(1000), albumId);
    references = input(z.array(z.string().min(1).max(1000)).min(1).max(preparationLimits.albumTracks), references);
    return this.track(this.captureOutsideTransaction(credential, operation, JSON.stringify([albumId, references]), async () => {
      const selections = await capture();
      if (selections.length !== references.length) throw new AppError(502, 'The album could not be resolved completely. Your list was kept.');
      return selections;
    }, 'album', (state, selections) => selections.map(selection => this.appendSelection(state, selection))));
  }
  /** Swaps an upcoming song in place. Uploaded originals stay referenced in Removed;
   * any song with play history returns to Previously played. */
  replaceCaptured(credential: string, operation: PreparationOperation, entryId: string, reference: string, capture: () => Promise<SavedSelection>) {
    entryId = input(id, entryId);
    return this.track(this.captureOutsideTransaction(credential, operation, `${entryId}:${reference}`, async () => [await capture()], 'replace', (state, selections) => this.replaceSelection(state, entryId, selections[0]!)));
  }
  /** Refresh only the source of the same queued recording. Keep the entry, position and play history. */
  recoverCaptured(credential: string, operation: PreparationOperation, entryId: string, reference: string,
    capture: (saved: SavedSelection) => Promise<SavedSelection>) {
    entryId = input(id, entryId);
    return this.track(this.captureOutsideTransaction(credential, operation, `${entryId}:${reference}`, async () => {
      const saved = await this.selection(credential, entryId);
      return [saved, await capture(saved)];
    }, 'recover', (state, selections) => {
      const entry = this.find(state, entryId);
      const [original, recovered] = selections;
      if (entry.state !== 'upcoming' || JSON.stringify(entry.selection) !== JSON.stringify(original) ||
          original?.source !== 'music-assistant' || recovered?.source !== 'music-assistant' ||
          recovered.sourceBindingId !== original.sourceBindingId || !recovered.recording.identity ||
          !verifiedAlternative(original.recording, recovered.recording.identity)) {
        throw new AppError(409, 'This song changed. Refresh your playlist before finding another source.');
      }
      entry.selection = recovered;
      return entry.id;
    }));
  }
  private async captureOutsideTransaction(credential: string, operation: PreparationOperation, reference: string, capture: () => Promise<SavedSelection[]>,
    kind: 'capture' | 'replace' | 'album' | 'recover', apply: (state: PreparationState, selections: SavedSelection[]) => string | string[]) {
    const access = identity(credential); operation = input(preparationOperationSchema, operation);
    const payload = hash(reference); const intents = intentsOf(kind, operation, payload); const intent = intents[0];
    const key = `${access.ownerId}:${operation.id}`;
    const reservation = await this.serial(access.ownerId, async () => {
      const state = await this.authorize(access.ownerId, access.secretHash);
      if (this.validateMutation(state, operation, intents, kind)) return undefined;
      const existing = this.captures.get(key);
      if (existing && existing.intent !== intent) throw new AppError(409, 'This list request was already used for a different change. Refresh the list before trying again.');
      if (!existing && this.captures.size >= 64) throw new AppError(429, 'Too many tracks are being captured. Try again when the current additions finish.');
      const pending = existing ?? { intent, selections: Promise.resolve().then(capture) };
      // Attach a rejection observer before releasing the owner lane.
      void pending.selections.catch(() => {}); this.captures.set(key, pending); return pending;
    });
    try {
      const selections = reservation ? input(z.array(savedSelectionSchema).min(1).max(preparationLimits.albumTracks), await reservation.selections) : undefined;
      return await this.mutate(credential, operation, kind, payload, state => {
        if (!selections) throw new AppError(409, 'The saved operation changed. Refresh your list.');
        return apply(state, selections);
      });
    } finally { if (reservation && this.captures.get(key) === reservation) this.captures.delete(key); }
  }
  /** The upcoming entry for the same recording, through any equivalent source. */
  private upcomingFor(state: PreparationState, selection: SavedSelection) {
    const key = fingerprint(selection);
    return state.entries.find(item => {
      if (item.state !== 'upcoming') return false;
      if (fingerprint(item.selection) === key) return true;
      const saved = item.selection;
      if (saved.source !== 'music-assistant' || selection.source !== 'music-assistant' || saved.sourceBindingId !== selection.sourceBindingId) return false;
      const a = saved.recording; const b = selection.recording;
      if (a.identity && b.identity && !sameRecordingEvidence(a.identity, b.identity)) return false;
      return [a, ...(a.equivalents ?? [])].some(left => [b, ...(b.equivalents ?? [])].some(right =>
        left.provider === right.provider && left.itemId === right.itemId && left.uri === right.uri && left.version === right.version)) ||
        Boolean(a.identity && b.identity && sameRecordingEvidence(a.identity, b.identity));
    });
  }
  private appendSelection(state: PreparationState, selection: SavedSelection) {
    if (selection.source === 'upload' && state.deletedUploads?.includes(selection.assetId)) throw new AppError(410, 'This uploaded file was permanently deleted. Select the file again.');
    const existing = this.upcomingFor(state, selection);
    if (existing) return existing.id;
    if (state.order.length >= preparationLimits.upcoming || state.entries.length >= preparationLimits.entries) throw new AppError(409, 'The saved list is full. No saved entries or history were removed.');
    const entryId = randomUUID();
    state.entries.push({ id: entryId, selection, state: 'upcoming', addedAt: this.now(), playbackIds: [] });
    state.order.push(entryId); return entryId;
  }
  private replaceSelection(state: PreparationState, entryId: string, selection: SavedSelection) {
    const entry = this.find(state, entryId);
    if (entry.state !== 'upcoming') throw new AppError(409, 'Only songs in your playlist can be replaced. Refresh your list.');
    if (selection.source === 'upload' && state.deletedUploads?.includes(selection.assetId)) throw new AppError(410, 'This uploaded file was permanently deleted. Select the file again.');
    const existing = this.upcomingFor(state, selection);
    if (existing?.id === entryId) return entryId; // The same song: nothing changes.
    if (existing) throw new AppError(409, 'That song is already in your playlist.');
    const played = entry.playbackIds.length > 0;
    const kept = played || entry.selection.source === 'upload';
    if (kept && state.entries.length >= preparationLimits.entries) throw new AppError(409, 'Your playlist and its history are full (1,000 songs). Use Clear list to start again.');
    const replacement = randomUUID();
    state.order[state.order.indexOf(entryId)] = replacement;
    // Never delete uploaded bytes as a side effect of replacing a list entry: artwork,
    // playback leases and history may still refer to them. Explicit purge owns deletion.
    if (played) { entry.state = 'played'; entry.playedAt ??= this.now(); }
    else if (kept) { entry.state = 'removed'; entry.removedAt = this.now(); }
    else state.entries = state.entries.filter(item => item.id !== entryId);
    state.entries.push({ id: replacement, selection, state: 'upcoming', addedAt: this.now(), playbackIds: [] });
    return replacement;
  }
  /** Internal descriptor access for authorized artwork adapters. Never return this object as HTTP JSON. */
  async selection(credential: string, entryId: string): Promise<SavedSelection> {
    const access = identity(credential); entryId = input(id, entryId);
    return this.serial(access.ownerId, async () => structuredClone(this.find(await this.authorize(access.ownerId, access.secretHash, true), entryId).selection));
  }
  async acknowledgeReview(credential: string, operation: PreparationOperation, entryId: string) {
    entryId = input(id, entryId);
    return this.mutate(credential, operation, 'review', { entryId }, state => {
      if (state.pendingPlay?.entryId !== entryId) throw new AppError(409, 'The playback review changed. Refresh your list.');
      delete state.pendingPlay; return entryId;
    });
  }
  /** Discard only unreferenced staging files, serialized against attachment and playback. */
  async discardUpload(credential: string, assetId: string, discard: (ownerId: string, assetId: string) => Promise<void>) {
    assetId = input(id, assetId); const access = identity(credential);
    return this.serial(access.ownerId, async () => {
      const state = await this.authorize(access.ownerId, access.secretHash);
      if (state.entries.some(entry => entry.selection.source === 'upload' && entry.selection.assetId === assetId)) return false;
      // Capture intentionally releases this lane while validating bytes/provider
      // metadata. Do not delete a draft before that capture can attach it durably.
      if ([...this.captures.keys()].some(key => key.startsWith(`${access.ownerId}:`))) throw new AppError(409, 'A track is being saved. Wait for it to finish before discarding an upload.');
      await discard(state.ownerId, assetId); return true;
    });
  }
  purgeUpload(credential: string, operation: PreparationOperation, entryId: string, busy: (assetId: string) => boolean, remove: (ownerId: string, assetId: string) => Promise<void>) {
    return this.track(this.purgeUploadedEntry(credential, operation, entryId, busy, remove));
  }
  private async purgeUploadedEntry(credential: string, operation: PreparationOperation, entryId: string, busy: (assetId: string) => boolean, remove: (ownerId: string, assetId: string) => Promise<void>) {
    entryId = input(id, entryId);
    const result = await this.mutate(credential, operation, 'purge-upload', { entryId }, state => {
      const selected = this.find(state, entryId);
      if (selected.selection.source !== 'upload' || selected.state !== 'removed') throw new AppError(409, 'Remove an uploaded file before permanently deleting it.');
      const assetId = selected.selection.assetId;
      if (busy(assetId)) throw new AppError(409, 'Stop or finish this file before permanently deleting it.');
      const deleted = new Set(state.entries.filter(item => item.selection.source === 'upload' && item.selection.assetId === assetId).map(item => item.id));
      state.entries = state.entries.filter(item => !deleted.has(item.id)); state.order = state.order.filter(key => !deleted.has(key));
      state.pendingUploadDeletions = [...new Set([assetId, ...(state.pendingUploadDeletions ?? state.deletedUploads ?? [])])];
      state.deletedUploads = [...new Set([...(state.deletedUploads ?? []), assetId])];
      // Old receipts intentionally outlive purged entries so lost acknowledgements remain idempotent.
      return entryId;
    });
    try { await this.cleanupDeletedUploads(credential, remove); }
    catch { result.warning = 'The list change was saved, but file deletion needs another attempt. Refresh your list to retry cleanup.'; }
    result.view = await this.read(credential); return result;
  }
  /** The owner a credential opens, after the normal authorization. */
  async ownerOf(credential: string) {
    const access = identity(credential);
    return this.serial(access.ownerId, async () => (await this.authorize(access.ownerId, access.secretHash, true)).ownerId);
  }
  /** Server-side import: appends songs in the given order with one save. A song already upcoming keeps its
   * place; a full list stops the batch. Only appends, so it is safe beside a play in progress. */
  appendImported(credential: string, selections: SavedSelection[]) {
    const access = identity(credential); selections = selections.map(selection => input(savedSelectionSchema, selection));
    return this.track(this.serial(access.ownerId, async () => {
      const state = await this.authorize(access.ownerId, access.secretHash);
      let added = 0; let already = 0; let full = false;
      for (const selection of selections) {
        const before = state.order.length;
        try { this.appendSelection(state, selection); }
        catch (error) { if (error instanceof AppError && error.status === 409) { full = true; break; } throw error; }
        if (state.order.length > before) added++; else already++;
      }
      if (added) { state.revision++; await this.save(state); }
      return { added, already, full };
    }));
  }
  /** Starting from scratch: every upcoming and past entry goes, and uploaded files are deleted
   * like a permanent purge. Old receipts stay, so a lost acknowledgement replays without harm. */
  clear(credential: string, operation: PreparationOperation, busy: (assetId: string) => boolean, remove: (ownerId: string, assetId: string) => Promise<void>) {
    return this.track(this.clearAll(credential, operation, busy, remove));
  }
  private async clearAll(credential: string, operation: PreparationOperation, busy: (assetId: string) => boolean, remove: (ownerId: string, assetId: string) => Promise<void>) {
    const result = await this.mutate(credential, operation, 'clear', {}, state => {
      const assets = [...new Set(state.entries.flatMap(item => item.selection.source === 'upload' ? [item.selection.assetId] : []))];
      if (assets.some(busy)) throw new AppError(409, 'Stop or finish your uploaded song before clearing the list.');
      state.entries = []; state.order = [];
      if (assets.length) {
        state.pendingUploadDeletions = [...new Set([...assets, ...(state.pendingUploadDeletions ?? state.deletedUploads ?? [])])];
        state.deletedUploads = [...new Set([...(state.deletedUploads ?? []), ...assets])];
      }
      return randomUUID();
    });
    try { await this.cleanupDeletedUploads(credential, remove); }
    catch { result.warning = 'Your list was cleared, but deleting uploaded files needs another attempt. Refresh your list to retry.'; }
    result.view = await this.read(credential); return result;
  }
  cleanupDeletedUploads(credential: string, remove: (ownerId: string, assetId: string) => Promise<void>): Promise<void> {
    const access = identity(credential);
    const existing = this.cleanups.get(access.ownerId); if (existing) return existing;
    const work = this.track(this.cleanupBatch(credential, remove)); this.cleanups.set(access.ownerId, work);
    const done = () => { if (this.cleanups.get(access.ownerId) === work) this.cleanups.delete(access.ownerId); };
    void work.then(done, done); return work;
  }
  private async cleanupBatch(credential: string, remove: (ownerId: string, assetId: string) => Promise<void>) {
    const access = identity(credential);
    const batch = await this.serial(access.ownerId, async () => {
      const state = await this.authorize(access.ownerId, access.secretHash, true);
      diagnostics.record('cleanup-backlog', (state.pendingUploadDeletions ?? state.deletedUploads ?? []).length);
      return (state.pendingUploadDeletions ?? state.deletedUploads ?? []).slice(0, 16);
    });
    if (!batch.length) return;
    const completed = new Set<string>();
    try { for (const assetId of batch) { await remove(access.ownerId, assetId); completed.add(assetId); } }
    finally {
      if (completed.size) await this.serial(access.ownerId, async () => {
        const state = await this.authorize(access.ownerId, access.secretHash);
        state.pendingUploadDeletions = (state.pendingUploadDeletions ?? state.deletedUploads ?? []).filter(asset => !completed.has(asset));
        // Internal housekeeping does not change list revisions or operation receipts.
        await this.store.save(state);
      });
    }
  }
  /** Durably reserve the head, then release the owner lane during audio work. Never retry audio. The revision
   * the browser saw is accepted for older pages but not compared: only the song being first matters. */
  playHead<T>(credential: string, entryId: string, expectedRevision: number, work: (selection: SavedSelection) => Promise<{ playbackId: string; value: T }>) {
    return this.track(this.playReservedHead(credential, entryId, expectedRevision, work));
  }
  private async playReservedHead<T>(credential: string, entryId: string, _expectedRevision: number, work: (selection: SavedSelection) => Promise<{ playbackId: string; value: T }>) {
    const access = identity(credential); entryId = input(id, entryId);
    const result = await this.playReserved(access.ownerId, () => this.authorize(access.ownerId, access.secretHash), state => {
      // The song asked for must still be first; other changes saved since the browser's view do not matter.
      if (state.order[0] !== entryId) throw new AppError(409, 'The next prepared track changed. Review your list.');
      return entryId;
    }, work);
    return result!; // Always reserved (or thrown) here, and `work` never declines.
  }
  /** Automatic play, started by the server rather than a browser: reserves and plays the owner's first
   * upcoming song exactly as Play your next pick would. `available` (the owner still exists) is checked
   * on every read; `ready` (the turn is still theirs) only before reserving. Nothing starts for an empty
   * list, a pending review or a song whose source is not connected. Resolves true once it played. */
  playFirstFor(ownerId: string, checks: { available: () => boolean; ready: () => boolean }, work: (selection: SavedSelection, entryId: string) => Promise<string | null>) {
    return this.track((async () => {
      ownerId = input(id, ownerId);
      const result = await this.playReserved(ownerId, async () => checks.available() ? await this.store.load(ownerId) ?? undefined : undefined, state => {
        const head = state.order[0];
        if (!head || state.pendingPlay || !checks.ready() || this.sourceAvailable?.(this.find(state, head).selection) === false) return undefined;
        return head;
      }, async (selection, entryId) => {
        const playbackId = await work(selection, entryId);
        return playbackId === null ? null : { playbackId, value: undefined };
      });
      return Boolean(result);
    })());
  }
  /** Reserves one upcoming entry durably, then releases the owner lane during audio work. Never retries audio.
   * `work` returns null only when it sent no audio command: the entry then stays first, without a review. */
  private async playReserved<T>(ownerId: string, load: () => Promise<PreparationState | undefined>, choose: (state: PreparationState) => string | undefined,
    work: (selection: SavedSelection, entryId: string) => Promise<{ playbackId: string; value: T } | null>) {
    const reserved = await this.serial(ownerId, async () => {
      const state = await load(); const entryId = state && choose(state);
      if (!state || entryId === undefined) return undefined;
      if (state.pendingPlay) throw new AppError(409, 'Review the previous play attempt before playing again.');
      const entry = this.find(state, entryId);
      if (entry.playbackIds.length >= 1000) throw new AppError(409, 'Playback history is full. The saved entry was kept.');
      state.pendingPlay = { entryId, startedAt: this.now() }; state.revision++;
      // Marked before the save, so every device sees a start in progress rather than a review.
      this.playing.add(ownerId);
      try { await this.save(state); } catch (error) { this.playing.delete(ownerId); throw error; }
      return { entryId, selection: structuredClone(entry.selection) };
    });
    if (!reserved) return undefined;
    const { entryId } = reserved; let settled = false;
    try {
      // A failed acknowledgement does not prove no audio started: leave the durable
      // marker for explicit review if work throws or the process exits here.
      const result = await work(reserved.selection, entryId);
      return await this.serial(ownerId, async () => {
        if (!result) {
          const state = await load();
          if (state?.pendingPlay?.entryId === entryId) { delete state.pendingPlay; state.revision++; await this.save(state); }
          settled = true; return undefined;
        }
        try {
          const state = await load();
          if (!state || state.pendingPlay?.entryId !== entryId || state.order[0] !== entryId) throw new Error('Saved-play reservation changed.');
          const entry = this.find(state, entryId);
          entry.state = 'played'; entry.playedAt = this.now(); entry.playbackIds.push(input(id, result.playbackId));
          state.order = state.order.filter(key => key !== entryId); delete state.pendingPlay; state.revision++;
          await this.save(state); settled = true; return { value: result.value, preparation: this.view(state), warning: undefined };
        }
        catch {
          let preparation: PreparationView | undefined;
          try { const state = await load(); preparation = state && this.view(state); } catch { /* Audio succeeded; report bookkeeping uncertainty separately. */ }
          return { value: result.value, preparation, warning: 'Playback started, but the saved-list update could not be confirmed. Check the list and player before choosing Play again.' };
        }
      });
    } finally {
      this.playing.delete(ownerId);
      // The retained reservation now needs review on every device, not "starting".
      if (!settled) void this.serial(ownerId, () => this.notifyIdentity(ownerId)).catch(() => {});
    }
  }
  async move(credential: string, operation: PreparationOperation, entryId: string, beforeId: string | null) {
    entryId = input(id, entryId); beforeId = input(id.nullable(), beforeId);
    return this.mutate(credential, operation, 'move', { entryId, beforeId }, state => {
      // A song played or removed since it was dragged has nothing left to reorder.
      if (this.find(state, entryId).state !== 'upcoming') return entryId;
      if (beforeId !== null && this.find(state, beforeId).state !== 'upcoming') throw new AppError(409, 'Only upcoming entries can be reordered.');
      if (entryId !== beforeId) {
        state.order = state.order.filter(key => key !== entryId);
        state.order.splice(beforeId === null ? state.order.length : state.order.indexOf(beforeId), 0, entryId);
      }
      return entryId;
    });
  }
  async remove(credential: string, operation: PreparationOperation, entryId: string) {
    entryId = input(id, entryId);
    return this.mutate(credential, operation, 'remove', { entryId }, state => {
      const entry = this.find(state, entryId);
      // Only an upcoming song is removed: one played meanwhile stays in Previously played.
      if (entry.state === 'upcoming') { entry.state = 'removed'; entry.removedAt = this.now(); state.order = state.order.filter(key => key !== entryId); }
      return entryId;
    });
  }
  async restore(credential: string, operation: PreparationOperation, entryId: string, beforeId: string | null = null) {
    entryId = input(id, entryId); beforeId = input(id.nullable(), beforeId);
    return this.mutate(credential, operation, 'restore', { entryId, beforeId }, state => {
      const entry = this.find(state, entryId); if (entry.state === 'upcoming') return entryId;
      if (beforeId !== null && this.find(state, beforeId).state !== 'upcoming') throw new AppError(409, 'Choose an upcoming entry as the new position.');
      if (state.order.length >= preparationLimits.upcoming) throw new AppError(409, 'Your upcoming list is full. The saved entry was kept.');
      if (state.entries.some(other => other.state === 'upcoming' && fingerprint(other.selection) === fingerprint(entry.selection))) throw new AppError(409, 'This recording is already in your upcoming list.');
      entry.state = 'upcoming'; delete entry.removedAt;
      state.order.splice(beforeId === null ? state.order.length : state.order.indexOf(beforeId), 0, entryId); return entryId;
    });
  }
  /** Internal bootstrap for a server-owned participant binding, never a list selector.
   * Existing authorization aliases stay valid through upgrades and rejoining. */
  async bindParticipant(ownerId: string, credential: string, create = false) {
    const access = identity(credential);
    if (access.ownerId !== input(id, ownerId)) throw new AppError(401, 'Invalid selections binding.');
    return this.serial(ownerId, async () => {
      let state = await this.store.load(ownerId);
      if (!state) {
        if (!create) throw new AppError(503, 'Your playlist could not be read. Nothing was reset.');
        state = { schema: 2, ownerId, revision: 0, credentials: [], entries: [], order: [], receipts: [] };
      }
      if (!state.credentials.some(item => sameHash(item.hash, access.secretHash))) {
        state.credentials.push({ hash: access.secretHash, createdAt: this.now() });
        await this.save(state);
      }
      return { credential, view: this.view(state) };
    });
  }
}
