import { AppError, type StreamInfo, type Track, type VolumeState } from './model.js';
import type { PlaybackAdapter, Upcoming } from './playback.js';
import { type IntegrationManager, type PlaybackController } from './integrations.js';
import type { ConnectionReport, MusicAssistantApi, QueueSnapshot } from './music-assistant.js';
import type { SavedSelection } from './preparations.js';
import { background, budget, operation, remaining, stage } from './operation.js';
import { diagnostics } from './diagnostics.js';
import { playbackRead } from './playback-read.js';
import { playbackProblem, playbackFailure, type PlaybackProblem, type PlaybackProblemCode } from './playback-problem.js';
import { retryableRead, UpstreamError } from './upstream-error.js';
import { matchesReference, sameRecordingEvidence } from './recording-identity.js';
import { sourceStreamInfo } from './stream-info.js';

type Selection = Awaited<ReturnType<IntegrationManager['resolve']>> & { release?: () => void; suspend?: () => void; uploaded?: boolean };
type PlaybackIntegration = Pick<IntegrationManager, 'configured' | 'configurationRevision' | 'routeConfigured' | 'playbackAvailable' |
  'withPlayback' | 'attachPlayback' | 'refreshOutputSoon' | 'playbackChanged' | 'resolve' | 'resolveSaved' | 'resolveUpload'>;
type QueueItem = Awaited<ReturnType<MusicAssistantApi['queueItems']>>[number];
type PlaybackApi = Pick<MusicAssistantApi, 'playbackCapability' | 'queue' | 'queueItems' | 'configureSingle' | 'playSingle' | 'controlQueue' | 'volume' | 'setVolume' | 'pausedDestination' | 'subscribePlayback' | 'queueById' | 'transferTarget' | 'transferQueue' | 'seekQueue' | 'appendTrack' | 'deleteTrack'>;
type Staged = { itemId: string; entry: Upcoming; selection: Selection };
type Ownership = Selection & { appId: string; api: PlaybackApi; destination: string; queueId: string; queueItemId: string | null; previousQueueItemId: string | null; status: 'playing' | 'paused'; seenPlaying: boolean;
  index: number; next?: Staged; removedItemId?: string;
  idleSince?: number; position?: { elapsed: number; duration: number; at: number }; streamInfo?: StreamInfo };

// Both supported MA schemas normally settle a finished queue after five seconds idle.
const completionConfirmationMs = 10_000;

