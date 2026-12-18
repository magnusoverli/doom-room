import type { CatalogueTrack, CatalogueArtist, CatalogueAlbum, CatalogueBrowse, ReleaseActions, View } from '../src/model';
import { el, link } from './dom';
import { whenIdle } from './idle';
import { roomLogoMark, setRoomLogo } from './room-logo';
import { ListeningOrder } from './listening-order';
import { AppHeader } from './app-header';
import { pageForPath, pageTitles } from './navigation';
import { progressConnected, displayedProgress, ArtworkView } from './media';
import { PlayerController } from './player-controller';
import { Playback, roomMessages } from './playback';
import { ViewNodes, children, prop, text, attr } from './view-nodes';
import { CatalogueRow } from './catalogue-row';
import { releaseFilters, visibleReleases, type ReleaseSort } from './release-filters';
import { PublicRoom } from './public-room';
import { displayHasSideRail, observeDisplayLayout } from './display-stage';
import { joinQrImage } from './join-qr';
import { PreparationController, operationId } from './preparation-controller';
import { PreparationPanel, searchIcon } from './preparation-panel';
import { receiveSpectrum } from './room-spectrum';
import type { PreparationView, PreparedEntryView } from '../src/preparations';
import { requestJson } from './request';
import { CatalogueController, catalogueIdentity } from './catalogue-controller';
import { participantEvents } from './participant-events';
import { BrowseHistory } from './browse-history';
import { TurnBar } from './turn-bar';
import { copyButton } from './copy-text';
import { appPath, pagePath, setGuestOrigin } from './paths';
import { joinPanel } from './join-panel';
import { ParticipantAccess } from './participant-access';
import type { UserDirectory } from '../src/model';
import { pinInput } from './user-pin';
import { pageFrame, workspaceGrid, slot, stackedLayout } from './page-layout';
import { panel, pageHeading, notice } from './ui-components';
import { productName, productTagline } from '../src/product';
import { mountUserSettings } from './user-settings';
import { watchUserDirectory } from './user-directory';

