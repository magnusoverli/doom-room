/** Small controlled DOM for panel tests. */
export class Element extends EventTarget {
  childNodes: Element[] = []; parent?: Element; className = ''; textContent = ''; id = ''; type = ''; value = '';
  hidden = false; disabled = false; open = false; files?: { name: string }[];
  onclick?: () => void; onchange?: () => void; onsubmit?: (event: { preventDefault(): void }) => void;
  attributes = new Map<string, string>();
  classList = { toggle() {} };
  constructor(readonly tag: string) { super(); }
  get isConnected(): boolean { return this.tag === 'body' || Boolean(this.parent?.isConnected); }
  get firstChild(): Element | null { return this.childNodes[0] ?? null; }
  get firstElementChild() { return this.firstChild; }
  get nextSibling(): Element | null { return this.parent?.childNodes[this.parent.childNodes.indexOf(this) + 1] ?? null; }
  contains(node: Element): boolean { return this === node || this.childNodes.some(child => child.contains(node)); }
  append(...children: (Element | string)[]) {
    for (const child of children) {
      const node = typeof child === 'string' ? Object.assign(new Element('text'), { textContent: child }) : child;
      node.remove(); this.childNodes.push(node); node.parent = this;
    }
  }
  insertBefore(node: Element, before: Element | null) {
    node.remove(); const index = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    this.childNodes.splice(index, 0, node); node.parent = this;
  }
  replaceWith(node: Element) { this.parent?.insertBefore(node, this); this.remove(); }
  replaceChildren(...children: Element[]) { for (const child of [...this.childNodes]) child.remove(); this.append(...children); }
  remove() { if (this.parent) this.parent.childNodes.splice(this.parent.childNodes.indexOf(this), 1); this.parent = undefined; }
  setAttribute(key: string, value: string) { this.attributes.set(key, value); }
  getAttribute(key: string) { return this.attributes.get(key) ?? null; }
  hasAttribute(key: string) { return this.attributes.has(key); }
  removeAttribute(key: string) { this.attributes.delete(key); }
  querySelector(selector: string): Element | null {
    const [head, ...rest] = selector.split(' ');
    for (const child of this.childNodes) {
      const matches = head!.startsWith('.') ? child.className.split(' ').includes(head!.slice(1)) : head!.startsWith('#') ? child.id === head!.slice(1) : child.tag === head;
      if (matches) { const found = rest.length ? child.querySelector(rest.join(' ')) : child; if (found) return found; }
      const found = child.querySelector(selector); if (found) return found;
    }
    return null;
  }
  showModal() { this.open = true; }
  close() { if (this.open) { this.open = false; queueMicrotask(() => this.dispatchEvent(new Event('close'))); } }
  click() { this.onclick?.(); }
  focus() {}
}
