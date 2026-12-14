import type { CatalogueBrowse, View } from '../src/model';
import { requestJson } from './request';

/** Private catalogue lifetime excludes turn/speaker changes, but includes membership and credentials. */
export function catalogueIdentity(view: View | undefined) {
  return JSON.stringify([view?.roomId, view?.me?.id, view?.catalogue?.configured, view?.catalogue?.revision]);
}

type Preview = (page: CatalogueBrowse) => void;
type Early = { key: string; identity: string; controller: AbortController; result: Promise<CatalogueBrowse>;
  preview: { page?: CatalogueBrowse; show?: Preview } };

export class CatalogueController {
  private epoch = 0;
  private pending?: AbortController;
  private early?: Early;
  constructor(private getView: () => View | undefined, private request = requestJson) {}

  cancel() { this.epoch++; this.pending?.abort(); this.pending = undefined; this.unprepare(); }

  /** One current catalogue task: a newer one aborts it, and its result never crosses a catalogue or membership change. */
  private async task<T>(work: (signal: AbortSignal, current: () => boolean) => Promise<T>, pending = new AbortController()): Promise<T | undefined> {
    this.cancel(); this.pending = pending;
    const epoch = this.epoch; const identity = catalogueIdentity(this.getView());
    const current = () => epoch === this.epoch && identity === catalogueIdentity(this.getView());
    try { const result = await work(pending.signal, current); return current() ? result : undefined; }
    catch (error) { if (current()) throw error; return undefined; }
    finally { if (this.pending === pending) this.pending = undefined; }
  }

  /** A search finds artists only: music is chosen artist, then album, then track. */
  searchArtists(query: string) { return this.browse('artists', query); }

  /** Starts a browse when a finger or button goes down; the click that follows reuses it. */
  prepare(kind: 'artists' | 'albums' | 'tracks', value: string) {
    const key = JSON.stringify([kind, value]); if (this.early?.key === key) return;
    this.unprepare();
    const controller = new AbortController();
    const preview: Early['preview'] = {};
    const result = this.request<CatalogueBrowse>('/api/participant/browse', { kind, value }, 18_000, controller.signal,
      kind === 'tracks' ? page => {
        // Never show a pointer-down result before the click adopts this request.
        if (preview.show) preview.show(page); else preview.page = page;
      } : undefined);
    // If the final page (or an error) beats the click, skip the intermediate render.
    const settled = () => { preview.page = undefined; };
    void result.then(settled, settled);
    this.early = { key, identity: catalogueIdentity(this.getView()), controller, result, preview };
  }

  /** The pointer left or a scroll took over: the click is not coming. */
  unprepare() { this.early?.controller.abort(); this.early = undefined; }

  browse(kind: 'artists' | 'albums' | 'tracks', value: string, preview?: Preview) {
    const early = this.early; this.early = undefined;
    const reuse = early?.key === JSON.stringify([kind, value]) && early.identity === catalogueIdentity(this.getView());
    if (!reuse) early?.controller.abort();
    return this.task((signal, current) => {
      const show = kind === 'tracks' && preview ? (page: CatalogueBrowse) => { if (current()) preview(page); } : undefined;
      if (reuse) {
        early.preview.show = show;
        if (early.preview.page) show?.(early.preview.page);
        return early.result;
      }
      return this.request<CatalogueBrowse>('/api/participant/browse', { kind, value }, 18_000, signal, show);
    }, reuse ? early.controller : undefined);
  }
}