export function mountPage(root: HTMLElement, appHeader: AppHeader, listeningOrder: ListeningOrder, navigate: (path: string, replace?: boolean) => void) {
const page = pageForPath(pagePath(location.pathname));
document.title = `${pageTitles[page]} · ${productName}`;
if (page === 'user-settings') return mountUserSettings(root, appHeader, listeningOrder);
const lifecycle = new AbortController();
const signal = lifecycle.signal;
const liveRegion = () => {
  const region = el('div', undefined, 'sr-only');
  region.setAttribute('role', 'status'); region.setAttribute('aria-live', 'polite'); region.setAttribute('aria-atomic', 'true');
  return region;
};
const turnAnnouncement = liveRegion();
const searchAnnouncement = liveRegion();
if (page === 'participant') document.body.append(turnAnnouncement, searchAnnouncement);
let view: View | undefined;
const catalogue = new CatalogueController(() => view);
let realtime = false;
let busy = false;
let error = '';
/** A search finds artists; an artist shows albums; an album shows its tracks. Songs are never searched for. */
let results: CatalogueTrack[] = [];
let searchText = '';
let searchDone = false;
let searching = false;
let catalogueBusy = false;
let catalogueError = '';
type CatalogueAction = (showPreview: () => void) => Promise<boolean | void>;
let catalogueRetry: CatalogueAction | undefined;
let catalogueRetryReplace = false;
let catalogueSequence = 0;
let artists: CatalogueArtist[] = [];
let releases = releaseFilters([]);
let releaseIndex = 0;
let releaseActions: ReleaseActions = {};
let releaseQuery = '';
let releaseSort: ReleaseSort = 'newest';
let loadingReleases = false;
let releaseMessage = '';
let filteredReleases: { category: CatalogueAlbum[]; query: string; sort: ReleaseSort; items: CatalogueAlbum[] } | undefined;
function currentReleases(category: CatalogueAlbum[]) {
  if (filteredReleases?.category !== category || filteredReleases.query !== releaseQuery || filteredReleases.sort !== releaseSort) {
    filteredReleases = { category, query: releaseQuery, sort: releaseSort, items: visibleReleases(category, releaseQuery, releaseSort) };
  }
  return filteredReleases.items;
}
let chosenArtist: CatalogueArtist | undefined;
let chosenAlbum: CatalogueAlbum | undefined;
let artistNotices: string[] = [];
let albumNotices: string[] = [];
let trackNotices: string[] = [];
let partialTracks = false;
const interruptedAlbum = 'Showing one music service. Reopen this album to check the others.';
/** Phones: search fills the screen while open (body[data-music-search], music-collection.css). It is part of
 * browse history, so Back steps out of an album or artist and then closes it. Desktop never opens it. */
let searchOpen = false;
/** History entries added since the sheet opened, so Done can return to the page in one step. */
let sheetDepth = 0;
const batchSize = 50;
let visibleRows = batchSize;
let releaseBatch: (() => void) | undefined;
function stopBatches() { releaseBatch?.(); releaseBatch = undefined; }
signal.addEventListener('abort', stopBatches, { once: true });
const browseSnapshot = () => ({ results, searchText, searchDone, artists, releases, releaseIndex, chosenArtist, chosenAlbum,
  releaseActions, releaseQuery, releaseSort,
  artistNotices, albumNotices, trackNotices, partialTracks, visibleRows, scroll: scrollY, searchOpen, sheetDepth });
function setSearchOpen(open: boolean) {
  searchOpen = open; if (!open) sheetDepth = 0;
  if (page === 'participant') document.body.dataset.musicSearch = open ? 'open' : 'closed';
}
/** Restores a browse snapshot; without one, clears all results (optionally keeping the typed query). */
function restoreBrowse(snapshot?: ReturnType<typeof browseSnapshot>, query = snapshot?.searchText ?? '') {
  visibleRows = snapshot?.visibleRows ?? batchSize;
  results = snapshot?.results ?? []; searchText = query; searchDone = snapshot?.searchDone ?? false;
  artists = snapshot?.artists ?? []; releases = snapshot?.releases ?? releaseFilters([]); releaseIndex = snapshot?.releaseIndex ?? 0;
  releaseActions = snapshot?.releaseActions ?? {}; releaseQuery = snapshot?.releaseQuery ?? ''; releaseSort = snapshot?.releaseSort ?? 'newest';
  filteredReleases = undefined;
  chosenArtist = snapshot?.chosenArtist; chosenAlbum = snapshot?.chosenAlbum;
  artistNotices = snapshot?.artistNotices ?? []; albumNotices = snapshot?.albumNotices ?? [];
  partialTracks = snapshot?.partialTracks ?? false;
  trackNotices = partialTracks ? [interruptedAlbum] : snapshot?.trackNotices ?? [];
}
function resetBrowse(snapshot?: ReturnType<typeof browseSnapshot>) {
  catalogue.cancel(); resetCatalogueTask();
  restoreBrowse(snapshot);
}
const browseHistory = page === 'participant' ? new BrowseHistory(browseSnapshot, snapshot => {
  const closing = searchOpen && !snapshot?.searchOpen;
  resetBrowse(closing ? undefined : snapshot);
  setSearchOpen(Boolean(snapshot?.searchOpen)); sheetDepth = snapshot?.sheetDepth ?? 0;
  render(); window.scrollTo({ top: snapshot?.scroll ?? 0, behavior: 'instant' });
  if (closing) searchClosed();
}) : undefined;
/** Phones: opens the search sheet over the page, at the top, ready to type. */
function openSearch(focus = true) {
  if (!searchOpen && browseHistory) {
    browseHistory.remember(); // The page as it was, with its scroll position, for Back and Done.
    resetBrowse();
    setSearchOpen(true); sheetDepth = 1;
    render(); window.scrollTo({ top: 0, behavior: 'instant' });
    browseHistory.push();
  }
  // Synchronous within the tap, so phones show the keyboard.
  if (focus) { restoringFocus = true; document.getElementById('catalogue-search')?.focus({ preventScroll: true }); restoringFocus = false; }
}
/** Done: return to the page in one step. */
function closeSearch() {
  if (!searchOpen) return;
  catalogue.cancel(); stopBatches();
  if (browseHistory && sheetDepth > 0) { history.go(-sheetDepth); return; }
  resetBrowse();
  setSearchOpen(false); render(); searchClosed();
}
/** Back at the page where search was opened, so the next pick stays in view. Songs added while searching
 * join the end of the list, further down the page. */
function searchClosed() {
  browseHistory?.discardForward();
  restoringFocus = true; document.getElementById('music-search-open')?.focus({ preventScroll: true }); restoringFocus = false;
}
let stream: { close(): void } | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let releaseEvents = () => {};
let qrUrl = '';
let qrImage = '';
let nicknameDraft = '';
let pinDraft = '';
let userDirectory: UserDirectory | undefined;
let selectedUser: string | undefined;
let loadingUsers = false;
let closeUserDirectory: (() => void) | undefined;
let userDirectorySequence = 0;
let registrationOperation = operationId();
let joinError = '';
let accessEnded = false;
let publicRoom: PublicRoom | undefined;
let settingsMounted = false;
const participantNodes = new ViewNodes();
const hostNodes = new ViewNodes();
const pageNodes = new ViewNodes();
const entryNodes = new ViewNodes();
const catalogueRows = new Map<string, CatalogueRow>();
document.body.dataset.view = page;
listeningOrder.setDisplay(page === 'display');
const player = new PlayerController({
  role: page === 'host' ? 'host' : 'participant', getView: () => view,
  position: displayedProgress,
  canSend: () => (page === 'host' || page === 'participant') && realtime && Boolean(view?.connected),
  request: async (path, data) => {
    if (path === '/api/participant/preparations/play') {
      const ownerId = library.view?.ownerId;
      const result = await api<{ view: View; preparation?: PreparationView; warning?: string }>(path, data);
      if (ownerId === library.view?.ownerId) { if (result.preparation) library.accept(result.preparation); if (result.warning) library.warning = result.warning; } return result.view;
    }
    return api<View>(path, data);
  }, accept,
  resync: async () => { try { accept(await api<View>(`/api/${page}/state`)); } catch { realtime = false; render(); } },
  changed: kind => {
    if (kind === 'volume' && view) playback?.updateVolume(player.project(view).volume);
    else renderParticipantPlayer();
  },
  failed: message => { error = message; render(); },
});
const library = new PreparationController(() => {
  if (page === 'participant' && view?.me && root.querySelector('.preparation-list')) { music.refresh(); renderParticipantPlayer(); } else render();
}, () => Boolean(view?.me));
const music = new PreparationPanel(library, { getView: () => view, starting: () => player.starting, changed: render, search: searchFor, openSearch: () => openSearch() });
/** Runs an artist search as if typed, for example for the artist of a song an import didn't find. */
function searchFor(query: string) {
  if (stackedLayout()) openSearch(false);
  const input = document.getElementById('catalogue-search') as HTMLInputElement | null;
  const form = input?.form; if (!input || !form) return;
  input.value = searchText = query.slice(0, input.maxLength > 0 ? input.maxLength : 200);
  if (searchOpen) { form.requestSubmit(); return; }
  document.getElementById('music-find')?.scrollIntoView({ block: 'start', behavior: 'instant' });
  form.requestSubmit(); input.focus({ preventScroll: true });
}
const playbackOptions = { run, volume: (level: number, commit: boolean) => player.volume(level, commit) };
const playback = page === 'host' ? new Playback({ ...playbackOptions, role: 'host',
  control: action => { error = ''; player.control(action); },
  advance: turnId => { player.cancel(); return mutate('/api/host/advance', { turnId }); },
  stop: (turnId, playbackId) => { player.cancel(); return mutate('/api/host/stop', { turnId, playbackId }); },
}) : page === 'participant' ? new Playback({ ...playbackOptions, role: 'participant',
  playFirst: () => playFirstSelection(),
  find: () => findSong(),
  next: () => playFirstSelection(false),
  seek: position => run(async () => {
    const current = view; const song = current?.ownPlayback;
    if (!current?.myTurn || !song || song.status !== 'playing') return;
    await mutate('/api/participant/seek', { turnId: current.turnId, playbackId: song.id, position });
  }),
  control: action => { error = ''; player.control(action); },
  reveal: () => { error = ''; player.reveal(); },
  finish: () => { player.cancel(); return mutate('/api/participant/finish', { turnId: view?.turnId }); },
}) : undefined;
listeningOrder.setManagement(page === 'host' ? {
  disabled: () => busy || !realtime || !view?.connected,
  manage: (person, action, revision) => run(async () => {
    if (!view?.turnId) return;
    if (action === 'give' || person.id === view.current?.id) player.cancel();
    await mutate('/api/host/turn', { id: person.id, action, revision, turnId: view.turnId });
    listeningOrder.announce(action === 'give' ? `It’s ${person.nickname}’s turn.` :
      `${person.nickname}’s turns ${action === 'pause' ? 'paused' : 'resumed'}.`);
  }),
  reorder: ({ id, ids, revision }) => run(async () => {
    if (!view) return;
    const name = view.rotation?.find(person => person.id === id)?.nickname ?? 'Participant';
    try {
      await mutate('/api/host/reorder', { ids, revision }); listeningOrder.announce(`Moved ${name} to position ${ids.indexOf(id) + 1}.`);
    } catch (cause) { listeningOrder.announce('Order could not be confirmed. Review the current order and try again.'); throw cause; }
  }),
} : undefined);
const pageContent = el('div', undefined, 'app-content'); pageContent.id = 'main-content'; pageContent.tabIndex = -1;
root.replaceChildren(pageContent);
const turnBar = page === 'participant' ? new TurnBar({ play: () => playFirstSelection(), find: () => findSong() }) : undefined;
if (turnBar) root.append(turnBar.element);
/** Your turn with nothing saved: search, on phones as the sheet with the keyboard up. */
function findSong() {
  if (stackedLayout()) { openSearch(); return; }
  document.getElementById('music-find')?.scrollIntoView({ block: 'start', behavior: 'instant' });
  document.getElementById('catalogue-search')?.focus({ preventScroll: true });
}
/** The turn bar follows the player's own state: your turn, with no song of yours started yet. */
function updateTurnBar() {
  if (!turnBar) return;
  const current = view?.me ? view : undefined; const own = current?.myTurn ? player.project(current).ownPlayback : undefined;
  const next = library.view?.upcoming[0]; const permitted = Boolean(realtime && current?.connected && current.myTurn);
  turnBar.observe(root.querySelector('#participant-player'));
  turnBar.update({
    active: Boolean(current?.myTurn && (!own || own.status === 'stopped')), next: next?.title, starting: player.starting, searching: searchOpen,
    ready: Boolean(next && next.sourceAvailable !== false && permitted && current?.catalogue?.playbackAvailable
      && !library.loading && !library.stalled && !library.view?.reviewEntryId),
  });
}
/** The tab title says when it is your turn, also from another app's tab switcher. */
function updateTitle() {
  const title = `${page === 'participant' && view?.me && view.myTurn ? '● Your turn · ' : ''}${pageTitles[page]} · ${productName}`;
  if (document.title !== title) document.title = title;
}
/** Your turn just started: a short vibration where supported, and a highlight on the player, or on the turn bar
 * when the player is out of sight. */
function turnArrived() {
  try { navigator.vibrate?.([180, 90, 180]); } catch { /* Vibration is optional and often unavailable. */ }
  turnBar?.pulse();
  const card = root.querySelector<HTMLElement>('#participant-player'); if (!card) return;
  card.classList.remove('turn-arrived'); void card.offsetWidth; card.classList.add('turn-arrived');
  setTimeout(() => card.classList.remove('turn-arrived'), 2600);
}
/** The player changes height between waiting and your turn. When it is scrolled out of view
 * above, keep the content being read in place instead of letting it jump. */
function holdBelowPlayer(update: () => void) {
  const card = page === 'participant' ? root.querySelector<HTMLElement>('#participant-player') : null;
  const before = card?.getBoundingClientRect();
  update();
  if (!card?.isConnected || !before || before.bottom > 0) return;
  const shift = card.getBoundingClientRect().bottom - before.bottom;
  if (Math.abs(shift) >= 1) window.scrollBy({ top: shift, behavior: 'instant' });
}
/** Layouts without a side column draw the join code in the play-order bar, whatever the placement setting says. */
const qrInOrder = () => page === 'display' && (!displayHasSideRail() || view?.background?.settings.qrPlacement === 'play-order');
const updateHeader = () => {
  if (signal.aborted) return;
  updateTitle();
  progressConnected(realtime && Boolean(view?.connected));
  if (view) appHeader.update({ view });
  // Room pages deliver the order with their first view. Opening the public order
  // feed while that view (or membership) is pending would only close it again.
  const awaitingView = !view && (page === 'host' || page === 'display' ? !error
    : (page === 'participant' || page === 'join') && participantAccess.state === 'checking');
  if (!awaitingView) listeningOrder.update(view, realtime && navigator.onLine);
  const headerQr = qrInOrder();
  listeningOrder.setDisplayInvitation(headerQr ? view?.joinUrl : undefined, headerQr ? qrImage : undefined);
};
const participantAccess = new ParticipantAccess(
  () => api<View>('/api/participant/state'), () => navigator.onLine,
  next => {
    if (signal.aborted) return;
    if (page === 'join') { view = next; navigate(appPath('/participant'), true); return; }
    const changed = view?.roomId !== next.roomId || view.me?.id !== next.me?.id;
    if (view?.me && view.me.id !== next.me?.id) { library.clearIdentity(); music.stopUploads(); }
    accept(next); if (!stream || changed) subscribe('participant');
    if (changed || !library.view) void library.start();
  },
  () => {
    if (signal.aborted) return;
    view = undefined; realtime = false; stream?.close(); stream = undefined; player.cancel(); catalogue.cancel(); library.clearIdentity(); music.stopUploads();
    participantNodes.clear(); playback?.clear(); catalogueRows.clear();
    resetCatalogueTask(); restoreBrowse(undefined, searchText);
    setSearchOpen(false); browseHistory?.reset();
    searchAnnouncement.textContent = '';
    void loadUsers();
  }, render,
);
let restoringFocus = false;
function keepMusicFocusVisible() {
  if (signal.aborted || restoringFocus || page !== 'participant') return;
  const focused = document.activeElement;
  if (!(focused instanceof HTMLElement) || !focused.closest('.music-workspace')) return;
  const headerBottom = Math.max(0, appHeader.element.getBoundingClientRect().bottom) + 12;
  // Phone search sheet: its sticky field and Done cover the top; they are never scrolled for.
  const sheetBar = searchOpen && stackedLayout() ? root.querySelector<HTMLElement>('.search-sheet-bar') : null;
  if (sheetBar && focused.closest('.search-sheet-bar')) return;
  const obstruction = sheetBar ? sheetBar.getBoundingClientRect().bottom + 8 : headerBottom;
  const rect = focused.getBoundingClientRect();
  if (rect.top < obstruction) window.scrollBy({ top: rect.top - obstruction, behavior: 'instant' });
}
root.addEventListener('focusin', () => {
  const focused = document.activeElement;
  if (!restoringFocus) requestAnimationFrame(() => { if (document.activeElement === focused) keepMusicFocusVisible(); });
}, { signal });
/** Short screens (and the on-screen keyboard) get a smaller list. Only the flag is written, and only when it
 * changes: iOS fires viewport resizes continuously while the address bar collapses or the keyboard moves. */
function applyMusicViewport() {
  const short = String(Math.min(innerHeight, window.visualViewport?.height ?? innerHeight) < 600);
  if (document.body.dataset.shortViewport !== short) document.body.dataset.shortViewport = short;
}
let viewportFrame = 0;
/** Resize bursts become one update, and one focus check, per animation frame. */
function updateMusicViewport() {
  if (viewportFrame) return;
  viewportFrame = requestAnimationFrame(() => { viewportFrame = 0; if (signal.aborted) return; applyMusicViewport(); keepMusicFocusVisible(); });
}
if (page === 'participant') {
  applyMusicViewport(); window.addEventListener('resize', updateMusicViewport, { signal }); window.visualViewport?.addEventListener('resize', updateMusicViewport, { signal });
  signal.addEventListener('abort', () => cancelAnimationFrame(viewportFrame), { once: true });
}

async function api<T>(path: string, data?: unknown): Promise<T> {
  // Playback may include upstream resolution and bounded transport verification.
  signal.throwIfAborted();
  const result = await requestJson<T>(path, data, data === undefined ? 15_000 : 120_000, data === undefined ? signal : undefined);
  signal.throwIfAborted();
  return result;
}
async function run(action: () => Promise<void> | void) {
  if (busy) return;
  const focusId = document.activeElement instanceof HTMLElement ? document.activeElement.id : '';
  busy = true; error = ''; render();
  try { await action(); }
  catch (cause) {
    error = cause instanceof Error ? cause.message : 'Connection failed. Try again.';
    // Do not retry mutations automatically: the server may already have committed.
    if (view && (page === 'host' || page === 'participant')) {
      try { accept(await api<View>(`/api/${page}/state`)); } catch { realtime = false; }
    }
  } finally {
    busy = false; render();
    if (!signal.aborted && focusId && document.activeElement === document.body) document.getElementById(focusId)?.focus({ preventScroll: true });
  }
}
function resetCatalogueTask() {
  loadingReleases = false; releaseMessage = '';
  catalogueSequence++; catalogueBusy = false; searching = false; catalogueError = ''; catalogueRetry = undefined;
}
function acceptReleases(response: CatalogueBrowse, extend = false) {
  const selected = extend && releases[releaseIndex]?.label;
  releases = releaseFilters(response.albums ?? []);
  releaseIndex = Math.max(0, releases.findIndex(filter => filter.label === selected));
  releaseActions = { nextReleases: response.nextReleases, discography: response.discography };
  albumNotices = response.notices ?? [];
  if (!extend) { releaseQuery = ''; releaseSort = 'newest'; }
}
/** Keep the current list usable while extending it. A failed page leaves its own retry button. */
async function extendReleases(kind: 'more-releases' | 'discography', value: string) {
  if (loadingReleases || catalogueBusy) return;
  const sequence = ++catalogueSequence;
  loadingReleases = true; releaseMessage = 'Checking for more releases…'; render();
  try {
    const page = await catalogue.browse(kind, value);
    if (sequence !== catalogueSequence || !page) return;
    acceptReleases(page, true);
    visibleRows += batchSize;
    releaseMessage = `${page.albums?.length ?? 0} releases loaded across all categories.`;
  } catch (cause) {
    if (sequence === catalogueSequence) releaseMessage = cause instanceof Error ? cause.message : 'Could not check more releases. Try again.';
  } finally {
    if (sequence === catalogueSequence) { loadingReleases = false; render(); browseHistory?.remember(); }
  }
}
function showCatalogueStart() {
  const results = root.querySelector<HTMLElement>('.catalogue-results');
  if (!results) return;
  const header = appHeader.element;
  const top = getComputedStyle(header).position === 'sticky' ? header.getBoundingClientRect().bottom + 12 : 12;
  const start = results.getBoundingClientRect();
  const first = (results.querySelector('.track-row') ?? results).getBoundingClientRect();
  const height = Math.min(innerHeight, window.visualViewport?.height ?? innerHeight);
  if (start.top < top || first.bottom > height) {
    const search = root.querySelector('.catalogue-panel')!.getBoundingClientRect();
    const target = first.bottom - search.top <= height - top ? search.top : results.getBoundingClientRect().top;
    window.scrollTo({ top: Math.max(0, scrollY + target - top), behavior: 'instant' });
  }
}
/** `replace`: the new list takes the current history entry's place (a new search in the phone sheet). */
async function runCatalogue(action: CatalogueAction, replace = false) {
  loadingReleases = false; releaseMessage = '';
  // browse() adopts the pointer-down request before cancelling older work.
  const sequence = ++catalogueSequence;
  const focusId = document.activeElement instanceof HTMLElement ? document.activeElement.id : '';
  let opened = false;
  catalogueBusy = true; catalogueError = ''; catalogueRetry = undefined; render();
  // Navigate once, on the first usable list. Upgrading the rows later must
  // preserve scroll, focus, expanded batches and the single Back step.
  const present = (newList: boolean) => {
    if (sequence !== catalogueSequence) return;
    if (opened) { render(); browseHistory?.remember(); return; }
    if (newList) visibleRows = batchSize;
    catalogueBusy = false; searching = false; render();
    if (focusId && document.activeElement === document.body) {
      restoringFocus = true;
      document.getElementById(focusId)?.focus({ preventScroll: true });
      restoringFocus = false;
    }
    if (!newList) return;
    opened = true;
    if (searchOpen) window.scrollTo({ top: 0, behavior: 'instant' }); else showCatalogueStart();
    if (replace) browseHistory?.remember();
    else { if (searchOpen) sheetDepth++; browseHistory?.push(); }
  };
  let newList = false;
  try { newList = await action(() => present(true)) === true; }
  catch (cause) {
    if (sequence !== catalogueSequence) return;
    catalogueError = cause instanceof Error ? cause.message : 'Music could not be loaded. Try again.';
    catalogueRetry = action; catalogueRetryReplace = replace || opened;
  } finally {
    if (sequence === catalogueSequence && opened && partialTracks) trackNotices = [interruptedAlbum];
    present(newList);
  }
}
function participantLayoutKey(current: View) {
  return JSON.stringify({ ...current, revision: undefined, output: undefined, ownPlayback: undefined, progress: undefined, playbackStatus: undefined, nowPlaying: undefined,
    volume: [current.volume?.available, current.volume?.revision] });
}
function accept(next: View) {
  if (signal.aborted) return;
  accessEnded = false;
  if (next.me) { closeUserDirectory?.(); closeUserDirectory = undefined; }
  // Revisions only order views from one server run: a restarted server may continue from a lower one.
  if (view?.roomId === next.roomId && view.epoch === next.epoch && view.revision > next.revision) return;
  if (view?.volume?.revision === next.volume?.revision && (view?.volume?.generation ?? 0) > (next.volume?.generation ?? 0)) next = { ...next, volume: view!.volume };
  if (catalogueIdentity(view) !== catalogueIdentity(next)) {
    catalogueRows.clear();
    resetBrowse();
    setSearchOpen(false); browseHistory?.reset();
    if (page === 'participant') void library.refresh();
  }
  // Position/volume snapshots do not rebuild browsing forms or reload all artwork.
  const telemetryOnly = view && JSON.stringify({ ...view, progress: undefined, volume: [view.volume?.available, view.volume?.revision] }) === JSON.stringify({ ...next, progress: undefined, volume: [next.volume?.available, next.volume?.revision] });
  const playerOnly = page === 'participant' && view?.me && participantLayoutKey(view) === participantLayoutKey(next);
  const arrived = page === 'participant' && Boolean(view?.me && next.me?.id === view.me.id && !view.myTurn && next.myTurn);
  view = next;
  setRoomLogo(next.logo);
  updateHeader();
  if (next.joinUrl) setGuestOrigin(new URL(next.joinUrl).origin);
  player.observe(next);
  if (page !== 'display' && telemetryOnly && root.querySelector('main')) {
    const shown = player.project(next);
    playback?.updateTelemetry(shown.progress, shown.volume); return;
  }
  if (playerOnly) { renderParticipantPlayer(); return; }
  if (page === 'participant' && next.me) {
    const position = next.position;
    const turnMessage = next.me.turnsPaused ? 'Your turns are paused.' : next.myTurn ? 'It’s your turn to share.'
      : next.current ? `${next.current.nickname}’s turn. ${position?.turnsUntil === 1 ? 'You are up next.' : position?.turnsUntil != null ? `Your turn is ${position.turnsUntil} turns away.` : ''}`
      : 'The Doom Room is ready.';
    if (turnAnnouncement.textContent !== turnMessage) turnAnnouncement.textContent = turnMessage;
  }
  if (!next.joinUrl) { qrUrl = ''; qrImage = ''; }
  if (next.joinUrl && next.joinUrl !== qrUrl) {
    qrUrl = next.joinUrl; qrImage = '';
    const url = qrUrl;
    // Only the host desk and display draw QR codes; guests never load the encoder.
    void joinQrImage(url).then(image => {
      if (qrUrl === url) { qrImage = image; render(); }
    }).catch(() => {});
  }
  render();
  if (arrived) turnArrived();
}
function subscribe(role: 'host' | 'participant' | 'display') {
  if (signal.aborted) return;
  clearTimeout(reconnectTimer);
  stream?.close();
  const state = (event: MessageEvent) => {
    if (signal.aborted || stream !== connection || !navigator.onLine) return;
    if (!view) error = '';
    const reconnecting = !realtime; realtime = true;
    accept(JSON.parse((event as MessageEvent).data) as View);
    if (reconnecting) render();
  };
  const revoked = () => {
    if (signal.aborted || stream !== connection) return;
    accessEnded = true;
    turnAnnouncement.textContent = 'You have been removed from the Doom Room.';
    error = '';
    participantAccess.revoke(); music.stopUploads();
  };
  const failed = () => {
    if (signal.aborted || stream !== connection) return;
    if (!view && role !== 'participant') error = 'Cannot connect to the app. Check the connection and reload.';
    realtime = false; player.cancel(); render();
    // Removal can race the initial/reopened stream before it can emit revoked.
    if (role === 'participant') void participantAccess.check();
    // EventSource retries network interruptions itself, but some HTTP failures close it permanently.
    else if (connection instanceof EventSource && connection.readyState === EventSource.CLOSED) {
      connection.close(); stream = undefined;
      reconnectTimer = setTimeout(() => { if (!signal.aborted && navigator.onLine && !accessEnded) subscribe(role); }, 3000);
    }
  };
  const connection = role === 'participant'
    ? { close: participantEvents.subscribe('room', { state, revoked, error: failed }) }
    : new EventSource(appPath(`/api/${role}/events`));
  stream = connection;
  if (connection instanceof EventSource) {
    receiveSpectrum(connection);
    connection.addEventListener('state', event => state(event as MessageEvent));
    connection.addEventListener('revoked', revoked); connection.onerror = failed;
  }
}
async function mutate(path: string, data: unknown) { accept(await api<View>(path, data)); }

function qrCard() {
  const card = panel('qr-card');
  card.append(el('h2', 'Invite people'));
  if (!view?.joinUrl) { card.append(el('p', view?.guestAccess?.message ?? 'Preparing guest link…'), link('Guest access settings', '/host/settings#access')); return card; }
  if (view.guestAccess) card.append(el('p', view.guestAccess.message, 'muted small'));
  const qr = el('div', undefined, 'invitation-qr');
  if (qrImage) { const img = el('img'); img.src = qrImage; img.alt = 'Scan to join the Doom Room'; qr.append(img); }
  qr.append(el('p', 'Scan the QR code to join.', 'muted')); card.append(qr);
  const address = el('input'); address.value = view.joinUrl; address.readOnly = true; address.setAttribute('aria-label', 'Join link'); address.className = 'join-link-field';
  const sharing = el('div', undefined, 'invitation-sharing'); sharing.append(address, copyButton('Copy join link', address)); card.append(sharing);
  const invitation = link('Open guest invitation ↗', view.joinUrl); invitation.target = '_blank'; invitation.rel = 'noopener noreferrer'; card.append(invitation);
  if (view.displayUrl) {
    const display = link('Open room display ↗', view.displayUrl); display.target = '_blank'; display.rel = 'noopener noreferrer'; card.append(display);
  }
  return card;
}
/** The display keeps one stage from the first paint: connecting, resting and playing share its layout. */
function renderDisplay() {
  if (!publicRoom?.element.isConnected) {
    publicRoom?.destroy();
    publicRoom = new PublicRoom();
    const message = notice('', 'error'); message.id = 'display-notice';
    pageContent.replaceChildren(message, publicRoom.element);
  }
  const message = document.getElementById('display-notice')!; text(message, error); prop(message, 'hidden', !error);
  if (view) publicRoom.update(view, realtime, qrImage, qrInOrder()); else publicRoom.connecting();
}
function host() {
  const v = hostNodes;
  const main = v.get('main', () => { const node = pageFrame('workspace', 'host-page'); node.setAttribute('aria-label', 'Host desk'); return node; });
  const heading = v.get('heading', () => pageHeading('Host desk'));
  const grid = v.get('grid', () => workspaceGrid('sidebar'));
  const workspace = v.get('workspace', () => { const node = slot(el('div', undefined, 'host-workspace stack'), 'primary'); node.id = 'overview'; return node; });
  const aside = v.get('invitations', () => { const node = slot(el('aside', undefined, 'host-invitations'), 'secondary'); node.id = 'room-invitation'; node.setAttribute('aria-label', 'Room invitation'); return node; });
  const invitation = v.get('invitation-state', () => ({ key: '' }));
  const invitationKey = JSON.stringify([view?.joinUrl, view?.displayUrl, qrImage, view?.guestAccess]);
  if (invitation.key !== invitationKey) { invitation.key = invitationKey; children(aside, qrCard()); }
  children(grid, workspace, aside); children(main, heading, grid);
  if (!view) return main;
  const active = view.active ?? [];
  main.classList.toggle('is-empty', !active.length);
  if (!active.length) {
    children(workspace, v.el('empty', 'p', 'Share the room. The first person to join gets the first turn.', 'muted'),
      !view.playbackAvailable && v.get('setup', () => link('Set up music and speaker', '/host/settings')));
    return main;
  }
  children(workspace, renderPlayback(view), v.el('order-hint', 'p', 'Select a participant above to manage turns. Drag to reorder.', 'muted small'));
  return main;
}
function renderParticipantPlayer() {
  if (signal.aborted) return;
  const card = root.querySelector('.playback-card');
  if (page !== 'participant' || !view?.me || !card || root.querySelector('.app-content > .error')) { render(); return; }
  const current = view; holdBelowPlayer(() => renderPlayback(current));
  updateTurnBar();
  // Starting a track changes availability, not the search/list layout or their DOM state.
  for (const control of root.querySelectorAll<HTMLButtonElement>('[data-player-ready]')) prop(control, 'disabled', control.dataset.playerReady !== 'true' || player.starting);
}
function renderPlayback(current: View) {
  return playback!.update({ view: current, projected: player.project(current), online: realtime, busy, starting: player.starting,
    error,
    firstSelection: page === 'participant' ? library.view?.upcoming[0] : undefined,
    // Edits still being saved do not hold Play back: it waits for them (playFirstSelection).
    selectionReady: !library.loading && !library.stalled && !library.view?.reviewEntryId });
}
/** `confirmReplace` false: Next track in the "continue this playlist" mode, which replaces the song without asking. */
function playFirstSelection(confirmReplace = true) {
  error = '';
  if (!library.view?.upcoming[0] || (confirmReplace && !replaceConfirmed())) return;
  void (async () => {
    // List changes made before Play are saved first, so the song that starts is the one shown first.
    if (!await library.settled()) { render(); return; }
    const entry = library.view?.upcoming[0];
    if (!entry || !library.view) return;
    playPrepared(entry, library.view.revision);
  })();
}
function playPrepared(entry: PreparedEntryView, revision: number) {
  const track: CatalogueTrack = { id: `prepared:${entry.id}`, title: entry.title, artist: entry.artist, album: entry.album, version: entry.version,
    provider: entry.provider, duration: entry.duration, available: entry.sourceAvailable !== false, artwork: entry.artwork, artistArtwork: entry.artistArtwork };
  player.play(track, { entryId: entry.id, revision });
}
function participant() {
  if (!view?.me) return participantEntry();
  const v = participantNodes;
  const main = v.get('main', () => pageFrame('workspace', 'participant-page'));
  const position = view.position;
  const state = view.myTurn ? 'mine' : position?.turnsUntil === 1 ? 'next' : 'listening';
  attr(main, 'data-turn-state', state);
  const hero = v.el('hero', 'section', undefined, `participant-hero is-${state}`); attr(hero, 'aria-label', 'Your turn status');
  const title = v.el('title', 'h1', view.myTurn ? 'Your turn.' : view.current ? `${view.current.nickname}’s turn.` : 'All turns paused.'); prop(title, 'title', title.textContent!);
  const distance = v.el('distance', 'p', view.me.turnsPaused ? 'Your turns are paused' : !view.myTurn && position ? position.turnsUntil === 1 ? 'You’re next' : `${position.turnsUntil} turns away` : '', 'turn-distance');
  const shortcuts = v.el('shortcuts', 'nav', undefined, 'music-shortcuts'); attr(shortcuts, 'aria-label', 'Your music shortcuts');
  const find = v.get('find', () => link('Find music', '#music-find', 'secondary button'));
  find.onclick = event => { event.preventDefault(); document.getElementById('catalogue-search')?.focus({ preventScroll: true }); document.getElementById('music-find')?.scrollIntoView({ block: 'start', behavior: 'instant' }); };
  const list = v.el('list-shortcut', 'button', 'Your playlist', 'secondary'); prop(list, 'type', 'button'); list.onclick = () => music.focusList();
  children(shortcuts, find, list); children(hero, title, distance, shortcuts);
  const search = v.get('search', () => { const node = el('section', undefined, 'catalogue-panel'); node.setAttribute('aria-labelledby', 'music-find-title'); return node; });
  const searchHeading = v.get('search-heading', () => el('div', undefined, 'catalogue-toolbar'));
  const searchTitle = v.get('search-title', () => { const node = el('div', undefined, 'catalogue-title'); const heading = el('h2', 'Find music'); heading.id = 'music-find-title'; node.append(heading); return node; });
  const searchNodes: Node[] = [searchHeading];
  // Without Music Assistant there is nothing to search: say who can fix it instead of offering a dead form.
  const connected = Boolean(view.catalogue?.configured);
  if (!connected || !view.catalogue?.playbackAvailable) {
    const hint = v.el('speaker-hint', 'p', undefined, 'muted small');
    const prefix = v.get('speaker-prefix', () => document.createTextNode(''));
    text(prefix, !connected ? 'Connect Music Assistant in ' : view.output?.name ? 'Check the speaker in ' : 'Choose a speaker in ');
    const suffix = v.get('speaker-suffix', () => document.createTextNode(''));
    text(suffix, !connected ? ' to find music.' : ' before playing. You can still prepare tracks.');
    children(hint, prefix, v.get('speaker-settings', () => link('host settings', '/host/settings', 'inline-link')), suffix); searchNodes.push(hint);
  }
  children(searchHeading, searchTitle);
  const form = v.el('form', 'form', undefined, 'search-form');
  const input = v.get('input', () => {
    const node = el('input'); node.type = 'search'; node.enterKeyHint = 'search'; node.required = true;
    node.maxLength = 200; node.id = 'catalogue-search'; node.setAttribute('aria-label', 'Search catalogue');
    node.oninput = () => {
      searchText = node.value;
      catalogue.cancel();
      if (catalogueBusy || loadingReleases) { resetCatalogueTask(); render(); }
    };
    return node;
  });
  prop(input, 'placeholder', 'Search for an artist'); prop(input, 'value', searchText); prop(input, 'disabled', !connected);
  const submit = v.get('submit', () => { const node = el('button'); node.id = 'catalogue-search-submit'; node.type = 'submit'; return node; }); text(submit, searching ? 'Searching…' : 'Search'); prop(submit, 'disabled', !realtime || !view.connected || !connected);
  // Cancel pending work too, so a late response cannot refill the cleared list.
  const clear = v.get('clear', () => {
    const node = el('button', '×', 'search-clear'); node.type = 'button'; node.setAttribute('aria-label', 'Clear search');
    node.onclick = () => {
      resetBrowse(); render();
      window.scrollTo({ top: 0, behavior: 'instant' }); browseHistory?.remember();
      input.focus({ preventScroll: true });
    }; return node;
  });
  // Phones draw one pill like the page's "Search for an artist" field: the magnifier, the input and × inside
  // it. The keyboard's Search key submits; the Search button stays for screen readers but out of sight.
  const icon = v.get('search-icon', () => searchIcon());
  children(form, icon, input, clear, submit);
  // Phones: the field and Done stay at the top of search, with a notice only for saves needing attention.
  // Desktop lays these wrappers out as if absent (display:contents) and hides Done and the toast.
  const done = v.get('sheet-done', () => { const node = el('button', 'Done', 'search-sheet-done'); node.type = 'button'; node.onclick = () => closeSearch(); return node; });
  const sheetTop = v.el('sheet-top', 'div', undefined, 'search-sheet-top'); children(sheetTop, form, done);
  const sheetBar = v.el('sheet-bar', 'div', undefined, 'search-sheet-bar'); children(sheetBar, sheetTop, music.toast);
  form.onsubmit = event => {
    event.preventDefault(); if (submit.disabled) return;
    const query = input.value.trim();
    if (!query) { catalogueError = 'Enter an artist to search.'; catalogueRetry = undefined; render(); return; }
    // Phone sheet: lower the keyboard so the results get the screen. A new search from the top level
    // replaces it in history; one started inside an artist or album is a step Back can return from.
    const replace = searchOpen && !chosenArtist;
    if (searchOpen && document.activeElement instanceof HTMLElement) document.activeElement.blur();
    browseHistory?.remember();
    restoreBrowse(undefined, searchText); searching = true;
    void runCatalogue(async () => {
      const response = await catalogue.searchArtists(query);
      if (!response) return;
      artists = response.artists ?? []; artistNotices = response.notices ?? []; searchDone = true; return true;
    }, replace);
  }; searchNodes.push(sheetBar);
  const found = v.get('found', () => { const node = el('section', undefined, 'catalogue-results'); node.setAttribute('aria-label', 'Music results'); return node; });
  attr(found, 'aria-busy', String(catalogueBusy));
  const foundNodes: Node[] = [];
  // One level at a time: matching artists, then the chosen artist's albums, then the chosen album's tracks.
  const level = chosenAlbum ? 'track' : chosenArtist ? 'album' : 'artist';
  const { items: category, label: releaseLabel } = releases[releaseIndex]!;
  const albums = level === 'album' ? currentReleases(category) : category;
  const releaseHeading = releases.length > 1 ? 'Releases' : releaseLabel;
  const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
  const resultSummary = level === 'album' && releaseHeading !== 'Albums' ? counted(albums.length, 'release')
    : counted(level === 'artist' ? artists.length : level === 'album' ? albums.length : results.length, level);
  const notices = level === 'artist' ? artistNotices : level === 'album' ? albumNotices : trackNotices;
  const announcement = searching ? 'Searching…' : catalogueBusy ? 'Loading music…' : searchDone
    ? `${resultSummary} found.${partialTracks ? ` ${trackNotices.join(' ')}` : ''}` : '';
  if (searchAnnouncement.textContent !== announcement) searchAnnouncement.textContent = announcement;
  if (catalogueError) {
    const notice = v.el('error', 'div', undefined, 'list-notice'); const message = v.el('error-text', 'p', catalogueError); attr(message, 'role', 'alert');
    const retry = v.get('retry', () => { const node = el('button', 'Try again', 'secondary'); node.type = 'button'; node.id = 'catalogue-retry'; return node; });
    prop(retry, 'disabled', !realtime || !view.connected);
    // runCatalogue clears the retry slot before executing; capture the current request.
    const retryAction = catalogueRetry; const retryReplace = catalogueRetryReplace;
    retry.onclick = () => { if (retryAction) void runCatalogue(retryAction, retryReplace); };
    children(notice, message, Boolean(catalogueRetry) && retry); foundNodes.push(notice);
  }
  if (!searchDone && !searching && !catalogueError && connected) foundNodes.push(v.el('instructions', 'p', 'Search for an artist, then choose an album and a song.', 'muted small'));
  if (searching || catalogueBusy) { const status = v.el('status', 'p', searching ? 'Searching…' : 'Loading music…', 'muted'); attr(status, 'role', 'status'); foundNodes.push(status); }
  if (!catalogueBusy && !partialTracks) for (const [index, notice] of notices.entries()) foundNodes.push(v.el(`notice-${index}`, 'p', notice, 'muted small'));
  if (chosenArtist) {
    const crumbs = v.el('crumbs', 'div', undefined, 'browse-crumbs');
    const back = v.get('back', () => {
      const node = el('button', '', 'secondary browse-back'); node.type = 'button';
      node.onclick = () => { catalogue.cancel(); browseHistory?.back(); };
      return node;
    }); text(back, chosenAlbum ? '← Albums' : '← Artists'); prop(back, 'disabled', !realtime || !view.connected); prop(back, 'id', chosenAlbum ? 'browse-albums' : 'browse-artists');
    attr(back, 'aria-label', chosenAlbum ? 'Back to albums' : 'Back to artists');
    // Phones (music-collection.css): a chevron, the cover, then the title over "Artist · Year" (or "Albums"),
    // in place of the one-line heading desktop keeps.
    const art = v.get(chosenAlbum ? 'browse-album-art' : 'browse-artist-art', () => chosenAlbum
      ? new ArtworkView('Album artwork', 'result-artwork browse-heading-art') : new ArtworkView('Artist image', 'result-artwork artist-portrait browse-heading-art'));
    const heading = v.el('browse-heading', 'div', undefined, 'browse-heading');
    children(heading, art.update(chosenAlbum ? chosenAlbum.artwork : chosenArtist.artwork),
      v.el('browse-heading-title', 'h3', chosenAlbum ? chosenAlbum.name : chosenArtist.name),
      v.el('browse-heading-sub', 'p', chosenAlbum ? [chosenArtist.name, chosenAlbum.year].filter(Boolean).join(' · ') : releaseHeading, 'muted'));
    children(crumbs, back, v.el('browse-title', 'h3', chosenAlbum ? `${chosenArtist.name} · ${chosenAlbum.name}` : `${chosenArtist.name} — ${releaseHeading}`), heading,
      chosenAlbum && !catalogueBusy && results.length > 0 ? music.albumButton(chosenAlbum, results, realtime && view.connected && !partialTracks) : undefined);
    foundNodes.push(crumbs);
    if (level === 'album' && !catalogueBusy && releases.length > 1) {
      const filter = v.el('release-filter', 'select', undefined, 'release-filter');
      attr(filter, 'aria-label', 'Release type');
      children(filter, ...releases.map(({ label, items }, index) => {
        const option = v.el(`release-${index}`, 'option', `${label} (${items.length}${releaseActions.nextReleases ? ' loaded' : ''})`);
        option.value = String(index); return option;
      }));
      prop(filter, 'selectedIndex', releaseIndex);
      filter.onchange = () => {
        releaseIndex = filter.selectedIndex; visibleRows = batchSize;
        render(); browseHistory?.remember();
      };
      foundNodes.push(filter);
    }
    if (level === 'album' && !catalogueBusy && (category.length > 1 || releaseQuery || releaseSort !== 'newest')) {
      const tools = v.el('release-tools', 'div', undefined, 'release-tools');
      const query = v.el('release-query', 'input'); query.type = 'search'; query.id = 'release-query'; query.maxLength = 100;
      query.placeholder = 'Filter loaded releases'; attr(query, 'aria-label', query.placeholder); prop(query, 'value', releaseQuery);
      query.oninput = () => { releaseQuery = query.value; visibleRows = batchSize; render(); browseHistory?.remember(); };
      const sort = v.el('release-sort', 'select'); attr(sort, 'aria-label', 'Sort loaded releases');
      children(sort, ...(['newest', 'oldest', 'title'] as const).map((key, index) => {
        const option = v.el(`order-${key}`, 'option', ['Newest first', 'Oldest first', 'Title A–Z'][index]);
        option.value = key; return option;
      }));
      prop(sort, 'value', releaseSort);
      sort.onchange = () => { releaseSort = sort.value as ReleaseSort; visibleRows = batchSize; render(); browseHistory?.remember(); };
      children(tools, query, sort); foundNodes.push(tools);
    }
  }
  const rowIds = new Set<string>(); const occurrences = new Map<string, number>();
  const row = (kind: 'artist' | 'album' | 'track', item: CatalogueArtist | CatalogueAlbum | CatalogueTrack, position?: number) => {
    // Repeated references remain separate presentation rows; the opaque playback/browse
    // reference is never rewritten to manufacture a unique source identity.
    const rowId = 'previewId' in item ? item.previewId ?? item.id : item.id;
    const identity = `${kind}:${rowId}`; const occurrence = occurrences.get(identity) ?? 0; occurrences.set(identity, occurrence + 1);
    const key = JSON.stringify([kind, rowId, occurrence]); rowIds.add(key);
    let renderer = catalogueRows.get(key); if (!renderer) { renderer = new CatalogueRow(); catalogueRows.set(key, renderer); }
    return renderer.update(kind, item, { music, online: realtime && view!.connected, position,
      canPlay: Boolean(view!.myTurn), playbackAvailable: Boolean(view!.catalogue?.playbackAvailable), starting: player.starting,
      play: track => { error = ''; playTrack(track); },
      prepare: selected => {
        if (!('checkAvailability' in selected && selected.checkAvailability)) catalogue.prepare(kind === 'artist' ? 'albums' : 'tracks', selected.id);
      }, unprepare: () => catalogue.unprepare(),
      browse: selected => {
        // Loading removes the current rows and can clamp scrollY to zero.
        // Capture the position while the selected artist or album is still visible.
        browseHistory?.remember();
        void runCatalogue(async showPreview => {
          const response = await catalogue.browse(kind === 'artist' ? 'albums' : 'tracks', selected.id, page => {
            chosenAlbum = selected as CatalogueAlbum; results = page.tracks!;
            partialTracks = true; trackNotices = ['Checking other music services…']; showPreview();
          });
          if (!response) return;
          partialTracks = false;
          if (kind === 'artist') {
            chosenArtist = selected; chosenAlbum = undefined; acceptReleases(response); results = [];
          }
          else { chosenAlbum = selected as CatalogueAlbum; results = response.tracks ?? []; trackNotices = response.notices ?? []; }
          return true;
        });
      },
    });
  };
  const shown = catalogueBusy ? [] : level === 'artist' ? artists : level === 'album' ? albums : results;
  // An album's songs come in album order, so their place in the list is their track number.
  const rows = (start: number, end: number) => shown.slice(start, end).map((item, index) =>
    row(level, item, level === 'track' ? start + index + 1 : undefined));
  foundNodes.push(...rows(0, visibleRows));
  if (visibleRows < shown.length) {
    // Append only the new rows. The full list stays available for counts and Add album.
    const more = v.el('more-results', 'button', `Show more ${level}s`, 'secondary');
    more.type = 'button'; foundNodes.push(more);
    const append = () => {
      if (!more.isConnected || more.onclick !== append) return;
      const start = visibleRows;
      visibleRows = Math.min(shown.length, start + batchSize);
      const batch = rows(start, visibleRows);
      more.before(...batch);
      if (document.activeElement === more) (batch[0]?.querySelector('button') ?? batch[0])?.focus();
      if (visibleRows === shown.length) { stopBatches(); more.remove(); }
    };
    more.onclick = append;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) append();
    }, { rootMargin: '0px 0px 600px' });
    observer.observe(more);
    releaseBatch = () => { observer.disconnect(); more.onclick = null; };
  }
  if (searchDone && !catalogueBusy && !shown.length) foundNodes.push(v.el('empty-browse', 'p', level === 'artist' ? 'No artists found. Try another search.'
    : level === 'album' ? releaseQuery ? 'No loaded releases match this filter.' : 'No albums returned for this artist.' : 'No tracks returned for this album.', 'muted'));
  if (level === 'album' && !catalogueBusy) {
    for (const [kind, value, label] of [
      ['more-releases', releaseActions.nextReleases, 'Load older releases'],
      ['discography', releaseActions.discography, 'Explore MusicBrainz discography'],
    ] as const) {
      if (!value) continue;
      const button = v.el(kind, 'button', label, 'secondary release-more'); button.type = 'button';
      prop(button, 'disabled', loadingReleases || !realtime || !view.connected);
      button.onclick = () => void extendReleases(kind, value);
      foundNodes.push(button);
    }
    if (releaseMessage) {
      const status = v.el('release-status', 'p', releaseMessage, 'muted small');
      attr(status, 'role', 'status'); foundNodes.push(status);
    }
  }
  // Removing a temporary notice above the list would move Play and Add under a finger.
  if (partialTracks && !catalogueBusy) foundNodes.push(v.el('partial-album', 'p', trackNotices.join(' '), 'muted small'));
  for (const id of catalogueRows.keys()) if (!rowIds.has(id)) catalogueRows.delete(id);
  children(found, ...foundNodes);
  // The open phone sheet shows its instructions before the first search.
  children(search, ...searchNodes, search.querySelector('.music-upload'), Boolean(searchDone || catalogueBusy || catalogueError || searchOpen) && found);
  const musicPanel = music.render(search, renderPlayback(view));
  children(main, hero, view.user?.pinRequired && enrollmentPanel(), musicPanel);
  return main;
}
function replaceConfirmed() {
  return !view?.ownPlayback || view.ownPlayback.status === 'stopped' || confirm('Replace the current song? Playing this song will stop the current one.');
}
function playTrack(track: CatalogueTrack, prepared?: { entryId: string; revision: number }, confirmReplace = true) {
  if (confirmReplace && !replaceConfirmed()) return;
  player.play(track, prepared);
}
async function loadUsers() {
  if (loadingUsers || signal.aborted) return;
  closeUserDirectory ??= watchUserDirectory(false, signal, directory => {
    userDirectorySequence++;
    userDirectory = directory;
    if (selectedUser && !directory.users.some(user => user.id === selectedUser)) { selectedUser = undefined; pinDraft = ''; }
    render();
  });
  const sequence = ++userDirectorySequence;
  loadingUsers = true;
  try {
    const directory = await api<UserDirectory>('/api/participant/identity');
    if (sequence !== userDirectorySequence || signal.aborted) return;
    userDirectory = directory;
    if (selectedUser && !userDirectory.users.some(user => user.id === selectedUser)) {
      selectedUser = undefined; pinDraft = ''; registrationOperation = operationId();
    }
    if (!selectedUser && userDirectory.current) selectedUser = userDirectory.current.id;
  } catch (cause) { if (!signal.aborted) joinError = cause instanceof Error ? cause.message : 'Could not load users.'; }
  finally { loadingUsers = false; if (!signal.aborted) render(); }
}
function enrollmentPanel() {
  const v = participantNodes;
  const card = v.get('pin-enrollment', () => panel('pin-enrollment'));
  const title = v.el('pin-title', 'h2', 'Choose your 4-digit PIN');
  const hint = v.el('pin-hint', 'p', 'Use it to continue as yourself on another device. Your existing music stays with you.', 'muted');
  const field = pinInput(v, 'first-user-pin', '4-digit PIN'); prop(field.input, 'disabled', busy);
  const save = v.el('pin-save', 'button', 'Save PIN'); prop(save, 'type', 'submit'); prop(save, 'disabled', busy);
  const form = v.el('pin-form', 'form', undefined, 'form-stack'); children(form, field.group, save);
  form.onsubmit = event => { event.preventDefault(); if (!form.reportValidity()) return; const pin = field.input.value; void run(async () => {
    await api('/api/participant/preparations/pin', { pin }); field.input.value = ''; accept(await api<View>('/api/participant/state')); await loadUsers();
  }); };
  children(card, title, hint, form); return card;
}
function joinForm() {
  return joinPanel({ nickname: nicknameDraft, pin: pinDraft, directory: userDirectory, selected: selectedUser, busy, disabled: !navigator.onLine, error: joinError,
    notice: participantAccess.removed ? 'You’re no longer in the listening order. Join again when you’re ready. Your saved music is kept.' : undefined,
    changed: value => { nicknameDraft = value; joinError = ''; }, pinChanged: value => { pinDraft = value; joinError = ''; },
    retry: () => { void loadUsers(); },
    select: id => {
      pinDraft = ''; joinError = ''; registrationOperation = operationId(); selectedUser = id;
      if (!id) void run(async () => { await api('/api/participant/logout', {}); await loadUsers(); });
      else render();
    },
    submit: nickname => { void run(async () => {
      joinError = '';
      try {
        const remembered = selectedUser && selectedUser === userDirectory?.current?.id;
        if (remembered && userDirectory?.current?.pinRequired) await api('/api/participant/preparations/pin', { pin: pinDraft });
        const next = await api<View>('/api/participant/preparations/join', remembered ? {} : selectedUser ? { userId: selectedUser, pin: pinDraft }
          : { nickname, pin: pinDraft, operation: registrationOperation });
        pinDraft = ''; registrationOperation = operationId();
        if (page === 'join') navigate(appPath('/participant'), true); else participantAccess.enter(next);
      } catch (cause) {
        joinError = cause instanceof Error ? cause.message : 'Could not join the room. Try again.';
        // Someone may have just taken this name on another device: list them, so the form can offer them.
        if (!selectedUser) void loadUsers();
      }
    }); },
  }, entryNodes.get('join-form', () => new ViewNodes()));
}

