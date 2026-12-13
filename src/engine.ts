import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { AppError, AUTO_REVEAL_FRACTION, roomSchema, type Role, type Room, type State, type View, type CatalogueProvider, type CatalogueBrowse, type PlaybackProgress, type PlaybackSettings, type Track, type ListeningOrderView, type UserProfile, type AutoplayTarget, type AutoplayMode, type AutoplaySettings, type RoomLogoView, type TurnAction } from './model.js';
import type { Store } from './store.js';
import type { PlaybackAdapter, Upcoming } from './playback.js';
import type { SavedSelection } from './preparations.js';
import { SerialQueue } from './serial.js';
import { background, operation, playbackResolution, remaining, stage } from './operation.js';
import { artworkPath, artworkReference } from './catalogue-references.js';

const secret = () => randomBytes(32).toString('base64url');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const defaultAutoReveal = { enabled: true, revision: 0 };
const defaultAutoplay: AutoplaySettings = { mode: 'off', revision: 0 };
const defaultSecretPlayback = { enabled: true, revision: 0 };
export type EngineChange = 'room' | 'playback' | 'output' | 'identity';
type PlayActor = { kind: 'participant'; credential: string } | { kind: 'autoplay'; target: AutoplayTarget };

export class Engine extends EventEmitter {
  private state: State = { schema: 3, room: null };
  private queue = new SerialQueue();
  /** Identifies this run: room revisions are only comparable within one (playback-only changes are not saved). */
  readonly epoch = randomUUID();
  private audioQueue = new SerialQueue();
  private storageHealthy = true;
  private initialized = false;
  private stopping = false;
  private concealPlayback = false;
  private idlePlaybackId?: string;
  private controlEpoch = 0;
  private invalidationEpoch = 0;
  private startingPlayback?: { id: string; previousId: string | null; turnId: string };
  private revealCheckPending = false;
  private userForSession?: (credential: string) => UserProfile | undefined;
  private pictureForUser?: (id: string) => string | undefined;
  private autoplayNext?: (target: AutoplayTarget) => Promise<unknown>;
  private autoplayRuns = new Set<Promise<unknown>>();

  attachUsers(resolve: (credential: string) => UserProfile | undefined) { this.userForSession = resolve; }
  setUserPictures(resolve: (id: string) => string | undefined) { this.pictureForUser = resolve; }
  /** Called after a song ends naturally, for the participant selected by the playback mode. */
  attachAutoplay(handler: (target: AutoplayTarget) => Promise<unknown>) { this.autoplayNext = handler; }
  identityParticipants() { return structuredClone(this.room().participants); }
  hasLegacyParticipants() { return this.room().participants.some(person => !person.userId); }
  async linkUsers(links: { participantId: string; userId: string }[]) {
    if (!links.length) return;
    await this.transaction(async state => {
      for (const link of links) {
        const person = state.room!.participants.find(p => p.id === link.participantId);
        if (person) person.userId = link.userId;
      }
      const room = state.room!;
      const keep = new Map<string, string>();
      for (const person of [...room.participants].sort((a, b) => Number(b.id === room.currentId) - Number(a.id === room.currentId))) {
        if (person.userId && !keep.has(person.userId)) keep.set(person.userId, person.id);
      }
      room.participants = room.participants.filter(person => !person.userId || keep.get(person.userId) === person.id);
      room.active = room.active.filter(id => room.participants.some(person => person.id === id));
    });
  }
  async joinUser(userId: string, credential: string) {
    return this.transaction(async state => {
      const user = this.userForSession?.(credential);
      if (!user || user.id !== userId) throw new AppError(401, 'Select your name and enter your PIN.');
      const room = state.room!;
      if (room.participants.some(p => p.userId === userId)) return;
      if (room.participants.length >= 100) throw new AppError(409, 'This room is full.');
      room.participants.push({ id: userId, userId, nickname: user.nickname, credentialHash: '' }); room.active.push(userId);
      if (!room.currentId) { room.currentId = userId; room.turnId = randomUUID(); }
    });
  }

