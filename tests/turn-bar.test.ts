import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { TurnBar, type TurnBarState } from '../web/turn-bar.js';

// Controlled DOM and visibility, not a browser test.
class Node {
  childNodes: Node[] = []; parent?: Node; textContent = ''; className = ''; hidden = false; disabled = false; type = ''; title = '';
  onclick?: () => void;
  attributes = new Map<string, string>();
  classList = new class extends Set<string> { remove(token: string) { this.delete(token); } }();
  constructor(readonly tag: string) {}
  get firstElementChild(): Node | null { return this.childNodes[0] ?? null; }
  get offsetWidth() { return 0; }
  append(...nodes: Node[]) { for (const node of nodes) { this.childNodes.push(node); node.parent = this; } }
  remove() { if (this.parent) this.parent.childNodes.splice(this.parent.childNodes.indexOf(this), 1); this.parent = undefined; }
  setAttribute(key: string, value: string) { this.attributes.set(key, value); }
  getAttribute(key: string) { return this.attributes.get(key) ?? null; }
  hasAttribute(key: string) { return this.attributes.has(key); }
  removeAttribute(key: string) { this.attributes.delete(key); }
  get text(): string { return this.textContent || this.childNodes.map(node => node.text).filter(Boolean).join(' '); }
}
type Sight = (entries: { isIntersecting: boolean; intersectionRatio: number }[]) => void;

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let sight: Sight = () => {}; const watched: unknown[] = [];
  const globals = {
    document: { createElement: (tag: string) => new Node(tag), createElementNS: (_space: string, tag: string) => new Node(tag) },
    IntersectionObserver: class { constructor(callback: Sight) { sight = callback; } observe(target: unknown) { watched.push(target); } disconnect() { watched.length = 0; } },
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (original) Object.defineProperty(globalThis, key, original); else delete (globalThis as Record<string, unknown>)[key]; });
  }
  const calls: string[] = [];
  const bar = new TurnBar({ play: () => calls.push('play'), find: () => calls.push('find') });
  const element = bar.element as unknown as Node; const action = element.childNodes[1]!;
  const see = (ratio: number) => sight([{ isIntersecting: ratio > 0, intersectionRatio: ratio }]);
  const turn = (state: Partial<TurnBarState> = {}) => bar.update({ active: true, ready: true, starting: false, searching: false, ...state });
  return { bar, element, action, calls, see, turn, watched };
}

test('the turn bar appears only on your turn while the player is out of sight, and plays your next pick', t => {
  const { bar, element, action, calls, see, turn } = fixture(t);
  bar.observe({} as Element);
  turn({ active: false }); see(0);
  assert.equal(element.hidden, true, 'not your turn');
  turn(); see(.6);
  assert.equal(element.hidden, true, 'the player is in view');
  see(.4);
  assert.equal(element.hidden, false, 'less than half the player is in view');
  turn({ next: 'Salt' });
  assert.equal(element.text, 'Your turn Next pick: Salt Play pick');
  assert.equal(action.getAttribute('aria-label'), 'Play your next pick, Salt');
  assert.equal(action.disabled, false); action.onclick!();
  turn({ next: 'Salt', starting: true });
  assert.equal(action.disabled, true, 'a start is already in progress');
  turn({ next: 'Salt', ready: false });
  assert.equal(action.disabled, true, 'the pick cannot play yet');
  assert.equal(action.getAttribute('data-player-ready'), 'false');
  bar.pulse();
  assert.equal(element.classList.has('turn-arrived'), true);
  t.mock.timers.tick(2600);
  assert.equal(element.classList.has('turn-arrived'), false);
  turn({ next: 'Salt', active: false });
  assert.equal(element.hidden, true, 'your song started');
  assert.deepEqual(calls, ['play']);
});

test('with an empty playlist the turn bar offers search, and in search leaves Play to the songs', t => {
  const { bar, element, action, calls, see, turn, watched } = fixture(t);
  const player = {} as Element; bar.observe(player); bar.observe(player);
  assert.equal(watched.length, 1, 'the same player is watched once');
  turn(); see(0);
  assert.equal(element.text, 'Your turn Your playlist is empty. Find song');
  assert.equal(action.getAttribute('aria-label'), 'Find a song');
  assert.equal(action.hasAttribute('data-player-ready'), false);
  assert.equal(action.disabled, false); action.onclick!();
  turn({ searching: true });
  assert.equal(element.hidden, false);
  assert.equal(element.childNodes[0]!.text, 'Your turn Tap Play on a song to play it.');
  assert.equal(action.hidden, true);
  turn({ searching: true, next: 'Salt' });
  assert.equal(action.hidden, false, 'a saved song can still be played from search');
  bar.observe({} as Element); turn({ searching: true, next: 'Salt' });
  assert.equal(element.hidden, true, 'a new player counts as in view until it is measured');
  see(0);
  assert.equal(element.hidden, false);
  bar.destroy();
  assert.equal(watched.length, 0);
  assert.deepEqual(calls, ['find']);
});