function participantEntry() {
  const v = entryNodes;
  const main = v.get('main', () => pageFrame('compact', page === 'join' ? 'room-join-page' : 'participant-entry'));
  const layout = v.el('layout', 'div', undefined, 'entry-layout stack');
  const state = participantAccess.state;
  let content: HTMLElement;
  if (state === 'unjoined') content = joinForm();
  else {
    const status = v.get('status', () => panel('entry-status'));
    const title = v.el('title', 'h1', state === 'checking' ? 'Checking your place in the room…' : state === 'offline' ? 'You’re offline.' : 'Can’t reach the room.');
    const message = v.el('message', 'p', state === 'checking' ? 'Your saved music is kept separately.' : state === 'offline' ? 'Reconnect to check your place or join the room.' : participantAccess.message, 'muted');
    attr(message, 'role', state === 'error' ? 'alert' : 'status');
    const retry = v.el('retry', 'button', 'Retry', 'secondary'); prop(retry, 'type', 'button'); prop(retry, 'id', 'retry-room'); prop(retry, 'disabled', !navigator.onLine);
    retry.onclick = () => { void participantAccess.check(); };
    children(status, title, message, state !== 'checking' && retry); content = status;
  }
  // The room's logo welcomes guests above the form; CSS hides its place while there is none.
  children(layout, v.get('logo', () => roomLogoMark('join-logo')), content); children(main, layout); return main;
}
function render() {
  if (signal.aborted) return;
  stopBatches();
  updateHeader();
  if (page === 'settings') return;
  if (page === 'display') { renderDisplay(); return; }
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const selection = focused instanceof HTMLInputElement && ['text', 'search', 'password'].includes(focused.type) ? [focused.selectionStart, focused.selectionEnd] as const : null;
  const scrollRegions = [...root.querySelectorAll<HTMLElement>('[data-scroll-key]')].map(node => [node.dataset.scrollKey, node, node.scrollTop] as const);
  const scrollY = window.scrollY;
  const playerCard = page === 'participant' ? root.querySelector<HTMLElement>('#participant-player') : null;
  const playerBefore = playerCard?.getBoundingClientRect();
  const content: Node[] = [];
  if (error) { const message = pageNodes.get('error', () => notice('', 'error')); text(message, error); content.push(message); }
  if (view && !realtime) content.push(pageNodes.get('connection', () => notice(roomMessages.connectionLost, 'connection')));
  else if (view?.playbackIssue) {
    const message = pageNodes.get('recovery', () => notice('', 'warning'));
    const reason = pageNodes.el('playback-reason', 'span', view.playbackProblem?.message ?? view.playbackIssue);
    const action = page === 'host' && view.playbackProblem?.recoveryRequired
      ? pageNodes.get('playback-recovery-action', () => link('Speaker settings', '/host/settings#playback', 'inline-link')) : null;
    attr(message, 'data-playback-problem', view.playbackProblem?.code);
    children(message, reason, action && pageNodes.get('playback-reason-space', () => document.createTextNode(' ')), action);
    content.push(message);
  } else if (view && !view.connected) content.push(pageNodes.get('unavailable', () => notice(roomMessages.unavailable, 'error')));
  if (page === 'host') content.push(host());
  else if (page === 'join' && !view) content.push(participantEntry());
  else if (page === 'participant' || page === 'join') content.push(participant());
  else {
    const main = pageFrame('compact', 'home-page');
    const actions = el('div', undefined, 'actions'); actions.append(link('Join room', '/join', 'button'), link('Your music', '/participant'), link('Room display', '/display'), link('Host desk', '/host'));
    main.append(el('h1', productName, 'heading-brand'), el('p', productTagline, 'muted'),
      el('p', 'Join from your phone, build a private playlist, and take turns playing through Music Assistant. Reveal track details on the shared display when you’re ready.', 'muted'),
      actions); content.push(main);
  }
  children(pageContent, ...content);
  // Regions are reused nodes that keep their own scroll position. Only a replaced one needs it restored:
  // reading or setting scrollTop right after the update above would force a layout of the whole page.
  for (const [key, node, top] of scrollRegions) {
    if (node.isConnected) continue;
    const region = [...root.querySelectorAll<HTMLElement>('[data-scroll-key]')].find(candidate => candidate.dataset.scrollKey === key);
    if (region && top) region.scrollTop = top;
  }
  const replacement = focused?.id ? document.getElementById(focused.id)
    : focused?.dataset.focusKey ? [...root.querySelectorAll<HTMLElement>('[data-focus-key]')].find(node => node.dataset.focusKey === focused.dataset.focusKey) : null;
  if (replacement instanceof HTMLElement && replacement !== document.activeElement) {
    restoringFocus = true;
    replacement.focus({ preventScroll: true });
    if (selection && replacement instanceof HTMLInputElement) replacement.setSelectionRange(selection[0], selection[1]);
    restoringFocus = false;
  }
  if (window.scrollY !== scrollY) window.scrollTo({ top: scrollY, behavior: 'instant' });
  // Your turn starting or ending resizes the player; keep the content below it still when it is out of view.
  // A player hidden behind the phone search sheet has no height to keep.
  if (playerCard?.isConnected && playerBefore && playerBefore.height > 0 && playerBefore.bottom <= 0) {
    const shift = playerCard.getBoundingClientRect().bottom - playerBefore.bottom;
    if (Math.abs(shift) >= 1) window.scrollBy({ top: shift, behavior: 'instant' });
  }
  updateTurnBar();
}
async function init() {
  render();
  if (page === 'settings') {
    if (!settingsMounted) {
      settingsMounted = true;
      try { const { mountSettings } = await import('./settings'); await mountSettings(pageContent, signal); }
      catch { settingsMounted = false; pageContent.replaceChildren(el('p', 'Settings could not be loaded. Check the connection and reload.', 'error')); }
    }
    return;
  }
  if (page === 'home') return;
  if (page === 'display') {
    history.replaceState(null, '', appPath('/display'));
    // The authorized stream supplies the initial snapshot and retries transient failures.
    subscribe('display');
  } else if (page === 'host') {
    subscribe('host');
    // The host desk links to Settings; fetch that code in the background so it opens at once.
    whenIdle(() => { void import('./settings').catch(() => {}); });
  } else {
    if (page === 'join') history.replaceState(null, '', appPath('/join'));
    // Wait for membership, but let room controls connect while a slow private list loads.
    // The shared connection refreshes when the list's authorization becomes ready.
    releaseEvents(); releaseEvents = participantEvents.hold();
    void library.start();
    void loadUsers();
    try { await participantAccess.check(); } finally { releaseEvents(); }
  }
}
// CSS decides QR placement; the listening order measures its own available space.
if (page === 'display') observeDisplayLayout(() => { updateHeader(); renderDisplay(); }, signal);
void init();
window.addEventListener('pagehide', () => { clearTimeout(reconnectTimer); realtime = false; player.cancel(); catalogue.cancel(); stopBatches(); stream?.close(); stream = undefined; listeningOrder.stop(); library.stop(); music.stopUploads(); }, { signal });
window.addEventListener('pageshow', event => { if (event.persisted) void init(); }, { signal });
window.addEventListener('offline', () => {
  clearTimeout(reconnectTimer);
  listeningOrder.stop(); listeningOrder.update(view, false);
  if (page === 'settings' || page === 'home') return;
  realtime = false; player.cancel(); catalogue.cancel(); stream?.close(); stream = undefined; render();
  if (page === 'participant' || page === 'join') participantAccess.offline();
  library.stop();
  music.stopUploads();
}, { signal });
window.addEventListener('online', () => {
  updateHeader();
  if (page === 'participant' && accessEnded) void library.start();
  if (page !== 'settings' && page !== 'home' && !accessEnded) void init();
}, { signal });
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !navigator.onLine || !['participant', 'host', 'display'].includes(page)) return;
  if (page === 'participant') { void participantAccess.check(); void library.start(); }
  else {
    if (!stream) subscribe(page as 'host' | 'display');
    void api<View>(`/api/${page}/state`).then(accept).catch(() => { realtime = false; render(); });
  }
}, { signal });
return () => {
  lifecycle.abort();
  clearTimeout(reconnectTimer);
  listeningOrder.setDisplayInvitation();
  realtime = false; player.cancel(); catalogue.cancel(); resetCatalogueTask();
  stream?.close(); stream = undefined; library.stop(); music.stopUploads(); releaseEvents();
  playback?.clear(); publicRoom?.destroy(); browseHistory?.destroy(); turnBar?.destroy();
  turnAnnouncement.remove(); searchAnnouncement.remove(); delete document.body.dataset.musicSearch;
  root.replaceChildren();
};
}