  constructor(private store: Store, readonly adapter: PlaybackAdapter, private guestUrl: string, private catalogue?: CatalogueProvider) {
    super();
    this.setMaxListeners(0); // Multiple phones/displays subscribe; HTTP caps the actual stream count.
    adapter.onComplete = id => {
      // The adapter releases ownership before the turn commit. Do not flash
      // "playing" again if an output update arrives in between.
      if (this.state.room?.playback?.id === id && this.state.room.playback.status === 'playing') this.idlePlaybackId = id;
      void this.complete(id).catch(() => { this.emit('change'); });
    };
    adapter.onProgress = () => {
      const id = this.state.room?.playback?.id;
      const idle = id && adapter.idle?.(id) ? id : undefined;
      const changed = this.idlePlaybackId !== idle;
      this.idlePlaybackId = idle;
      // Listening-order streams omit telemetry but need transport changes.
      this.emit('change', changed ? 'room' : 'playback'); this.scheduleAutoReveal();
    };
    adapter.onInvalidated = id => {
      if (id !== this.startingPlayback?.id && id !== this.state.room?.playback?.id) return;
      this.invalidationEpoch++;
      const affectedId = this.startingPlayback?.id === id ? this.startingPlayback.previousId : id;
      const affectedTurn = this.startingPlayback?.id === id ? this.startingPlayback.turnId : this.state.room?.turnId;
      this.concealPlayback = true; this.emit('change');
      // The app already lost this playback; a failed save must not touch other audio.
      void this.commitInBackground(room => {
        if (!affectedId || room.playback?.id !== affectedId || room.turnId !== affectedTurn) return false;
        room.playback = null;
      }, { stopOnFailure: false }).catch(this.failClosed);
    };
    adapter.onStatus = (id, status) => {
      const epoch = this.controlEpoch;
      void this.commitInBackground(room => {
        if (room.playback?.id !== id || room.playback.status === 'stopped' || room.playback.status === status || epoch !== this.controlEpoch) return false;
        room.playback.status = status;
      }).catch(this.failClosed);
    };
  }
  /** A playback change that could not even be queued leaves saved state uncertain. */
  private failClosed = () => { this.storageHealthy = false; this.emit('change'); };
  /** Saves a background room change; `apply` returns false to skip. */
  private commitInBackground(apply: (room: Room) => boolean | void, options?: { stopOnFailure: boolean }): Promise<boolean> {
    return background(() => this.serial(async () => {
      const next = structuredClone(this.state);
      if (apply(next.room!) === false) return false;
      next.room!.revision++;
      return this.commit(next, options);
    }));
  }
  /** The only place room state is persisted. A failed save disables controls and, unless
   * the caller opts out, stops the app-owned song so it cannot continue unrecorded. */
  /** What must survive a restart. Startup discards playback (init), so its state and the revision bump it
   * caused are not part of it. */
  private static durable(state: State) {
    return JSON.stringify({ ...state, room: state.room && { ...state.room, playback: null, revision: 0 } });
  }
  private async commit(next: State, { stopOnFailure = true } = {}): Promise<boolean> {
    // Play, pause, resume, seek, reveal and stop change only playback: keep them in memory, without a disk
    // write and fsync inside the room lane. Views carry this run's epoch, so clients never compare revisions
    // with a restarted server that did not keep these increments.
    if (Engine.durable(next) === Engine.durable(this.state)) { this.state = next; this.emit('change'); return true; }
    try { await this.store.save(next); this.state = next; return true; }
    catch { this.storageHealthy = false; if (stopOnFailure) await this.adapter.control('stop').catch(() => {}); return false; }
    finally { this.emit('change'); }
  }
  get ready(): boolean { return this.adapter.connected && this.storageHealthy; }
  get playbackAvailable(): boolean { return this.ready && this.catalogueState.playbackAvailable; }
  get live(): boolean { return this.initialized && !this.stopping; }
  get storageAvailable(): boolean { return this.storageHealthy; }
  beginShutdown() { this.stopping = true; }
  async drain() {
    do { await Promise.allSettled([...this.autoplayRuns]); await this.audioQueue.drain(); await this.queue.drain(); } while (this.autoplayRuns.size);
  }
  setGuestOrigin(origin: string) { this.guestUrl = origin; this.emit('change'); }
  playbackSettings(): PlaybackSettings { return { ...(this.room().autoReveal ?? defaultAutoReveal) }; }
  async setAutoReveal(enabled: boolean, revision: number): Promise<PlaybackSettings> {
    await this.transaction(async state => {
      const room = this.room(state); const current = room.autoReveal ?? defaultAutoReveal;
      if (current.revision !== revision) throw new AppError(409, 'Playback settings changed. Refresh them before trying again.');
      room.autoReveal = { enabled, revision: current.revision + 1 };
    });
    this.scheduleAutoReveal();
    return this.playbackSettings();
  }
  autoplaySettings(): AutoplaySettings { return { ...(this.room().autoplay ?? defaultAutoplay) }; }
  /** Switching it on never starts music; it applies from the next song that ends. */
  async setAutoplay(mode: AutoplayMode, revision: number): Promise<AutoplaySettings> {
    await this.transaction(async state => {
      const room = this.room(state); const current = room.autoplay ?? defaultAutoplay;
      if (current.revision !== revision) throw new AppError(409, 'Playback settings changed. Refresh them before trying again.');
      room.autoplay = { mode, revision: current.revision + 1 };
    });
    return this.autoplaySettings();
  }
  secretPlaybackSettings(): PlaybackSettings { return { ...(this.room().secretPlayback ?? defaultSecretPlayback) }; }
  /** Switching it off reveals the current song in the same save. Switching it on never hides a song
   * already shown; the next song starts hidden. */
  async setSecretPlayback(enabled: boolean, revision: number): Promise<PlaybackSettings> {
    await this.transaction(async state => {
      const room = this.room(state); const current = room.secretPlayback ?? defaultSecretPlayback;
      if (current.revision !== revision) throw new AppError(409, 'Playback settings changed. Refresh them before trying again.');
      room.secretPlayback = { enabled, revision: current.revision + 1 };
      if (!enabled && room.playback) room.playback.revealed = true;
    });
    return this.secretPlaybackSettings();
  }
  /** Automatic reveal only means something while songs start hidden. */
  private autoRevealOn(room: Room) { return room.autoReveal?.enabled !== false && room.secretPlayback?.enabled !== false; }
  /** The same completion, seat, user and policy; even changing away and back cancels a pending start. */
  private autoplayAllowed(room: Room, target: AutoplayTarget) {
    return target.mode !== 'off' && room.autoplay?.mode === target.mode && room.autoplay.revision === target.settingsRevision &&
      room.turnId === target.turnId && room.currentId === target.participantId &&
      room.participants.some(person => person.id === target.participantId && person.userId === target.userId);
  }
  /** A cheap check before reserving a saved song; `autoplay` checks again inside the audio lane. */
  autoplayReady(target: AutoplayTarget) {
    const room = this.state.room;
    return Boolean(this.live && this.playbackAvailable && !this.concealPlayback && !this.startingPlayback && room && !room.playback && this.autoplayAllowed(room, target));
  }
  private autoplayTarget(room: Room): AutoplayTarget | undefined {
    const settings = room.autoplay ?? defaultAutoplay;
    if (settings.mode === 'off' || !room.currentId || room.playback) return;
    const userId = room.participants.find(person => person.id === room.currentId)?.userId;
    return userId ? { turnId: room.turnId, participantId: room.currentId, userId, mode: settings.mode, settingsRevision: settings.revision } : undefined;
  }
  private startAutoplay(target: AutoplayTarget) {
    const next = this.autoplayNext; if (!next || !this.live) return;
    this.runAutoplay(() => next(target));
  }
  runAutoplay(work: () => Promise<unknown>) {
    // Outside any request or monitoring deadline: it gets its own operation budget.
    const run = background(work).catch(() => {});
    this.autoplayRuns.add(run); void run.finally(() => this.autoplayRuns.delete(run));
  }
  /** The future seat is private server state. Never project its selection into a view. */
  rollingPlan() {
    const room = this.state.room;
    if (!this.live || !this.playbackAvailable || this.concealPlayback || !room?.playback ||
        room.playback.status === 'stopped' || this.idlePlaybackId === room.playback.id) return;
    const mode = room.autoplay?.mode ?? 'off';
    const participantId = mode === 'off' ? null : mode === 'same-participant' ? room.currentId : this.nextId(room);
    const userId = participantId && room.participants.find(p => p.id === participantId)?.userId;
    return { id: room.playback.id, revision: room.autoplay?.revision, status: room.playback.status,
      target: participantId && userId ? { participantId, userId, context: `${room.id}:${participantId}` } : undefined };
  }
  /** Serialize a verified MA handoff with Play/Stop/Skip. No second Play, intermediate idle
   * turn, or stop of the successor. Its seat follows the committed song, not a later preference. */
  async transition(previous: string, next: Upcoming, adopt: (id: string) => Promise<Track | undefined>,
    available: () => boolean, record: (id: string) => Promise<void>) {
    const fallback = await this.audio(async () => {
      const eligible = (room: Room) => this.live && this.ready && room.playback?.id === previous && room.playback.status === 'playing';
      if (!eligible(this.room())) return;
      const id = randomUUID();
      const track = await adopt(id);
      if (!track) return;
      const epoch = this.invalidationEpoch;
      const present = (room: Room) => available() && room.participants.some(p => p.id === next.participantId && p.userId === next.userId);
      // MA may already have buffered this item when its owner was paused.
      // Stop only after verifying ownership; never take the song from their list.
      const paused = this.room().participants.some(p => p.id === next.participantId && p.turnsPaused);
      try {
        if (paused) {
          await this.adapter.control('stop');
          return await this.commitCompletion(previous);
        }
        if (!present(this.room())) throw new AppError(409, 'The playlist owner changed.');
        await record(id);
        await this.transaction(async state => {
          const room = this.room(state);
          if (!eligible(room) || epoch !== this.invalidationEpoch || !present(room)) {
            throw new AppError(409, 'The next participant is no longer available.');
          }
          room.currentId = next.participantId; room.turnId = randomUUID();
          room.playback = { id, turnId: room.turnId, track, status: 'playing', revealed: room.secretPlayback?.enabled === false };
        }, true);
      } catch {
        // The new audio was confirmed, but cannot be assigned to this room.
        if (!paused && this.storageHealthy) await this.adapter.control('stop').catch(() => {});
        await this.commitInBackground(room => {
          if (room.playback?.id !== previous) return false;
          room.playback = null;
        }, { stopOnFailure: false });
      }
    });
    if (fallback) this.startAutoplay(fallback);
  }
  private autoRevealEligible(id?: string) {
    const room = this.state.room; const playback = room?.playback;
    if (!this.live || !this.playbackAvailable || this.concealPlayback || this.startingPlayback || !room || !this.autoRevealOn(room) || !playback || playback.revealed || playback.status === 'stopped' || playback.turnId !== room.turnId || (id !== undefined && playback.id !== id)) return false;
    const sample = this.adapter.progress?.(playback.id);
    const duration = sample?.duration || playback.track.duration;
    return Boolean(sample && Number.isFinite(sample.elapsed) && Number.isFinite(duration) && duration > 0 && sample.elapsed / duration >= AUTO_REVEAL_FRACTION);
  }
  private scheduleAutoReveal() {
    if (this.revealCheckPending || !this.autoRevealEligible()) return;
    const id = this.state.room!.playback!.id;
    this.revealCheckPending = true;
    // Recheck identity, setting, ownership and progress after any queued work. A failed
    // reveal keeps the song playing; one that cannot be queued retries on the next sample.
    void this.commitInBackground(room => {
      if (!this.autoRevealEligible(id)) return false;
      room.playback!.revealed = true;
    }, { stopOnFailure: false }).catch(() => {}).finally(() => { this.revealCheckPending = false; });
  }
  private get catalogueState() {
    return this.catalogue?.configured ? { configured: true, playbackAvailable: this.catalogue.playbackAvailable ?? false, revision: this.catalogue.catalogueRevision ?? this.catalogue.configurationRevision ?? 0 }
      // Without Music Assistant there is no music to find or play. An engine built without a catalogue
      // provider (unit tests only; the app always has one) plays straight through its adapter.
      : { configured: false, playbackAvailable: !this.catalogue };
  }
  async init(): Promise<void> {
    this.state = await this.store.load();
    this.state.room ??= { id: randomUUID(), revision: 0, turnId: randomUUID(), participants: [], active: [], currentId: null, playback: null };
    this.state.room = roomSchema.parse(this.state.room);
    // Keep the room and memberships, but invalidate pending playback actions on restart.
    this.state.room.turnId = randomUUID(); this.state.room.playback = null; this.state.room.revision++;
    await this.store.save(this.state);
    this.initialized = true;
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    return this.queue.run(work, 'engine');
  }
  private audio<T>(work: () => Promise<T>) {
    return this.audioQueue.run(() => { remaining(Infinity); return work(); }, 'engine-playback');
  }
  private inspect<T>(work: (room: Room) => T) {
    return this.serial(async () => {
      remaining(Infinity);
      if (!this.ready) throw new AppError(503, 'Playback or storage connectivity is uncertain. Controls are disabled.');
      return work(this.room());
    });
  }
  /** Commits a changed room. An unchanged room (e.g. an existing member rejoining) is neither saved nor re-versioned. */
  private async transaction<T>(work: (state: State) => Promise<T>, playback = false): Promise<T> {
    return this.serial(async () => {
      remaining(Infinity);
      if (!this.storageHealthy || playback && !this.adapter.connected) throw new AppError(503, 'Playback or storage connectivity is uncertain. Controls are disabled.');
      const before = JSON.stringify(this.state.room);
      const state = structuredClone(this.state); const result = await work(state);
      const room = this.room(state);
      if (JSON.stringify(room) === before) return result;
      room.revision++; roomSchema.parse(room);
      if (!await this.commit(state)) throw new AppError(503, 'State could not be saved. Controls are disabled; restart after fixing storage.');
      return result;
    });
  }
  private room(state = this.state): Room {
    if (!state.room) throw new AppError(503, 'The Doom Room is not ready.');
    return state.room;
  }
  private participant(credential: string, room = this.room()) {
    const user = this.userForSession?.(credential);
    const digest = hash(credential); const participant = room.participants.find(p => p.userId ? p.userId === user?.id : p.credentialHash === digest);
    if (!participant) throw new AppError(401, 'Join the Doom Room to continue.');
    return participant;
  }
  private current(credential: string, turnId: string, room: Room) {
    const participant = this.participant(credential, room);
    if (room.turnId !== turnId) throw new AppError(409, 'The turn changed. Refresh your view and try again.');
    if (room.currentId !== participant.id) throw new AppError(403, 'Only the current participant can do that.');
    return participant;
  }
  private expected(room: Room, revision: number): void {
    if (room.revision !== revision) throw new AppError(409, 'The room changed. Review the updated view and try again.');
  }
  private expectedPlayback(room: Room, id: string | null): void {
    if ((room.playback?.id ?? null) !== id) throw new AppError(409, 'The playback changed. Review the current track and try again.');
  }
  private rotate(room: Room, target = this.nextId(room)): void {
    room.currentId = target;
    room.turnId = randomUUID(); room.playback = null;
  }
  /** Public names by participant ID; never credentials or selections. */
  private people(room: Room) {
    const people = new Map(room.participants.map(({ id, nickname, userId, turnsPaused }) => {
      const avatarUrl = userId ? this.pictureForUser?.(userId) : undefined;
      return [id, { id, nickname, ...(avatarUrl ? { avatarUrl } : {}), ...(turnsPaused ? { turnsPaused } : {}) }];
    }));
    return (id: string | null) => id ? people.get(id) ?? null : null;
  }
  /** Start just after the current seat, even when it has just been paused. */
  private following(room: Room) {
    const start = room.active.indexOf(room.currentId ?? '') + 1;
    const paused = new Set(room.participants.filter(p => p.turnsPaused).map(p => p.id));
    return [...room.active.slice(start), ...room.active.slice(0, start)].filter(id => !paused.has(id));
  }
  private nextId(room: Room) {
    return this.following(room)[0] ?? null;
  }
  listeningOrder(): ListeningOrderView {
    const room = this.room(); const person = this.people(room);
    return { epoch: this.epoch, roomId: room.id, revision: room.revision, current: person(room.currentId), next: person(this.nextId(room)),
      rotation: room.active.map(id => person(id)!), playbackStatus: this.playbackStatus(room) };
  }
  private onlineSharing?: () => { guestAccess: NonNullable<View['guestAccess']>; joinUrl?: string; displayUrl?: string } | undefined;
  setOnlineSharing(provider: NonNullable<Engine['onlineSharing']>) { this.onlineSharing = provider; }
  private roomLogo?: () => RoomLogoView | null;
  setRoomLogo(provider: NonNullable<Engine['roomLogo']>) { this.roomLogo = provider; }
  view(role: Role): View {
    // MA reports idle before confirming completion. Keep the playback ID for stale
    // command checks, but never animate the old song or show its reset position.
    const stored = this.room();
    const idle = stored.playback && this.idlePlaybackId === stored.playback.id;
    const room: Room = idle ? { ...stored, playback: { ...stored.playback!, status: 'stopped' } } : stored;
    if (role.kind === 'participant') this.participant(role.credential, room);
    const person = this.people(room);
    const following = this.following(room);
    const base: View = { epoch: this.epoch, connected: this.ready, roomId: room.id, logo: this.roomLogo?.() ?? null,
      playbackAvailable: this.playbackAvailable, playbackStatus: this.playbackStatus(room),
      ...(role.kind !== 'display' && this.catalogue?.configured ? { output: this.catalogue.output } : {}),
      revision: room.revision, turnId: room.turnId, current: person(room.currentId), next: person(following[0] ?? null),
      rotation: room.active.map(id => person(id)!), // Names/order only, never selections or credentials.
      ...(role.kind !== 'display' && this.adapter.issue ? { playbackIssue: this.adapter.issue,
        ...(this.adapter.problem ? { playbackProblem: { ...this.adapter.problem } } : {}) } : {}) };
    const guestUrl = this.catalogue?.guestOrigin || this.guestUrl;
    const online = this.onlineSharing?.();
    const guestAccess = online?.guestAccess ?? this.catalogue?.guestAccess;
    const joinUrl = online ? online.joinUrl : guestAccess && guestAccess.status !== 'ready' ? undefined : `${guestUrl}/join`;
    if (role.kind === 'host') {
      const playback = base.playbackStatus !== 'unavailable' ? room.playback : null;
      return { ...base, active: room.active.map(id => person(id)!), volume: this.adapter.volume,
        hostPlayback: playback ? { id: playback.id, status: playback.status, revealed: playback.revealed } : null,
        progress: playback && playback.status !== 'stopped' ? this.progress(room, playback.revealed) : undefined,
        guestAccess, joinUrl, displayUrl: online ? online.displayUrl : joinUrl ? `${guestUrl}/display` : undefined };
    }
    if (role.kind === 'display') {
      const revealed = Boolean(!idle && room.playback?.revealed && !this.concealPlayback && this.ready);
      const track = room.playback ? structuredClone(room.playback.track) : undefined;
      if (track && room.playback) {
        delete track.artworkIdentity; delete track.artistArtworkIdentity;
        for (const kind of ['artwork', 'artistArtwork'] as const) if (track[kind]?.startsWith(artworkPath)) track[kind] = `/api/display/artwork/${room.playback.id}/${kind}`;
      }
      const streamInfo = room.playback && this.ready && !this.concealPlayback && (base.playbackStatus === 'playing' || base.playbackStatus === 'paused')
        ? this.adapter.streamInfo?.(room.playback.id) : undefined;
      return { ...base, guestAccess, joinUrl, progress: this.progress(room, revealed), streamInfo, nowPlaying: revealed && track
        ? { revealed: true, track } : { revealed: false } };
    }
    const me = this.participant(role.credential, room); const myTurn = room.currentId === me.id;
    const turnsUntil = me.turnsPaused ? null : myTurn ? 0 : following.indexOf(me.id) + 1;
    return { ...base, me: person(me.id)!, myTurn, catalogue: this.catalogueState, secretPlayback: room.secretPlayback?.enabled !== false,
      songEnd: (room.autoplay ?? defaultAutoplay).mode,
      ...(this.userForSession ? { user: this.userForSession(role.credential) } : {}),
      position: { seat: room.active.indexOf(me.id) + 1, total: room.active.length, turnsUntil },
      ...(myTurn ? { ownPlayback: structuredClone(room.playback), progress: this.progress(room, true), volume: this.adapter.volume } : {}) };
  }
  private playbackStatus(room: Room): NonNullable<View['playbackStatus']> {
    if (!this.playbackAvailable || this.concealPlayback && room.playback) return 'unavailable';
    if (room.playback && this.idlePlaybackId === room.playback.id) return 'idle';
    return room.playback?.status === 'playing' ? 'playing' : room.playback?.status === 'paused' ? 'paused' : 'idle';
  }
  private progress(room: Room, times: boolean): PlaybackProgress | undefined {
    const playback = room.playback; if (!playback || !this.ready || this.concealPlayback || this.idlePlaybackId === playback.id) return;
    const sample = this.adapter.progress?.(playback.id); const duration = sample?.duration || playback.track.duration;
    const fraction = sample && duration > 0 ? Math.round(Math.max(0, Math.min(1, sample.elapsed / duration)) * 1000) / 1000 : null;
    return { id: playback.id, status: playback.status, fraction,
      ...(this.autoRevealOn(room) && !playback.revealed && playback.status !== 'stopped' && Number.isFinite(duration) && duration > 0 && sample && Number.isFinite(sample.elapsed) ? { autoRevealAt: AUTO_REVEAL_FRACTION } : {}),
      ...(times ? { ...(sample ? { elapsed: Math.min(duration || Infinity, Math.max(0, sample.elapsed)) } : {}), duration } : {}) };
  }
  catalogueContext(credential: string): string {
    const room = this.room(); const member = this.participant(credential, room); return `${room.id}:${member.id}`;
  }
  displayArtwork(playbackId: string, kind: 'artwork' | 'artistArtwork') {
    const room = this.room();
    if (!this.ready || this.concealPlayback || !room.playback?.revealed || room.playback.id !== playbackId) throw new AppError(403, 'This artwork is not revealed.');
    const reference = artworkReference(room.playback.track[kind]);
    if (!reference) throw new AppError(404, 'Artwork unavailable.');
    return { reference, context: `${room.id}:${room.currentId}` };
  }
  /** Backend-only input for encrypted prefetch; never exposes clear images early. */
  displayArtworkTarget() {
    const room = this.state.room; const playback = room?.playback;
    if (!room || !this.ready || this.concealPlayback || !playback || playback.status === 'stopped') return;
    const references: Partial<Record<'artwork' | 'artistArtwork', string>> = {};
    for (const kind of ['artwork', 'artistArtwork'] as const) {
      const reference = artworkReference(playback.track[kind]);
      if (reference) references[kind] = reference;
    }
    return { playbackId: playback.id, context: `${room.id}:${room.currentId}`, references };
  }
  async setVolume(level: number, turnId: string | null, credential?: string, playbackId?: string, volumeRevision?: string) {
    return operation('volume', () => this.audio(async () => {
      await this.inspect(() => {
        if (!Number.isInteger(level) || level < 0 || level > 100) throw new AppError(400, 'Choose a volume from 0 to 100.');
        if ((this.state.room?.turnId ?? null) !== turnId) throw new AppError(409, 'The turn changed. Review the current volume.');
        if (volumeRevision !== undefined && volumeRevision !== this.adapter.volume?.revision) throw new AppError(409, 'The volume destination changed. Refresh before trying again.');
        if (credential !== undefined) {
          const room = this.room(); this.current(credential, turnId!, room); this.expectedPlayback(room, playbackId ?? null);
          if (!room.playback || room.playback.status === 'stopped') throw new AppError(409, 'Play a track before changing volume.');
        }
        if (!this.adapter.setVolume || !this.adapter.volume?.available) throw new AppError(422, 'Volume control is unavailable for this destination.');
      });
      await this.adapter.setVolume!(level, credential !== undefined ? playbackId : undefined); this.emit('change');
    }));
  }
  async join(nickname: string, existingCredential?: string): Promise<string> {
    return this.transaction(async state => {
      const room = this.room(state);
      if (existingCredential && room.participants.some(p => p.credentialHash === hash(existingCredential))) return existingCredential;
      const name = nickname.trim();
      if (!name || name.length > 40 || /[\x00-\x1f\x7f]/.test(name)) throw new AppError(400, 'Enter a display name of 1–40 characters without control characters.');
      if (room.participants.length >= 100) throw new AppError(409, 'This room is full.');
      const credential = secret(); const id = randomUUID();
      room.participants.push({ id, nickname: name, credentialHash: hash(credential) }); room.active.push(id);
      if (!room.currentId) { room.currentId = id; room.turnId = randomUUID(); }
      return credential;
    });
  }
  async reorder(ids: string[], revision: number): Promise<void> {
    return this.transaction(async state => {
      const room = this.room(state); this.expected(room, revision);
      if (ids.length !== room.active.length || new Set(ids).size !== ids.length || ids.some(id => !room.active.includes(id))) throw new AppError(400, 'The order must contain every active participant exactly once.');
      room.active = ids;
    });
  }
  async advance(turnId: string, credential?: string): Promise<void> {
    return operation('finish', () => this.audio(async () => {
      const check = (room: Room) => {
        if (credential !== undefined) this.current(credential, turnId, room);
        if (room.turnId !== turnId) throw new AppError(409, 'The turn changed. Refresh your view and try again.');
        if (!room.currentId) throw new AppError(409, 'No participant is taking turns.');
      };
      await this.inspect(check);
      await this.adapter.control('stop');
      await this.transaction(async state => { const room = this.room(state); check(room); this.rotate(room); });
    }));
  }
  /** A host changes the turn or a seat's eligibility, never the saved order. */
  async manageTurn(id: string, action: TurnAction, turnId: string, revision: number): Promise<void> {
    return operation('manage-turn', () => this.audio(async () => {
      const endsTurn = await this.inspect(room => {
        this.expected(room, revision);
        if (room.turnId !== turnId) throw new AppError(409, 'The turn changed. Review the listening order.');
        const person = room.participants.find(p => p.id === id);
        if (!person) throw new AppError(404, 'Participant not found.');
        if (Boolean(person.turnsPaused) !== (action === 'resume')) throw new AppError(409, 'Review this participant’s turn status.');
        if (action === 'give' && room.currentId === id) throw new AppError(409, 'It is already their turn.');
        return action === 'give' || room.currentId === id;
      });
      if (endsTurn) await this.adapter.control('stop');
      const applied = await this.transaction(async state => {
        const room = this.room(state);
        if (room.turnId !== turnId) throw new AppError(409, 'The turn changed. Review the listening order.');
        const person = room.participants.find(p => p.id === id);
        // A waiting listener may have been removed while the speaker was stopping.
        if (!person) {
          if (endsTurn) room.playback = null;
          return false;
        }
        if (action === 'give') this.rotate(room, id);
        else if (action === 'pause') {
          person.turnsPaused = true;
          if (room.currentId === id) this.rotate(room);
        } else {
          delete person.turnsPaused;
          if (!room.currentId) this.rotate(room, id);
        }
        return true;
      });
      if (!applied) throw new AppError(409, 'The participant left the listening order.');
    }));
  }
  async remove(id: string, revision: number): Promise<void> {
    const remove = (room: Room) => {
      room.active = room.active.filter(p => p !== id); room.participants = room.participants.filter(p => p.id !== id);
    };
    return operation('remove', () => this.room().currentId !== id ? this.transaction(async state => {
      const room = this.room(state); this.expected(room, revision);
      if (!room.participants.some(p => p.id === id)) throw new AppError(404, 'Participant not found.');
      if (room.currentId === id) throw new AppError(409, 'The current participant changed. Review the listening order.');
      remove(room);
    }) : this.audio(async () => {
      const turnId = await this.inspect(room => {
        this.expected(room, revision);
        if (room.currentId !== id) throw new AppError(409, 'The current participant changed. Review the listening order.');
        return room.turnId;
      });
      await this.adapter.control('stop');
      await this.transaction(async state => {
        const room = this.room(state);
        if (room.turnId !== turnId || room.currentId !== id) throw new AppError(409, 'The turn changed. Review the listening order.');
        this.rotate(room); if (room.currentId === id) room.currentId = null; remove(room);
      });
    }));
  }
  /** User access is revoked first; fence any join already committing before removing its seat.
   * Only removing the current seat needs playback connectivity (to stop its song). */
  async removeUser(userId: string) {
    const seat = await this.serial(async () => {
      const room = this.room(); return { person: room.participants.find(person => person.userId === userId), revision: room.revision };
    });
    if (seat.person) await this.remove(seat.person.id, seat.revision);
  }
  /** The only way to find music: artists matching a search, an artist's albums, then an album's tracks. */
  async browse(credential: string, kind: 'artists' | 'albums' | 'tracks', value: string): Promise<CatalogueBrowse> {
    if (!this.storageHealthy) throw new AppError(503, 'Room storage is unavailable.');
    const room = this.room(); const member = this.participant(credential, room); const context = `${room.id}:${member.id}`;
    const catalogue = this.catalogueState;
    if (!this.catalogue?.configured || !this.catalogue.browse) throw new AppError(422, 'Finding music requires a Music Assistant connection. Ask the host to connect it in Settings.');
    const result = await this.catalogue.browse(kind, value, context);
    const latest = this.room(); const currentMember = this.participant(credential, latest);
    if (`${latest.id}:${currentMember.id}` !== context) throw new AppError(401, 'Room membership changed. Join again.');
    if (catalogue.configured !== this.catalogueState.configured || catalogue.revision !== this.catalogueState.revision) throw new AppError(409, 'The catalogue connection changed. Browse again.');
    return { ...result, playbackAvailable: this.catalogueState.playbackAvailable };
  }
  async play(credential: string, turnId: string, previousPlaybackId: string | null, trackId: string): Promise<void> {
    await operation('play', () => this.playSelection({ kind: 'participant', credential }, turnId, previousPlaybackId, context => this.adapter.resolve(trackId, context)));
  }
  async playPrepared(credential: string, turnId: string, previousPlaybackId: string | null, selection: SavedSelection, entryId: string): Promise<string> {
    if (!this.adapter.resolveSaved) throw new AppError(422, 'Saved-track playback is unavailable.');
    return operation('prepared-play', () => this.playSelection({ kind: 'participant', credential }, turnId, previousPlaybackId, context => this.adapter.resolveSaved!(selection, context, `prepared:${entryId}`)));
  }
  /** Automatic play: the first saved song of the person selected when a song ended. The same
   * checks as Play run inside the audio lane. Returns null when no audio command was sent, so the
   * saved song can stay first in their list; a failure after that keeps the usual review. */
  async autoplay(target: AutoplayTarget, selection: SavedSelection, entryId: string): Promise<string | null> {
    if (!this.adapter.resolveSaved) return null;
    const attempt = { audio: false };
    try {
      return await operation('autoplay', () => this.playSelection({ kind: 'autoplay', target }, target.turnId, null,
        context => this.adapter.resolveSaved!(selection, context, `prepared:${entryId}`), attempt));
    } catch (error) { if (attempt.audio) throw error; return null; }
  }
  private async playSelection(actor: PlayActor, turnId: string, previousPlaybackId: string | null, resolve: (context: string) => Promise<Track>, attempt?: { audio: boolean }): Promise<string> {
    return this.audio(async () => {
      const member = (room: Room) => actor.kind === 'participant' ? this.participant(actor.credential, room).id : actor.target.participantId;
      const check = (room: Room) => {
        if (actor.kind === 'participant') this.current(actor.credential, turnId, room);
        else if (!this.autoplayAllowed(room, actor.target)) throw new AppError(409, 'The turn or the automatic play setting changed.');
        this.expectedPlayback(room, previousPlaybackId);
      };
      const context = await this.inspect(room => {
        check(room);
        if (this.catalogue && !this.catalogue.configured) throw new AppError(422, 'Connect Music Assistant in Settings before playing.');
        if (this.catalogue?.configured && !this.catalogue.playbackAvailable) {
          if (this.catalogue.output?.name) throw new AppError(409, 'The selected speaker is not ready. Check its status in host settings and try again.');
          throw new AppError(422, 'Choose a speaker or group in Settings before playing.');
        }
        return `${room.id}:${member(room)}`;
      });
      const track = await stage('resolve', () => playbackResolution(() => resolve(context))); const id = randomUUID();
      const concealed = this.concealPlayback; const epoch = this.invalidationEpoch;
      try {
        await this.inspect(room => {
          check(room);
          if (`${room.id}:${member(room)}` !== context) throw new AppError(409, 'Room membership changed during lookup.');
          this.startingPlayback = { id, previousId: previousPlaybackId, turnId }; this.concealPlayback = true; this.emit('change');
        });
      } catch (error) { this.adapter.discardSelection?.(track); throw error; }
      let started = false;
      try {
        if (attempt) attempt.audio = true;
        await this.adapter.play(track, id); started = true;
        await this.transaction(async state => {
          const room = this.room(state); check(room);
          if (epoch !== this.invalidationEpoch) throw new AppError(409, 'Playback changed while the track was starting.');
          room.playback = { id, turnId, track, status: 'playing', revealed: room.secretPlayback?.enabled === false };
        }, true);
      }
      catch (error) {
        if (started) await this.adapter.control('stop').catch(() => {});
        // Rejected preflight leaves the old playback intact. An ownership invalidation
        // or uncertain adapter must keep it concealed, even if the replacement failed.
        if (epoch === this.invalidationEpoch && this.ready) { this.concealPlayback = concealed; this.emit('change'); }
        throw error;
      } finally { this.startingPlayback = undefined; }
      this.concealPlayback = false; this.emit('change'); return id;
    });
  }
  async control(credential: string, turnId: string, playbackId: string, action: 'pause' | 'resume' | 'stop'): Promise<void> {
    return this.controlPlayback({ kind: 'participant', credential }, turnId, playbackId, action);
  }
  async stopForHost(turnId: string, playbackId: string): Promise<void> {
    return this.controlPlayback({ kind: 'host' }, turnId, playbackId, 'stop');
  }
  /** Speaker routing shares the audio lane, not the room persistence lane during network I/O. */
  async changeSpeaker<T>(playbackId: string | null, work: () => Promise<T>, selectOnly = false): Promise<T> {
    return this.audio(async () => {
      await this.serial(async () => {
        remaining(Infinity);
        if (!this.storageHealthy || !selectOnly && !this.ready) throw new AppError(503, 'Playback or storage connectivity is uncertain.');
        const room = this.room();
        // Invalidation conceals then removes the old song. Once it is gone, the
        // flag must not block idle routing. A select-only request is also
        // checked against the adapter's retained ID in the integration lane.
        if (!this.live || this.concealPlayback && room.playback) throw new AppError(409, 'Playback cannot be confirmed. Review its status before changing speakers.');
        const current = room.playback && room.playback.status !== 'stopped' ? room.playback.id : null;
        if (current !== playbackId && !(selectOnly && !current && !this.adapter.connected)) throw new AppError(409, 'The current song changed. Review playback before changing speakers.');
      });
      return work();
    });
  }
  async controlForHost(turnId: string, playbackId: string, action: 'pause' | 'resume'): Promise<void> {
    return this.controlPlayback({ kind: 'host' }, turnId, playbackId, action);
  }
  private async controlPlayback(actor: Exclude<Role, { kind: 'display' }>, turnId: string, playbackId: string, action: 'pause' | 'resume' | 'stop'): Promise<void> {
    return operation(action, () => this.audio(async () => {
      const check = (room: Room) => {
        if (actor.kind === 'participant') this.current(actor.credential, turnId, room);
        else {
          if (room.turnId !== turnId) throw new AppError(409, 'The turn changed. Review the current participant.');
          if (this.concealPlayback) throw new AppError(409, 'Playback cannot be confirmed. Review its status before controlling it.');
        }
        this.expectedPlayback(room, playbackId);
        if (!room.playback || (action !== 'stop' && room.playback.status === 'stopped')) throw new AppError(409, 'Select and play a track first.');
      };
      const alreadyStopped = await this.inspect(room => { check(room); return room.playback!.status === 'stopped'; });
      if (actor.kind === 'host' && alreadyStopped) return;
      await this.adapter.control(action); this.controlEpoch++;
      await this.transaction(async state => {
        const room = this.room(state); check(room);
        room.playback!.status = action === 'pause' ? 'paused' : action === 'resume' ? 'playing' : 'stopped';
      });
    }));
  }
  /** Only the participant whose song is playing moves within it. Automatic reveal follows the
   * reported position, so moving past its marker reveals a hidden song. */
  async seek(credential: string, turnId: string, playbackId: string, position: number): Promise<void> {
    return operation('seek', () => this.audio(async () => {
      const check = (room: Room) => {
        this.current(credential, turnId, room); this.expectedPlayback(room, playbackId);
        if (!room.playback || room.playback.status === 'stopped') throw new AppError(409, 'Select and play a track first.');
        if (room.playback.status !== 'playing') throw new AppError(409, 'Resume the song before moving within it.');
        if (this.concealPlayback) throw new AppError(409, 'Playback cannot be confirmed. Review its status before controlling it.');
      };
      const duration = await this.inspect(room => {
        check(room); return this.adapter.progress?.(room.playback!.id)?.duration || room.playback!.track.duration;
      });
      if (!this.adapter.seek) throw new AppError(422, 'This speaker cannot move within a song.');
      if (!Number.isFinite(duration) || duration <= 0) throw new AppError(422, 'This song’s length is unknown, so it cannot be moved within.');
      await this.adapter.seek(Math.max(0, Math.min(position, duration)));
      this.emit('change');
    }));
  }
  async reveal(credential: string, turnId: string, playbackId: string): Promise<void> {
    return this.transaction(async state => {
      const room = this.room(state); this.current(credential, turnId, room); this.expectedPlayback(room, playbackId);
      if (!room.playback) throw new AppError(409, 'Play a track before revealing.');
      room.playback.revealed = true;
    }, true);
  }
  private canComplete(playbackId: string) {
    const room = this.state.room;
    return this.ready && room && room.playback?.id === playbackId && room.playback.turnId === room.turnId && room.playback.status === 'playing';
  }
  /** Audio lane held, owned playback already stopped. */
  private commitCompletion(playbackId: string) {
    return this.serial(async () => {
      if (!this.canComplete(playbackId)) return;
      const state = structuredClone(this.state); const room = state.room!;
      if (room.autoplay?.mode === 'same-participant') this.rotate(room, room.currentId);
      else this.rotate(room);
      room.revision++;
      if (!await this.commit(state, { stopOnFailure: false })) throw new AppError(503, 'Completion state could not be saved.');
      return this.autoplayTarget(room);
    });
  }
  async complete(playbackId: string): Promise<void> {
    // No-op for stale, duplicated, paused, stopped, or recovered completion events.
    const next = await this.audio(async () => {
      if (!await this.serial(async () => this.canComplete(playbackId))) return;
      await this.adapter.control('stop');
      return this.commitCompletion(playbackId);
    });
    // Only a natural ending starts another song; Finish, Skip and Pass never do.
    if (next) this.startAutoplay(next);
  }
}
