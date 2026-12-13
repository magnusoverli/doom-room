import { el } from './dom';
import { attr, prop, text } from './view-nodes';
import { buttonIcon, updateButtonIcon } from './button-icon';

export type TurnBarState = {
  /** Your turn, with no song of yours started yet. */
  active: boolean;
  /** The first song in your playlist, if any. */
  next?: string;
  /** The next pick can be played now. */
  ready: boolean;
  starting: boolean;
  /** Search covers the page: its songs have their own Play buttons. */
  searching: boolean;
};

/** Phones: while it is your turn and the player is out of sight (search covers it, or the page has scrolled past it),
 * a bar at the bottom of the screen says so and offers the next step: play the next pick, or find a song. */
export class TurnBar {
  readonly element = el('aside', undefined, 'turn-bar');
  private detail = el('span', undefined, 'turn-bar-detail');
  private action = el('button', undefined, 'turn-bar-action');
  private icon = buttonIcon('play', 'turn-bar-icon');
  private caption = el('span');
  private target?: Element;
  /** Until the observer has measured the player, assume it is in view. */
  private playerVisible = true;
  private state: TurnBarState = { active: false, ready: false, starting: false, searching: false };
  private pulseTimer: ReturnType<typeof setTimeout> | undefined;
  // Half the player in view still counts: its controls are reachable.
  private observer = new IntersectionObserver(entries => {
    for (const entry of entries) this.playerVisible = entry.isIntersecting && entry.intersectionRatio >= .5;
    this.paint();
  }, { threshold: [0, .5] });

  constructor(private actions: { play(): void; find(): void }) {
    attr(this.element, 'aria-label', 'Your turn'); this.element.hidden = true;
    const copy = el('span', undefined, 'turn-bar-copy'); copy.append(el('strong', 'Your turn'), this.detail);
    this.action.type = 'button'; this.action.append(this.icon, this.caption);
    this.action.onclick = () => { if (this.state.next) this.actions.play(); else this.actions.find(); };
    this.element.append(copy, this.action);
  }

  /** Watches the player; search hides it, which counts as out of sight. */
  observe(player: Element | null) {
    if ((player ?? undefined) === this.target) return;
    this.observer.disconnect(); this.target = player ?? undefined; this.playerVisible = true;
    if (player) this.observer.observe(player);
  }

  update(state: TurnBarState) { this.state = state; this.paint(); }

  /** The turn just arrived: a short highlight, as on the player. */
  pulse() {
    if (this.element.hidden) return;
    this.element.classList.remove('turn-arrived'); void this.element.offsetWidth; this.element.classList.add('turn-arrived');
    clearTimeout(this.pulseTimer); this.pulseTimer = setTimeout(() => this.element.classList.remove('turn-arrived'), 2600);
  }

  private paint() {
    const { active, next, ready, starting, searching } = this.state;
    prop(this.element, 'hidden', !active || this.playerVisible);
    text(this.detail, next ? `Next pick: ${next}` : searching ? 'Tap Play on a song to play it.' : 'Your playlist is empty.');
    prop(this.detail, 'title', this.detail.textContent ?? '');
    // In search, the songs' own Play buttons are the next step.
    prop(this.action, 'hidden', !next && searching);
    // The player's captions, so both name the same step alike.
    text(this.caption, next ? 'Play pick' : 'Find song'); updateButtonIcon(this.icon, next ? 'play' : 'search');
    attr(this.action, 'aria-label', next ? `Play your next pick, ${next}` : 'Find a song');
    attr(this.action, 'data-player-ready', next ? String(ready) : undefined);
    prop(this.action, 'disabled', next ? !ready || starting : false);
  }

  destroy() { this.observer.disconnect(); clearTimeout(this.pulseTimer); this.element.remove(); }
}