/** Single-destination controller. Never sends a stop to a queue it does not own. */
export class ManagedPlayback implements PlaybackAdapter, PlaybackController {
  issue = '';
  problem?: PlaybackProblem;
  private closed = false;
  private draining = false;
  private capabilityRevision?: string;
  private failed = false;
  private own?: Ownership;
  private transferAttempt?: { source: Ownership; target: Ownership };
  private pending?: Selection;
  private timer?: NodeJS.Timeout;
  private noticeTimer?: NodeJS.Timeout;
  private commandGeneration = 0;
  private polling = false;
  private commanding = false;
  private unsubscribeEvents?: () => void;
  private eventRevision?: string;
  private eventsConnected = false;
  private eventGeneration = 0;
  private eventPollPending = false;
  private eventWaiters = new Set<() => void>();
  onComplete: (id: string) => void = () => {};
  onTransition?: PlaybackAdapter['onTransition'];
  onInvalidated: (id: string, message: string) => void = () => {};
  onStatus: (id: string, status: 'playing' | 'paused') => void = () => {};
  onProgress: () => void = () => {};
  private volumeState: VolumeState = { available: false, level: null };
  private volumeTimer?: NodeJS.Timeout;
  private volumeRead?: { revision: string; epoch: number; promise: Promise<void> };
  private groupMembers?: Set<string>;
  private memberRefresh?: NodeJS.Timeout;
  private volumeEpoch = 0;
  private volumeObservedAt = 0;
  private volumeGeneration = 0;
  private volumeConfirmation?: NodeJS.Timeout;
  private volumeTarget?: { level: number; previous: number | null; requestedAt: number; mismatches: number };
  get volume(): VolumeState {
    return { ...(this.available && this.integrations.playbackAvailable ? this.volumeState : { available: false, level: null }), revision: this.integrations.configurationRevision, generation: this.volumeGeneration };
  }
  idle(id: string) { return this.own?.appId === id && this.own.idleSince !== undefined; }
  progress(id: string) {
    const own = this.own; if (!own || own.appId !== id || !own.position || this.failed) return null;
    if (own.idleSince !== undefined) return null;
    const { elapsed, duration, at } = own.position;
    return { elapsed: Math.min(duration || Infinity, elapsed + (own.status === 'playing' && !this.transferAttempt ? Math.max(0, Math.min(3, (Date.now() - at) / 1000)) : 0)), duration };
  }
  streamInfo(id: string): StreamInfo | undefined {
    const own = this.own;
    if (!this.available || this.failed || !own || own.appId !== id) return;
    return own.streamInfo ? { ...own.streamInfo } : undefined;
  }
  private observeStream(own: Ownership, queue: QueueSnapshot) {
    own.streamInfo = sourceStreamInfo(queue.current_item?.streamdetails,
      [...(own.identity?.provider_mappings ?? []), ...(queue.current_item?.media_item?.provider_mappings ?? [])]);
  }
  private observe(own: Ownership, queue: QueueSnapshot) {
    this.observeStream(own, queue);
    if (queue.elapsed_time === undefined) { own.position = undefined; return; }
    const correction = queue.state === 'playing' && queue.elapsed_time_last_updated ? Math.max(0, Math.min(5, Date.now() / 1000 - queue.elapsed_time_last_updated)) : 0;
    own.position = { elapsed: queue.elapsed_time + correction, duration: own.track.duration, at: Date.now() };
  }
  private get available() { return !this.closed && this.integrations.routeConfigured; }
  private command<T>(action: string, work: (api: MusicAssistantApi, destination: string, revision: number) => Promise<T>): Promise<T> {
    return operation(action, () => this.integrations.withPlayback(async (api, destination, revision) => {
      remaining(Infinity);
      this.commandGeneration++; this.commanding = true; clearTimeout(this.timer);
      try { return await work(api, destination, revision); }
      finally {
        this.commanding = false; this.integrations.playbackChanged();
        if (this.own && !this.failed) this.schedule(this.eventPollPending ? 50 : undefined);
      }
    }));
  }
  private watchEvents(api: PlaybackApi, destination: string) {
    if (this.draining) return;
    const revision = this.integrations.configurationRevision;
    if (this.eventRevision === revision) return;
    this.unsubscribeEvents?.(); this.eventRevision = revision;
    this.unsubscribeEvents = background(() => api.subscribePlayback(event => {
      if (this.closed || revision !== this.integrations.configurationRevision) return;
      this.eventsConnected = event.connected;
      if (event.objectId && event.objectId !== destination && event.objectId !== this.own?.queueId) {
        if (event.kind?.startsWith('player_') && this.groupMembers?.has(event.objectId) && !this.memberRefresh) {
          // MA can publish the child change before recomputing group_volume.
          this.memberRefresh = setTimeout(() => {
            this.memberRefresh = undefined;
            if (revision === this.integrations.configurationRevision && !this.draining) background(() => { void this.refreshVolume(api, destination); });
          }, 500);
          this.memberRefresh.unref();
        }
        return;
      }
      if (!event.kind || event.kind.startsWith('player_')) this.volumeObservedAt = 0;
      this.eventGeneration++; for (const wake of this.eventWaiters) wake();
      if (this.failed && event.connected && event.kind !== 'queue_time_updated') this.integrations.refreshOutputSoon();
      if (this.commanding || this.failed) {
        if (this.commanding && this.own?.next) this.eventPollPending = true;
        return;
      }
      if (this.own) {
        if (this.polling) this.eventPollPending = true;
        else this.schedule(50); // Coalesce bursts; hints never become authoritative snapshots.
      } else if (event.connected) background(() => { void this.refreshVolume(api, destination); });
    }));
  }
  private waitForUpdate(generation: number): Promise<void> {
    const timeout = remaining(250);
    if (generation !== this.eventGeneration || this.closed) return Promise.resolve();
    return new Promise(resolve => {
      const wake = () => { clearTimeout(timer); this.eventWaiters.delete(wake); resolve(); };
      const timer = setTimeout(wake, timeout); this.eventWaiters.add(wake);
    });
  }
  private async verifyCapability(api: PlaybackApi, destination: string) {
    const revision = this.integrations.configurationRevision;
    if (this.capabilityRevision === revision) return;
    await api.playbackCapability(destination);
    if (!this.available || revision !== this.integrations.configurationRevision) throw new AppError(409, 'The playback destination changed. Refresh before trying again.');
    this.capabilityRevision = revision;
  }
  private refreshVolume(api: PlaybackApi, destination: string, force = true): Promise<void> {
    if (!this.available || this.failed) return Promise.resolve();
    if (!force && Date.now() - this.volumeObservedAt < 15_000) return Promise.resolve();
    const revision = this.integrations.configurationRevision; const epoch = this.volumeEpoch;
    if (this.volumeRead?.revision === revision && this.volumeRead.epoch === epoch) return this.volumeRead.promise;
    const promise: Promise<void> = (async () => {
      let state: VolumeState; let members: Set<string> | undefined;
      try { await this.verifyCapability(api, destination); state = await api.volume(destination, ids => { members = new Set(ids); }); }
      catch { state = { available: false, level: null }; this.integrations.refreshOutputSoon(); }
      if (this.available && !this.failed && revision === this.integrations.configurationRevision && epoch === this.volumeEpoch) {
        const target = this.volumeTarget;
        if (state.available) this.groupMembers = members;
        // An old aggregate is weaker evidence than an actual speaker clamp.
        const staleGroup = this.groupMembers && (state.level === target?.previous || !state.available);
        if (target && state.level !== target.level && (target.mismatches++ === 0 || Date.now() - target.requestedAt < (staleGroup ? 5000 : 1200))) {
          this.scheduleVolumeConfirmation(api, destination); return; // Allow propagation, without retrying the write.
        }
        clearTimeout(this.volumeConfirmation);
        this.volumeObservedAt = Date.now();
        this.volumeTarget = undefined; this.volumeState = state; this.volumeGeneration++; this.onProgress();
      }
    })().finally(() => { if (this.volumeRead?.promise === promise) this.volumeRead = undefined; });
    this.volumeRead = { revision, epoch, promise }; return promise;
  }
  /** Optional read-only setup/volume refresh; never hold the command lock while reading volume. */
  async refresh(): Promise<void> {
    if (!this.available || this.failed) return;
    try {
      const setup = await this.integrations.withPlayback(async (api, destination) => ({ api, destination, revision: this.integrations.configurationRevision }));
      if (setup.revision === this.integrations.configurationRevision && !this.closed) {
        this.watchEvents(setup.api, setup.destination); await this.refreshVolume(setup.api, setup.destination);
      }
    } catch { /* Missing/changed setup leaves volume unavailable; explicit Play still validates capability. */ }
  }
  private scheduleVolumeConfirmation(api: PlaybackApi, destination: string) {
    clearTimeout(this.volumeConfirmation);
    if (this.draining) return;
    const delay = (this.volumeTarget?.mismatches ?? 0) > 3 ? 750 : 300;
    this.volumeConfirmation = setTimeout(() => { background(() => { void this.refreshVolume(api, destination); }); }, delay); this.volumeConfirmation.unref();
  }
  async setVolume(level: number, playbackId?: string) {
    if (!this.available || !this.integrations.playbackAvailable) throw new AppError(409, 'Choose a playback destination and recover connectivity before changing volume.');
    this.volumeEpoch++;
    const revision = this.integrations.configurationRevision;
    await this.command('volume', async (api, destination) => {
      if (!this.available || this.failed || revision !== this.integrations.configurationRevision) throw new AppError(409, 'The volume destination changed. Refresh before trying again.');
      await this.verifyCapability(api, destination);
      if (playbackId) {
        const own = this.own;
        if (!own || own.appId !== playbackId) throw new AppError(409, 'The application no longer owns this playback.');
        const queue = await api.queue(destination);
        this.rejectStaleControl(queue, own);
        if ((!this.activelyOwned(queue, own) && !await this.isParkedPause(queue, own)) || !this.safeQueue(queue) || queue.ended) {
          this.invalidate('external-playback');
          throw new AppError(409, 'The application no longer owns this playback.');
        }
      }
      try {
        const previous = this.volumeTarget ? this.volumeTarget.previous : this.volumeState.level;
        this.volumeState = await api.setVolume(destination, level, false);
        this.volumeEpoch++; this.volumeGeneration++;
        this.volumeTarget = { level, previous, requestedAt: Date.now(), mismatches: 0 };
        this.scheduleVolumeConfirmation(api, destination);
      } catch (error) {
        this.volumeEpoch++; this.volumeTarget = undefined; this.volumeGeneration++;
        this.volumeState = { available: false, level: null };
        this.scheduleVolumeConfirmation(api, destination); this.onProgress(); throw error;
      }
    });
    this.onProgress();
  }
  get connected() { return !this.closed && !this.failed; }
  get ownsPlayback() { return Boolean(this.own); }
  get playbackId() { return this.own?.appId; }
  get requiresRecovery() { return this.failed; }

