import type { Engine } from './engine.js';
import type { PreparationManager } from './preparations.js';
import type { UserManager } from './users.js';
import { operation } from './operation.js';

/** Automatic play: when a song ends, start the selected participant's first upcoming saved song,
 * exactly as their own Play first selection would. Anything that prevents it (the setting switched
 * off, an empty list, a pending review, a disconnected source or speaker, a changed turn) leaves
 * the turn with them to choose as usual. */
export function attachAutoplay(engine: Engine, lists: PreparationManager, users: Pick<UserManager, 'listOwner' | 'ownerAvailable'>) {
  engine.attachAutoplay(async target => {
    const ownerId = users.listOwner(target.userId); if (!ownerId) return;
    await lists.playFirstFor(ownerId, { available: () => users.ownerAvailable(ownerId), ready: () => engine.autoplayReady(target) },
      (selection, entryId) => engine.autoplay(target, selection, entryId));
  });
  const adapter = engine.adapter;
  if (!adapter.stageNext) return;
  adapter.onTransition = (id, next, adopt) => engine.transition(id, next, adopt,
    () => users.listOwner(next.userId) === next.ownerId,
    playbackId => lists.recordTransition(next.ownerId, next.entryId, playbackId));

  // Subscribe only to the relevant private list. Discard stale resolutions, and
  // coalesce edits during an in-flight MA write into one fresh read of the head.
  let key: string | undefined;
  let unwatch: (() => void) | undefined;
  let generation = 0;
  let running = false;
  const update = (listChanged = false) => {
    const plan = engine.rollingPlan();
    const ownerId = plan?.target && users.listOwner(plan.target.userId);
    const identity = JSON.stringify([plan, ownerId]);
    if (!listChanged && identity === key) return;
    if (identity !== key) {
      key = identity;
      unwatch?.();
      unwatch = ownerId ? lists.watchOwner(ownerId, () => update(true)) : undefined;
    }
    generation++;
    if (running || !plan) return;
    running = true;
    engine.runAutoplay(async () => {
      const version = generation;
      const current = () => engine.live && version === generation;
      try {
        const head = ownerId && await lists.firstFor(ownerId);
        if (!current()) return;
        const next = ownerId && head && plan.target ? { ...plan.target, ownerId, ...head } : undefined;
        await operation('stage-next', () => adapter.stageNext!(plan.id, next, current));
      } finally {
        running = false;
        if (version !== generation) update(true);
      }
    });
  };
  engine.on('change', () => update());
}
