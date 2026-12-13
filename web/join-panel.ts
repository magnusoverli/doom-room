import { panel as createPanel, fieldControl } from './ui-components';
import { ViewNodes, children, attr, prop, text } from './view-nodes';
import type { UserDirectory } from '../src/model';
import { sameDisplayName } from '../src/display-name';
import { avatar, updateAvatar } from './visuals';
import { pinInput } from './user-pin';

/** Shared by /join and the unjoined participant entry screen; never submits on mount. */
export function joinPanel(options: { nickname: string; pin: string; directory?: UserDirectory; selected?: string;
  busy: boolean; disabled: boolean; notice?: string; error?: string; changed(value: string): void; pinChanged(value: string): void;
  select(id?: string): void; submit(nickname: string): void; retry(): void }, v = new ViewNodes()) {
  const panel = v.get('panel', () => createPanel('join-panel'));
  const title = v.el('title', 'h1', 'Join room'); prop(title, 'id', 'join-room-title'); attr(panel, 'aria-labelledby', title.id);
  // Alphabetical, so a returning guest finds their name quickly.
  const users = [...options.directory?.users ?? []].sort((a, b) => a.nickname.localeCompare(b.nickname, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id));
  const selected = users.find(user => user.id === options.selected);
  const remembered = selected && selected.id === options.directory?.current?.id;
  // The hint matches the form below it: a new name, or the PIN of the chosen user.
  const hint = selected ? (remembered ? 'This browser remembers you.' : selected.pinRequired ? '' : 'Enter your PIN to continue.')
    : users.length ? 'Enter a display name to join, or choose your name below if you’ve joined before.' : 'Enter a display name and choose a PIN to join.';
  const content: Node[] = [title];
  if (hint) content.push(v.el('hint', 'p', hint, 'muted'));
  if (options.notice) { const notice = v.el('notice', 'p', options.notice, 'muted join-notice'); attr(notice, 'role', 'status'); content.push(notice); }
  // Most people scanning the room code are new, so the name form comes first and
  // everyone who has joined before is listed underneath it.
  const picker = v.el('picker', 'div', undefined, 'user-picker'); attr(picker, 'aria-label', 'Existing users');
  children(picker, ...users.map(user => {
    const button = v.el(`user-${user.id}`, 'button', undefined, 'secondary user-choice'); prop(button, 'type', 'button');
    prop(button, 'disabled', options.busy); attr(button, 'aria-pressed', String(user.id === selected?.id));
    const picture = v.get(`avatar-${user.id}`, () => avatar(user)); updateAvatar(picture, user);
    children(button, picture, v.el(`name-${user.id}`, 'span', user.nickname));
    button.onclick = () => {
      options.select(user.id);
      // Continue where the PIN goes (or straight to Join for a remembered browser).
      requestAnimationFrame(() => (document.getElementById('join-pin') ?? document.getElementById('join-room-submit'))?.focus());
    };
    return button;
  }));
  const existing = v.el('existing', 'section', undefined, 'join-existing'); attr(existing, 'aria-labelledby', 'join-existing-title');
  const existingTitle = v.el('existing-title', 'h2', selected ? 'Not you? Choose your name' : 'Already joined? Choose your name'); prop(existingTitle, 'id', 'join-existing-title');
  children(existing, existingTitle, picker);
  const other = v.el('new-user', 'button', 'New here? Create a user', 'secondary link-button'); prop(other, 'type', 'button');
  other.onclick = () => options.select(undefined); prop(other, 'disabled', options.busy);
  content.push(selected ? v.el('selected-name', 'h2', `Continue as ${selected.nickname}`) : v.el('new-heading', 'h2', 'New here?'));
  const form = v.el('form', 'form', undefined, 'form-stack');
  const { group: field, input } = v.get('field', () => { const field = fieldControl('Display name', 'nickname'); field.input.name = 'nickname'; field.input.required = true; field.input.maxLength = 40; field.input.setAttribute('autocomplete', 'nickname'); return field; });
  const error = v.el('error', 'p', options.error ?? '', 'field-error'); prop(error, 'id', 'nickname-error'); attr(error, 'role', 'alert');
  // A name that is already taken: offer that user instead of a second user with the same name.
  const taken = v.el('taken', 'div', undefined, 'join-name-taken'); prop(taken, 'id', 'nickname-taken'); attr(taken, 'role', 'status');
  const takenText = v.el('taken-text', 'p', ''); const takenHint = v.el('taken-hint', 'p', '', 'muted small');
  const claim = v.el('taken-claim', 'button', '', 'secondary'); prop(claim, 'type', 'button'); prop(claim, 'disabled', options.busy);
  children(taken, takenText, claim, takenHint);
  const showTaken = (name: string) => {
    const match = selected ? undefined : users.find(user => sameDisplayName(user.nickname, name));
    prop(taken, 'hidden', !match); attr(input, 'aria-describedby', match ? `${error.id} ${taken.id}` : error.id);
    if (match) {
      text(takenText, `${match.nickname} has already joined. Is that you?`); text(claim, `Yes, continue as ${match.nickname}`);
      text(takenHint, `If not, add something to tell you apart, like “${name.trim()} B”.`);
      claim.onclick = () => { options.select(match.id); requestAnimationFrame(() => document.getElementById('join-pin')?.focus()); };
    }
    return match;
  };
  const match = showTaken(options.nickname);
  // The offer replaces the server's own refusal of a taken name.
  prop(error, 'hidden', !options.error || Boolean(match));
  attr(input, 'aria-invalid', String(Boolean(options.error || match)));
  prop(input, 'value', options.nickname); prop(input, 'disabled', options.busy); input.oninput = () => {
    options.changed(input.value); error.hidden = true; error.textContent = '';
    input.setAttribute('aria-invalid', String(Boolean(showTaken(input.value))));
  };
  if (error.parentElement !== field) field.append(error);
  const needsPin = !remembered || selected?.pinRequired;
  const pinField = pinInput(v, 'join-pin', '4-digit PIN');
  const pin = pinField.input; pin.name = 'pin';
  pin.autocomplete = !selected || selected.pinRequired ? 'new-password' : 'current-password';
  attr(pin, 'aria-describedby', error.id); attr(pin, 'aria-invalid', String(Boolean(options.error)));
  prop(pin, 'value', options.pin); prop(pin, 'disabled', options.busy); pin.oninput = () => options.pinChanged(pin.value);
  prop(pinField.toggle, 'disabled', options.busy);
  const pinHint = v.el('pin-hint', 'p', !selected || selected.pinRequired ? 'Choose four digits to recognize you on another device. This browser will remember you.' : 'Forgot your PIN? Ask the host to reset it.', 'muted small');
  const submit = v.el('submit', 'button', options.busy ? 'Joining…' : 'Join room'); prop(submit, 'id', 'join-room-submit'); prop(submit, 'type', 'submit'); prop(submit, 'disabled', options.busy || options.disabled || Boolean(selected?.pinRequired && !remembered));
  if (selected?.pinRequired && !remembered) content.push(v.el('unset-pin', 'p', 'Choose your first PIN on your remembered device, or ask the host to set it.', 'muted'));
  attr(form, 'aria-busy', String(options.busy)); children(form, !selected && field, !selected && taken, needsPin && pinField.group, needsPin && pinHint, selected && error, submit);
  form.onsubmit = event => {
    event.preventDefault(); if (submit.disabled) return;
    if (!selected && !input.value.trim()) {
      error.textContent = 'Enter a name to join the room.'; error.hidden = false; input.setAttribute('aria-invalid', 'true'); input.focus(); return;
    }
    if (showTaken(input.value)) { claim.focus(); return; }
    options.submit(input.value.trim());
  };
  const retry = v.el('reload-users', 'button', 'Refresh users', 'secondary'); prop(retry, 'type', 'button');
  retry.onclick = options.retry; prop(retry, 'disabled', options.busy || options.disabled);
  children(panel, ...content, form, selected && other, users.length > 0 && existing, !options.directory && retry); return panel;
}