  constructor(private integrations: PlaybackIntegration, private pollMs = 1500) {
    integrations.attachPlayback(this);
    this.configurationChanged();
  }
  configurationChanged(): void {
    this.commandGeneration++;
    clearTimeout(this.memberRefresh); this.memberRefresh = undefined; this.groupMembers = undefined;
    this.unsubscribeEvents?.(); this.unsubscribeEvents = undefined; this.eventRevision = undefined; this.eventsConnected = false;
    this.pending?.release?.(); this.pending = undefined; this.failed = false; this.issue = ''; this.problem = undefined; this.capabilityRevision = undefined;
    this.volumeEpoch++; this.volumeGeneration++; this.volumeTarget = undefined; clearTimeout(this.volumeConfirmation); clearInterval(this.volumeTimer);
    this.volumeObservedAt = 0;
    this.volumeState = { available: false, level: null };
    if (this.available && !this.draining) {
      background(() => { void this.refresh(); });
      this.volumeTimer = setInterval(() => { background(() => { if (!this.own) void this.refresh(); }); }, 15_000); this.volumeTimer.unref();
    }
    this.onProgress();
  }
  async resolve(id: string, context = ''): Promise<Track> {
    if (!this.available) throw new AppError(409, 'Choose a speaker or group in Settings before playing.');
    this.pending?.release?.(); this.pending = undefined;
    return this.resolveLive(this.integrations.resolve(id, context));
  }
  async resolveSaved(selection: SavedSelection, context: string, trackId: string): Promise<Track> {
    this.pending?.release?.(); this.pending = undefined;
    if (selection.source === 'upload') return this.resolveLive(this.integrations.resolveUpload(selection, context, trackId));
    // Saved before demo mode was removed: kept in the list, but there is nothing to play it from.
    if (selection.source === 'demo') throw new AppError(409, 'This song was saved from the old demo catalogue and cannot be played. Your saved entry was kept.');
    if (!this.available) throw new AppError(409, 'Choose a speaker or group in Settings before playing.');
    return this.resolveLive(this.integrations.resolveSaved(selection, context, trackId));
  }
  private async resolveLive(result: Promise<Selection>) {
    const selection = await result;
    if (this.closed) { selection.release?.(); throw new AppError(503, 'Playback is shutting down.'); }
    this.pending = selection; return selection.track;
  }
  discardSelection(track: Track) {
    if (this.pending?.track === track) { this.pending.release?.(); this.pending = undefined; }
  }
  private isOwned(q: QueueSnapshot, own: Ownership): boolean {
    return (q.active || (q.ended && q.state === 'idle')) && this.sameQueueItem(q, own);
  }
  /** Owned and not a paused song whose stream MA has since released. */
  private activelyOwned(q: QueueSnapshot, own: Ownership): boolean {
    return this.isOwned(q, own) && !(own.status === 'paused' && q.state === 'idle');
  }
  private matchesItem(item: QueueItem | undefined, id: string | null, selection: Selection): boolean {
    return !!item && item.queue_item_id === id && this.sameRecording(item.media_item, selection) && this.sameStream(item, selection);
  }
  /** MA retains played items. Verify the window starting at our current index. */
  private matchesWindow(items: QueueItem[], own: Ownership): boolean {
    return this.matchesItem(items[0], own.queueItemId, own) && (own.next
      ? items.length === 2 && this.matchesItem(items[1], own.next.itemId, own.next.selection) : items.length === 1);
  }
  private rejectStaleControl(q: QueueSnapshot, own: Ownership) {
    if (own.next && q.queue_id === own.queueId && q.current_item?.queue_item_id === own.next.itemId) {
      // The command belongs to the previous song. Let the monitor verify the
      // transition instead of detaching or controlling the next person's audio.
      this.eventPollPending = true;
      if (!this.commanding) this.schedule(50);
      throw new AppError(409, 'The song changed. Review playback before trying again.');
    }
  }
  /** Reads until `confirmed` returns a value. Event hints only shorten the wait; writes are never repeated. */
  private readBack<T>(confirmed: () => Promise<T | undefined>, failure: string): Promise<T> {
    return budget(5000, async () => {
      for (let attempt = 0; attempt < 20; attempt++) {
        remaining(Infinity);
        const generation = this.eventGeneration;
        const result = await confirmed();
        if (result !== undefined) return result;
        if (attempt < 19) await this.waitForUpdate(generation);
      }
      throw new Error(failure);
    });
  }
  private sameQueueItem(q: QueueSnapshot, own: Ownership): boolean {
    return q.queue_id === own.queueId && Boolean(q.current_item) &&
      (own.queueItemId === null ? q.current_item!.queue_item_id !== own.previousQueueItemId : q.current_item!.queue_item_id === own.queueItemId) &&
      this.sameRecording(q.current_item?.media_item, own) && this.sameStream(q.current_item, own, q.state === 'playing');
  }
  private sameStream(item: QueueSnapshot['current_item'], own: Selection, required = false): boolean {
    if (!own.allowedSources) return true;
    if (!item?.streamdetails) return !required;
    return own.allowedSources.some(source => source.itemId === item.streamdetails!.item_id && source.provider === item.streamdetails!.provider);
  }
  private async isParkedPause(q: QueueSnapshot, own: Ownership): Promise<boolean> {
    if (own.status !== 'paused' || q.ended || !['paused', 'idle'].includes(q.state) || !this.sameQueueItem(q, own) || !this.safeQueue(q)) return false;
    if (q.active && q.state === 'paused') return true;
    return own.api.pausedDestination(own.destination, own.queueId);
  }
  private sameRecording(media: NonNullable<QueueSnapshot['current_item']>['media_item'], own: Selection): boolean {
    if (!media || media.version !== own.version) return false;
    if (own.identity && !sameRecordingEvidence(own.identity, media)) return false;
    if (own.uploaded) return media.provider === own.provider && media.item_id === own.itemId && media.uri === own.uri;
    if (own.allowedSources) return own.allowedSources.some(ref => matchesReference(media, ref));
    return Boolean(((media.item_id === own.itemId && media.provider === own.provider && (!media.uri || media.uri === own.uri)) ||
      media.provider_mappings.some(p => p.item_id === own.itemId && (p.provider_domain === own.provider || p.provider_instance === own.provider))));
  }
  private safeQueue(q: QueueSnapshot, own = this.own): boolean {
    if (!own || q.repeat_mode !== 'off' || q.autoplay_enabled || q.shuffle_enabled || q.is_dynamic ||
        (q.current_index ?? 0) !== own.index || q.items !== own.index + (own.next ? 2 : 1)) return false;
    // next_item is a derived field; it can lag the verified items list after an edit.
    if (q.next_item === null) return true;
    if (!q.next_item || typeof q.next_item !== 'object' || !('queue_item_id' in q.next_item)) return false;
    const id = q.next_item.queue_item_id;
    return typeof id === 'string' && (id === own.next?.itemId || id === own.removedItemId);
  }
  /** Stage only catalogue entries. Upload URLs stay private until their turn and
   * use the normal, lease-backed automatic start on confirmed queue completion. */
  async stageNext(id: string, entry: Upcoming | undefined, current: () => boolean) {
    const own = this.own;
    if (!own || own.appId !== id || !this.onTransition || !own.api.appendTrack || !own.api.deleteTrack ||
        !own.seenPlaying || !own.track.duration || own.uploaded) return;
    const valid = () => current() && this.own === own && !this.failed && !this.closed && !this.draining && own.idleSince === undefined;
    if (!valid()) return;
    if (own.next) {
      if (own.next.entry.entryId === entry?.entryId && own.next.entry.ownerId === entry.ownerId &&
          own.next.entry.participantId === entry.participantId) return;
      // Never use replace_next: it can insert a third song *after* a committed one.
      await this.command('unstage', async api => {
        if (!valid() || !own.next || !api.deleteTrack) return;
        const q = await api.queue(own.destination);
        // MA 2.11 can replace a buffered item until the player locks it. Older
        // servers only report the buffer. Always verify the edit before appending.
        const locked = q.last_locked_index ?? q.index_in_buffer ?? own.index;
        if (!valid() || !this.isOwned(q, own) || !this.safeQueue(q) || q.ended ||
            q.state === 'idle' || locked > own.index) return;
        const previous = own.next;
        try { await api.deleteTrack(own.queueId, previous.itemId); }
        catch (error) { if (!retryableRead(error)) throw error; }
        const items = await playbackRead(() => api.queueItems(own.queueId, own.index));
        if (items.length === 1 && this.matchesItem(items[0], own.queueItemId, own)) {
          own.removedItemId = previous.itemId; own.next = undefined;
        }
      });
    }
    if (!valid() || own.next || entry?.selection.source !== 'music-assistant') return;
    // Lookup outside the command lane so a slow provider never holds up Stop.
    const selection = await this.integrations.resolveSaved(entry.selection, entry.context, `prepared:${entry.entryId}`);
    if (!valid()) return;
    await this.command('stage', async (api, destination, revision) => {
      if (!valid() || own.next || !api.appendTrack || revision !== selection.revision || destination !== own.destination) return;
      const q = await api.queue(destination);
      if (!valid() || !this.activelyOwned(q, own) || !this.safeQueue(q) || q.ended || q.state === 'idle' ||
          q.current_index !== own.index || q.index_in_buffer === undefined || q.crossfade_enabled) return;
      try { await api.appendTrack(own.queueId, selection.uri); }
      catch (error) { if (!retryableRead(error)) throw error; }
      // Even if the desired entry changed during the request, first account for the
      // actual write. The coordinator will reconcile the newest head afterwards.
      const items = await playbackRead(() => api.queueItems(own.queueId, own.index));
      const added = items[1];
      if (added && added.queue_item_id && added.queue_item_id !== own.queueItemId &&
          this.matchesItem(items[0], own.queueItemId, own) && this.sameRecording(added.media_item, selection) && this.sameStream(added, selection)) {
        own.next = { itemId: added.queue_item_id, selection, entry };
      }
    });
  }
  /** Command acceptance is not a transport acknowledgement. Read back, never retry the write. */
  private async confirmTransport(own: Ownership, action: 'pause' | 'resume' | 'stop') {
    return this.readBack(async () => {
      if (this.closed) throw new Error('Playback controller closed.');
      const queue = await playbackRead(() => own.api.queue(own.destination), () => !this.closed && this.own === own);
      if (action === 'stop' && queue.queue_id === own.queueId && queue.state === 'idle' &&
        (!queue.current_item || this.sameQueueItem(queue, own))) return queue;
      if (!this.sameQueueItem(queue, own)) {
        this.invalidate('external-playback');
        throw new AppError(409, this.issue);
      }
      if (action !== 'stop' && (!this.safeQueue(queue) || queue.ended)) throw new Error('Unsafe queue state.');
      if (action === 'pause' && await playbackRead(() => this.isParkedPause(queue, { ...own, status: 'paused' }))) return queue;
      if (action === 'resume' && queue.active && queue.state === 'playing') return queue;
      return undefined;
    }, 'Transport change was not confirmed.');
  }
  private async dispatchControl(own: Ownership, action: 'pause' | 'resume' | 'stop') {
    try { await own.api.controlQueue(own.queueId, action); }
    catch (error) { if (!retryableRead(error)) throw error; }
    // A lost HTTP acknowledgement may still mean the write succeeded. Only read back;
    // never repeat a mutation or infer that it failed from the lost response alone.
    return this.confirmTransport(own, action);
  }
  private invalidate(code: PlaybackProblemCode): void {
    const problem = playbackProblem(code); const { message, recoveryRequired: fatal } = problem;
    if (fatal && !this.failed) diagnostics.record('recovery', 1);
    this.commandGeneration++;
    const id = this.own?.appId;
    this.problem = problem; this.issue = message; this.failed = fatal; clearTimeout(this.timer);
    this.integrations.refreshOutputSoon();
    if (fatal && this.own?.suspend) this.own.suspend(); else this.own?.release?.();
    if (!fatal) this.own = undefined;
    this.integrations.playbackChanged();
    // Keep a confirmed song in the room while disconnected (public views are
    // concealed by connected=false). A failed start/transfer has no such anchor.
    if (id && (!fatal || !this.own?.seenPlaying || this.own.uploaded || this.transferAttempt)) this.onInvalidated(id, message);
    else this.onProgress();
    if (!fatal) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = setTimeout(() => {
        if (this.closed || this.problem !== problem) return;
        this.issue = ''; this.problem = undefined; this.integrations.playbackChanged(); this.onProgress();
      }, 10_000);
      this.noticeTimer.unref();
    }
  }
  async play(track: Track, appId: string): Promise<void> {
    if (this.closed) throw new AppError(503, 'Playback is shutting down.');
    await this.command('play', async (api, destination, revision) => {
      const pending = this.pending; this.pending = undefined;
      if (!this.available || this.failed || !pending || pending.revision !== revision || pending.track.id !== track.id) { pending?.release?.(); throw new AppError(409, 'Playback setup changed. Select the recording again.'); }
      let initial: QueueSnapshot;
      try {
        initial = await stage('preflight', () => api.playbackCapability(destination));
        if (this.own) this.rejectStaleControl(initial, this.own);
        if (this.closed) throw new AppError(503, 'Playback is shutting down.');
      }
      catch (error) { pending.release?.(); throw error; }
      clearTimeout(this.timer);
      this.own?.release?.();
      this.own = { ...pending, api, destination, queueId: initial.queue_id, queueItemId: null, index: 0,
        previousQueueItemId: initial.current_item?.queue_item_id ?? null, appId, status: 'playing', seenPlaying: false };
      let playDispatched = false;
      try {
        const changed = await stage('queue-policy', () => api.configureSingle(initial));
        const configured = changed ? await playbackRead(() => api.queue(destination)) : initial;
        if (this.closed || configured.queue_id !== initial.queue_id || configured.autoplay_enabled || configured.repeat_mode !== 'off' || configured.shuffle_enabled) throw new Error();
        try { playDispatched = true; await stage('play-command', () => api.playSingle(initial.queue_id, pending.uri)); }
        catch (error) { if (!retryableRead(error)) throw error; } // A lost acknowledgement is reconciled below, never replayed.
        // Verify the exact queue item and observed PLAYING state, not just command acceptance.
        await stage('play-confirmation', () => this.readBack(async () => {
          const q = await playbackRead(() => api.queue(destination), () => !this.closed && Boolean(this.own));
          if (this.closed || !this.own) throw new Error();
          if (!this.isOwned(q, this.own) || !this.safeQueue(q) || q.state !== 'playing' || q.ended) return undefined;
          const items = await playbackRead(() => api.queueItems(q.queue_id));
          if (this.closed || !this.own || items.length !== 1 || !this.matchesItem(items[0], q.current_item!.queue_item_id, pending)) return undefined;
          this.own.queueItemId = q.current_item!.queue_item_id; this.own.seenPlaying = true; this.observe(this.own, q); return true;
        }, 'Playback was not confirmed.'));
        this.issue = ''; this.problem = undefined; this.schedule();
      } catch (error) {
        // A timed-out command may already have started audio. Stop only an exact owned item.
        try { const q = await api.queue(destination); if (this.own && q.active && this.isOwned(q, this.own)) await api.controlQueue(q.queue_id, 'stop'); } catch { /* Ownership/connectivity uncertain; retain the guard for host recovery. */ }
        this.invalidate(playbackFailure(error, playDispatched ? 'play-unconfirmed' : 'setup-unconfirmed'));
        throw new AppError(502, this.issue);
      }
    });
  }
  async control(action: 'pause' | 'resume' | 'stop'): Promise<void> {
    if (this.closed) throw new AppError(503, 'Playback is shutting down.');
    if (!this.own) { if (action === 'stop') return; throw new AppError(409, 'There is no application-owned playback to control.'); }
    await this.command(action, async () => {
      const own = this.own;
      if (!own) { if (action === 'stop') return; throw new AppError(409, 'There is no application-owned playback to control.'); }
      // Failed read-only preflight has not changed the speaker. Keep the confirmed
      // ownership/turn intact; the background monitor independently checks connectivity.
      const q = await playbackRead(() => own.api.queue(own.destination), () => !this.closed && this.own === own);
      this.rejectStaleControl(q, own);
      const parked = await playbackRead(() => this.isParkedPause(q, own), () => !this.closed && this.own === own);
      let dispatched = false;
      try {
        if (this.closed) throw new Error();
        if (q.state === 'playing' && own.allowedSources && !q.current_item?.streamdetails) throw new Error('Stream identity unavailable.');
        if (!this.activelyOwned(q, own) && !parked) { this.invalidate('external-playback'); throw new AppError(409, this.issue); }
        if (action !== 'stop' && (!this.safeQueue(q) || q.ended || (!q.active && !parked))) throw new Error();
        if (action === 'resume' && parked) {
          const items = await playbackRead(() => own.api.queueItems(own.queueId, own.index));
          if (this.closed || !this.matchesWindow(items, own)) throw new Error();
          dispatched = true; this.observe(own, await this.dispatchControl(own, 'resume'));
        } else {
          if (q.active && (action !== 'stop' || q.state !== 'idle') && !(action === 'pause' && parked)) {
            dispatched = true; const confirmed = await this.dispatchControl(own, action);
            // A released paused stream may report zero; retain its last confirmed position.
            this.observe(own, action === 'pause' && confirmed.state === 'idle' ? q : confirmed);
          } else if (!parked) this.observe(own, q);
        }
        if (action === 'stop') { clearTimeout(this.timer); own.release?.(); this.own = undefined; }
        else { own.status = action === 'pause' ? 'paused' : 'playing'; own.idleSince = undefined; }
      } catch (error) {
        if (error instanceof AppError && error.status === 409) throw error;
        this.invalidate(playbackFailure(error, dispatched ? `${action}-unconfirmed` : 'queue-unverified'));
        throw new AppError(503, this.issue);
      }
    });
  }
  /** Moves the playing, app-owned song within itself. MA rebuilds the stream for the same queue
   * item, so ownership and stream identity are unchanged; the new position is read back. Only a
   * song that stopped being this app's, or a speaker that cannot be read, needs recovery: a seek
   * that did not happen leaves the song playing where it was. */
  async seek(position: number): Promise<void> {
    if (this.closed) throw new AppError(503, 'Playback is shutting down.');
    if (!this.own) throw new AppError(409, 'There is no application-owned playback to control.');
    await this.command('seek', async () => {
      const own = this.own;
      if (!own) throw new AppError(409, 'There is no application-owned playback to control.');
      const api = own.api;
      if (!api.seekQueue) throw new AppError(422, 'This music connection cannot move within a song.');
      const q = await playbackRead(() => api.queue(own.destination), () => !this.closed && this.own === own);
      this.rejectStaleControl(q, own);
      if (!this.activelyOwned(q, own)) { this.invalidate('external-playback'); throw new AppError(409, this.issue); }
      // MA's seek also starts a paused queue, so a paused song is never moved.
      if (own.status !== 'playing' || q.state !== 'playing' || !q.active || q.ended || !this.safeQueue(q)) {
        throw new AppError(409, 'Resume the song before moving within it.');
      }
      const target = Math.max(0, Math.min(Math.floor(position), Math.floor(own.track.duration || position)));
      const started = Date.now(); let failed = false;
      // MA answers a refused seek (no duration, inactive queue) with a bare 500 before changing
      // anything, so the response cannot tell a refusal from a lost acknowledgement. Never replay it.
      try { await api.seekQueue(own.queueId, target); } catch { failed = true; }
      const seen: { queue?: QueueSnapshot } = {};
      const moved = async () => {
        if (this.closed) throw new Error('Playback controller closed.');
        const queue = await playbackRead(() => api.queue(own.destination), () => !this.closed && this.own === own);
        if (!this.sameQueueItem(queue, own)) { this.invalidate('external-playback'); throw new AppError(409, this.issue); }
        if (!this.safeQueue(queue) || queue.ended) throw new Error('Unsafe queue state.');
        seen.queue = queue;
        if (!queue.active || queue.state !== 'playing' || queue.elapsed_time === undefined) return undefined;
        const late = (Date.now() - started) / 1000 + 5;
        return queue.elapsed_time >= target - 2 && queue.elapsed_time <= target + late ? queue : undefined;
      };
      let confirmed: QueueSnapshot | undefined; let readFailure: unknown;
      // MA publishes the target before it rebuilds the stream, so after an error one read tells.
      try { confirmed = failed ? await moved() : await this.readBack(moved, 'Moving within the song was not confirmed.'); }
      catch (error) { if (error instanceof AppError && error.status === 409) throw error; readFailure = error; }
      if (confirmed) { this.observe(own, confirmed); own.idleSince = undefined; return; }
      const last = seen.queue;
      if (!last || last.state !== 'playing' || !last.active) {
        this.invalidate(playbackFailure(readFailure, 'seek-unconfirmed')); throw new AppError(503, this.issue);
      }
      this.observe(own, last);
      throw new AppError(failed ? 422 : 502, failed ? 'The speaker could not move to that point in the song. It keeps playing from where it was.'
        : 'The speaker did not confirm the new position. The song keeps playing.');
    });
  }
  /** Called with the integration/audio lanes already held. Never re-enter withPlayback. */
  async transfer(destination: string, playbackId: string): Promise<void> {
    const own = this.own;
    if (this.closed || this.draining || this.failed || !own || own.appId !== playbackId) throw new AppError(409, 'Playback changed. Check the speaker and try again.');
    const api = own.api;
    if (!api.queueById || !api.transferTarget || !api.transferQueue) throw new AppError(422, 'This music connection does not support moving playback.');
    if (destination === own.destination) return;
    const player = await stage('transfer-target', () => api.transferTarget!(destination));
    const targetQueue = await playbackRead(() => api.queueById!(destination));
    if (!targetQueue.available || targetQueue.state === 'unknown' || destination === own.queueId) throw new AppError(409, 'Choose a different, available playback queue.');
    if (targetQueue.current_item?.queue_item_id === own.queueItemId) throw new AppError(409, 'The new speaker already holds this song. Review its playback in Music Assistant.');
    const source = await playbackRead(() => api.playbackCapability(own.destination));
    this.rejectStaleControl(source, own);
    if (source.state === 'playing' && own.allowedSources && !source.current_item?.streamdetails) {
      this.invalidate('state-unconfirmed'); throw new AppError(409, this.issue);
    }
    const parked = await this.isParkedPause(source, own);
    if (!this.activelyOwned(source, own) && !parked) { this.invalidate('external-playback'); throw new AppError(409, this.issue); }
    if (!this.safeQueue(source) || source.ended || source.state !== own.status && !parked) throw new AppError(409, 'Playback changed. Review the current song before moving it.');
    if (!this.matchesWindow(await playbackRead(() => api.queueItems(own.queueId, own.index)), own)) {
      this.invalidate('external-playback'); throw new AppError(409, this.issue);
    }
    // A paused transfer must not leave unrelated target audio playing beneath the parked queue.
    if (own.status === 'paused' && (player.playback_state !== 'idle' || targetQueue.state !== 'idle' || player.active_group || player.synced_to)) {
      throw new AppError(409, 'To move a paused song, choose an idle, ungrouped speaker or resume the song first.');
    }
    const started = Date.now();
    const position = own.status === 'playing' ? (source.elapsed_time ?? 0) + (source.elapsed_time_last_updated ? Math.max(0, Math.min(5, started / 1000 - source.elapsed_time_last_updated)) : 0)
      : source.resume_pos || own.position?.elapsed || source.elapsed_time || 0;
    if (own.status === 'playing' && source.elapsed_time === undefined) throw new AppError(409, 'The song’s current position is unconfirmed. Try again after playback updates.');
    const target: Ownership = { ...own, destination, queueId: destination, seenPlaying: false, idleSince: undefined,
      position: { elapsed: position, duration: own.track.duration, at: started } };
    this.commandGeneration++; this.commanding = true; clearTimeout(this.timer);
    this.observe(own, source); this.transferAttempt = { source: own, target };
    try {
      // MA captures the position and stops the source itself. No extra Stop/Play/Seek writes.
      try { await stage('transfer-command', () => api.transferQueue!(own.queueId, destination, own.status === 'playing')); }
      catch { /* A rejected/lost acknowledgement can follow partial changes. Reconcile both queues. */ }
      const confirmed = await stage('transfer-confirmation', () => this.readBack(async () => {
        if (this.closed || this.draining) throw new Error('Playback is shutting down.');
        const q = await playbackRead(() => api.queue(destination));
        if (!this.sameQueueItem(q, target) || !this.safeQueue(q) || q.ended) return undefined;
        if (own.status === 'playing' ? !q.active || q.state !== 'playing' : !await this.isParkedPause(q, target)) return undefined;
        if (q.elapsed_time === undefined || q.elapsed_time < Math.max(0, position - 2) || q.elapsed_time > position + (Date.now() - started) / 1000 + 5) return undefined;
        const items = await playbackRead(() => api.queueItems(target.queueId, target.index));
        if (!this.matchesWindow(items, target)) return undefined;
        const old = await playbackRead(() => api.queueById!(own.queueId));
        if (old.state !== 'idle' || old.items !== 0 || old.current_item !== null) return undefined;
        return q;
      }, 'Moving playback was not confirmed.'));
      this.observe(target, confirmed); target.seenPlaying = target.status === 'playing';
      this.own = target; this.transferAttempt = undefined;
      this.issue = ''; this.problem = undefined;
    } catch {
      // Keep both exact queue identities for reconciliation; never retry or move back.
      this.invalidate('transfer-unconfirmed');
      throw new AppError(502, this.issue);
    } finally {
      this.commanding = false; this.integrations.playbackChanged();
      if (this.own && !this.failed) this.schedule();
    }
  }
  private schedule(ms = this.own?.idleSince !== undefined ? Math.min(500, this.pollMs) : this.eventsConnected && this.pollMs === 1500 ? 3000 : this.pollMs): void {
    clearTimeout(this.timer);
    if (this.closed || this.draining) return;
    this.timer = setTimeout(() => { background(() => { void this.poll(); }); }, ms); this.timer.unref();
  }
  /** An expected item ID is necessary but not sufficient: a remote skip can
   * select it too. Reject discontinuities, stream errors and early jumps. */
  private async adoptNext(own: Ownership, next: Staged, appId: string, current: () => boolean) {
    return this.integrations.withPlayback(async () => {
      if (!current() || own.next !== next) return;
      const items = await playbackRead(() => own.api.queueItems(own.queueId, own.index), current);
      const q = await playbackRead(() => own.api.queue(own.destination), current);
      if (!current()) return;
      const successor: Ownership = { ...next.selection, api: own.api, destination: own.destination, queueId: own.queueId,
        queueItemId: next.itemId, previousQueueItemId: own.queueItemId, index: own.index + 1, appId, status: 'playing', seenPlaying: true };
      const position = own.position;
      const since = position && Math.max(0, (Date.now() - position.at) / 1000);
      // A flow stream has no per-track ended flag. Allow the catalogue's small
      // duration rounding error, but never infer a transition from a clock alone.
      const nearEnd = position && since !== undefined && since <= 10 && q.elapsed_time !== undefined &&
        q.elapsed_time <= since + 3 && position.elapsed + since >= position.duration - Math.min(3, position.duration * .05);
      if (!nearEnd || own.idleSince !== undefined || own.status !== 'playing' || q.state !== 'playing' || q.ended ||
          !this.isOwned(q, successor) || !this.safeQueue(q, successor) || !this.matchesWindow(items, own) ||
          items.some(item => item.streamdetails?.stream_error) || q.current_item?.streamdetails?.stream_error) {
        this.invalidate('external-playback'); return;
      }
      this.observe(successor, q);
      this.own = successor; this.commandGeneration++;
      return successor.track;
    });
  }
  private async poll(): Promise<void> {
    if (this.polling || this.closed) return;
    this.polling = true;
    this.eventPollPending = false;
    let generation = this.commandGeneration; let observed = this.own;
    try {
      const snapshot = await this.integrations.withPlayback(async () => ({ own: this.own, generation: this.commandGeneration, revision: this.integrations.configurationRevision }));
      generation = snapshot.generation; observed = snapshot.own;
      const own = snapshot.own; if (!own || this.failed || this.closed) return;
      const current = () => !this.closed && !this.draining && !this.failed && this.own === own && snapshot.generation === this.commandGeneration && snapshot.revision === this.integrations.configurationRevision;
      let q: QueueSnapshot; let parked: boolean;
      try {
        q = await playbackRead(() => own.api.queue(own.destination), current);
        parked = await playbackRead(() => this.isParkedPause(q, own), current);
      } catch (error) {
        // Both stale successes and failures are discarded after any intervening command.
        await this.integrations.withPlayback(async () => { if (current()) this.invalidate(playbackFailure(error, 'connection-lost')); });
        return;
      }
      const next = own.next;
      if (current() && next && this.onTransition && q.queue_id === own.queueId && q.current_item?.queue_item_id === next.itemId) {
        // Take the engine audio lane before the integration lane, like a manual Play.
        await this.onTransition(own.appId, next.entry, id => this.adoptNext(own, next, id, current));
        return;
      }
      await this.integrations.withPlayback(async () => {
        if (!current()) return;
        if (q.state === 'playing' && own.allowedSources && !q.current_item?.streamdetails) {
          this.invalidate('state-unconfirmed'); return;
        }
        if (parked) {
          // MA releases paused streams after ~30s. Retain the exact selection and frozen position, with no pause expiry and no auto-resume.
          if (q.state === 'paused') this.observeStream(own, q);
          background(() => { void this.refreshVolume(own.api, own.destination, false); }); this.onProgress(); return;
        }
        if (q.state === 'idle' && !q.ended && own.status === 'playing' && own.seenPlaying && this.sameQueueItem(q, own) && this.safeQueue(q)) {
          // Idle is published before MA's delayed ended flag, sometimes after releasing the
          // active source. Keep observing this exact item; time alone never advances a turn.
          if (own.idleSince === undefined) { own.idleSince = Date.now(); this.onProgress(); }
          if (Date.now() - own.idleSince < completionConfirmationMs) return;
          this.invalidate('external-stop'); return;
        }
        own.idleSince = undefined;
        if (!this.isOwned(q, own)) { this.invalidate('external-playback'); return; }
        if (!this.safeQueue(q)) {
          // A background snapshot may be old. Revalidate immediately before a write.
          q = await playbackRead(() => own.api.queue(own.destination), current);
          if (!current()) return;
          if (!this.isOwned(q, own)) { this.invalidate('external-playback'); return; }
          if (this.safeQueue(q)) return;
          try { await this.dispatchControl(own, 'stop'); }
          catch (error) {
            if (error instanceof AppError && error.status === 409) return;
            this.invalidate(playbackFailure(error, 'queue-policy')); return;
          }
          this.invalidate('queue-policy-stopped'); return;
        }
        if (q.ended && q.state === 'idle' && own.seenPlaying && own.status === 'playing') {
          own.release?.(); this.own = undefined; this.onComplete(own.appId); return;
        }
        if (q.state === 'idle' || q.state === 'unknown') { this.invalidate('external-stop'); return; }
        if (q.state !== own.status) { own.status = q.state; this.onStatus(own.appId, own.status); }
        this.observe(own, q);
        background(() => { void this.refreshVolume(own.api, own.destination, false); });
        this.onProgress();
      });
    } catch (error) { if (!this.closed && this.own && this.own === observed && generation === this.commandGeneration && !this.failed) this.invalidate(playbackFailure(error, 'connection-lost')); }
    finally { this.polling = false; this.integrations.playbackChanged(); if (this.own && !this.failed) { if (this.eventPollPending) this.schedule(50); else this.schedule(); } }
  }
  /** Read-only automatic reconciliation. Never replay an uncertain command, even Stop. */
  async reconcile(report: ConnectionReport): Promise<void> {
    const own = this.own; const attempt = this.transferAttempt;
    const generation = this.commandGeneration; const revision = this.integrations.configurationRevision;
    const current = () => !this.closed && !this.draining && this.failed && generation === this.commandGeneration &&
      this.own === own && revision === this.integrations.configurationRevision;
    if (!current() || !own) return;
    const listed = report.players.find(p => p.id === own.destination);
    let q: QueueSnapshot | undefined; let parked = false;
    if (attempt) {
      // A failed handoff cannot safely be adopted on either side. Check both
      // direct queues without following a new group leader or stopping audio.
      for (const candidate of [attempt.source, attempt.target]) {
        if (!current()) return;
        if (!report.players.some(p => p.id === candidate.destination)) continue;
        const snapshot = await candidate.api.queueById!(candidate.queueId);
        if (!snapshot.available || snapshot.state === 'unknown') return;
      }
    } else {
      try { q = await own.api.queue(own.destination); }
      catch (error) {
        if (listed || !report.serverId || !(error instanceof UpstreamError && error.kind === 'queue-missing')) return;
      }
      if (q) {
        if (!listed?.available || !current()) return;
        if (q.state === 'playing' && own.allowedSources && !q.current_item?.streamdetails && q.current_item?.queue_item_id === own.queueItemId) return;
        parked = await this.isParkedPause(q, own);
      }
    }
    await this.integrations.withPlayback(async () => {
      if (!current()) return;
      if (q && own.seenPlaying && !own.uploaded && this.safeQueue(q) && !q.ended &&
          (parked || q.state !== 'idle' && this.isOwned(q, own))) {
        this.commandGeneration++; this.failed = false; this.issue = ''; this.problem = undefined;
        own.idleSince = undefined;
        if (!parked && (q.state === 'playing' || q.state === 'paused')) {
          this.observe(own, q);
          if (own.status !== q.state) { own.status = q.state; this.onStatus(own.appId, own.status); }
        }
        this.schedule(); this.integrations.playbackChanged(); this.onProgress();
      } else {
        this.detach();
      }
    });
    if (!this.failed && this.available && listed?.available) await this.refresh();
  }
  /** Caller holds the integration lane. Release local ownership, never remote audio. */
  detach() {
    this.commandGeneration++; clearTimeout(this.timer);
    const own = this.own;
    this.own = undefined; this.transferAttempt = undefined; this.pending?.release?.(); this.pending = undefined;
    own?.release?.(); this.failed = false; this.issue = ''; this.problem = undefined;
    if (own) this.onInvalidated(own.appId, 'Playback changed. Your turn was kept.');
    this.integrations.playbackChanged(); this.onProgress();
  }
  async recover(destinationRemoved: (id: string) => Promise<boolean>): Promise<void> {
    this.commandGeneration++;
    const own = this.own;
    if (this.transferAttempt) {
      const attempt = this.transferAttempt;
      const read = async (candidate: Ownership) => {
        const q = await playbackRead(() => candidate.api.queueById!(candidate.queueId), () => !this.closed && this.transferAttempt === attempt);
        const sameItem = q.current_item?.queue_item_id === candidate.queueItemId && this.sameRecording(q.current_item?.media_item, candidate);
        if (q.state === 'unknown' || sameItem && (!q.available || q.state === 'playing' && candidate.allowedSources && !q.current_item?.streamdetails)) {
          throw new Error('Transfer state is unconfirmed.');
        }
        return q;
      };
      try {
        // Inspect both before stopping either. Direct reads cannot redirect to another group.
        for (const candidate of [attempt.source, attempt.target]) await read(candidate);
        for (const candidate of [attempt.source, attempt.target]) {
          const q = await read(candidate);
          if (!q.active || q.state === 'idle' || !this.isOwned(q, candidate)) continue;
          try { await candidate.api.controlQueue(candidate.queueId, 'stop'); }
          catch (error) { if (!retryableRead(error)) throw error; }
          await this.readBack(async () => {
            const stopped = await read(candidate);
            return stopped.state === 'idle' && (!stopped.current_item || this.sameQueueItem(stopped, candidate)) ? true : undefined;
          }, 'Transfer recovery was not confirmed.');
        }
      } catch { this.invalidate('recovery-unconfirmed'); throw new AppError(503, this.issue); }
      if (own) this.onInvalidated(own.appId, 'Playback controls recovered. Select a track to start again.');
    } else if (own) {
      let q: QueueSnapshot | undefined;
      try { q = await playbackRead(() => own.api.queue(own.destination), () => !this.closed && this.own === own); }
      catch (error) {
        // An explicitly recovered, deleted group has no queue to stop. Never
        // follow former members or transfer the song to a replacement group.
        if (!(error instanceof UpstreamError && error.kind === 'queue-missing' && await destinationRemoved(own.destination))) {
          this.invalidate(playbackFailure(error, 'recovery-unconfirmed')); throw new AppError(503, this.issue);
        }
      }
      if (q?.active && this.isOwned(q, own)) {
        try { await this.dispatchControl(own, 'stop'); }
        catch (error) {
          if (error instanceof AppError && error.status === 409) throw error;
          this.invalidate(playbackFailure(error, 'recovery-unconfirmed'));
          throw new AppError(503, this.issue);
        }
      }
      this.onInvalidated(own.appId, 'Playback controls recovered. Select a track to start again.');
    }
    this.own?.release?.(); this.pending?.release?.(); this.own = undefined; this.transferAttempt = undefined; this.pending = undefined; this.failed = false; this.issue = ''; this.problem = undefined; clearTimeout(this.timer);
    this.integrations.playbackChanged();
  }
  beginShutdown() {
    this.draining = true; this.commandGeneration++; this.unsubscribeEvents?.(); this.unsubscribeEvents = undefined;
    clearTimeout(this.timer); clearTimeout(this.noticeTimer); clearTimeout(this.memberRefresh); clearTimeout(this.volumeConfirmation); clearInterval(this.volumeTimer);
  }
  close(): void { this.closed = true; this.beginShutdown(); for (const wake of this.eventWaiters) wake(); this.volumeEpoch++; this.volumeTarget = undefined; this.own?.release?.(); this.pending?.release?.(); this.own = undefined; this.transferAttempt = undefined; this.pending = undefined; }
}
