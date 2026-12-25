// Cards, gate strips and sections, drawn from the board's JSON. Every element comes from `el`, so text
// from GitHub or from Claude is always shown as text.
import type { GithubAge } from '../shared/backlog-view.ts';
import { historyPath } from '../shared/history.ts';
import { NOTE_MAX } from '../shared/names.ts';
import { NEEDS_CHANGES_PLACEHOLDER, OTHER_PLACEHOLDER, type CardView } from '../shared/view.ts';
import { GATE_SHORT_NAMES, noteNeed } from '../shared/work.ts';
import { el } from './el.ts';
import { canAnswer, offersQuestions, type FormState } from './form.ts';

export interface CardHandlers {
  /** Called after the owner changes a choice or the note. */
  changed(key: string): void;
  send(key: string): void;
  /** Throws away what the owner had started and draws the card's latest state. */
  reload(key: string): void;
  /** Frees the answers a stuck session claimed, so the Mac service starts a fresh session on them. */
  startAgain(key: string): void;
  /** Asks for a Mac session to rebase a prepped PR onto its base branch. */
  rebase(key: string): void;
  /** Asks the Mac service to open a Claude session on the item in Rex. */
  openInRex(key: string): void;
}

const START_AGAIN_LABEL = 'Start again on the Mac';
const CONFIRM_START_AGAIN_LABEL = 'Yes, start again';
const REBASE_LABEL = 'Rebase on the Mac';
const REX_LABEL = 'Open in Rex';

/** "HH:MM" in the viewer's own time. */
export function clock(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** How long ago, shortly: "5 min", "3 h", "2 d". */
export function age(iso: string, now: Date): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - Date.parse(iso)) / 60000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  return `${Math.floor(hours / 24)} d`;
}

/**
 * The line under the title: when the page last refreshed, or that it couldn't; while the GitHub facts shown are old
 * and a fresh read is on its way, how old they are instead.
 */
export function statusText(failed: boolean, lastGood: Date | null, github: GithubAge | null, now: Date): string {
  const when = lastGood ? clock(lastGood) : 'never';
  if (failed) return `Couldn't refresh; last updated ${when}`;
  if (github?.refreshing) {
    const old = now.getTime() - Date.parse(github.readAt) < 60_000 ? 'less than a minute' : age(github.readAt, now);
    return `GitHub facts from ${old} ago; refreshing…`;
  }
  return `Updated ${when}`;
}

/** Makes a link, or plain text when the address isn't one the page may link to. */
export function link(doc: Document, href: string, text: string, cls?: string): HTMLElement {
  try {
    return el(doc, 'a', { href, rel: 'noreferrer', target: '_blank', ...(cls ? { class: cls } : {}) }, text);
  } catch {
    return el(doc, 'span', cls ? { class: cls } : {}, text);
  }
}

/** Whether one of the card's boxes is the gate the work is at, which then carries the card's status. */
function hasCurrentBox(c: CardView): boolean {
  return c.boxes.some((b) => b.look === 'now');
}

/** A box per gate. The one the work is at is coloured and holds the status; an approved one has a ✓. */
function strip(doc: Document, c: CardView): HTMLElement {
  return el(doc, 'div', { class: 'strip' }, ...c.boxes.map((b) => {
    const now = b.look === 'now';
    return el(doc, 'div', { class: now ? `box look-now tone-${c.tone}` : `box look-${b.look}` },
      el(doc, 'span', { class: 'gate' }, GATE_SHORT_NAMES[b.gate], b.look === 'approved' ? ' ✓' : ''),
      now ? el(doc, 'span', { class: 'state' }, c.tag) : null,
      now && b.round !== null ? el(doc, 'span', { class: 'round' }, `round ${b.round}`) : null,
    );
  }));
}

/** The title and how long the card has waited; the status too when no box carries it. */
function header(doc: Document, c: CardView, now: Date): HTMLElement {
  const wait = c.waitingSince ? age(c.waitingSince, now) : '';
  return el(doc, 'header', { class: 'card-head' },
    el(doc, 'span', { class: 'title' }, link(doc, c.url, `#${c.number} ${c.title}`), ' ', el(doc, 'span', { class: 'repo' }, c.repo),
      c.version !== null ? ' ' : null,
      c.version !== null ? el(doc, 'a', { href: historyPath(c.repo, c.number), class: 'history' }, 'History') : null),
    hasCurrentBox(c)
      ? el(doc, 'span', { class: 'age' }, wait)
      : el(doc, 'span', { class: `tag tone-${c.tone}` }, c.tag, wait ? ` · ${wait}` : ''),
  );
}

/** The button that opens a session in Rex or, while a request waits, that it is on its way. */
function rexLink(doc: Document, c: CardView, h: CardHandlers): HTMLElement | null {
  if (!c.rex) return null;
  if (c.rex.waitingSince !== null) return el(doc, 'span', { class: 'rex-waiting', title: 'The Mac service looks about once a minute' }, 'Opening on the Mac…');
  const button = el(doc, 'button', { type: 'button', class: 'linkish', 'data-role': 'open-in-rex' }, REX_LABEL);
  button.addEventListener('click', () => h.openInRex(c.key));
  return button;
}

/** Shows that the press is on its way to the board, or that it isn't any more. */
export function showOpening(node: HTMLElement, busy: boolean): void {
  const b = part(node, 'open-in-rex') as HTMLButtonElement | null;
  if (!b) return;
  b.disabled = busy;
  b.textContent = busy ? 'Sending…' : REX_LABEL;
}

function links(doc: Document, c: CardView, h: CardHandlers): HTMLElement | null {
  const items: HTMLElement[] = [];
  if (c.links.merge) items.push(link(doc, c.links.merge, 'Merge on GitHub', 'merge'));
  if (c.links.pr && c.kind !== 'pr') items.push(link(doc, c.links.pr, 'PR'));
  if (c.links.issue) items.push(link(doc, c.links.issue, 'Issue'));
  if (c.links.preview) items.push(link(doc, c.links.preview, 'Preview'));
  const rex = rexLink(doc, c, h);
  if (rex) items.push(rex);
  return items.length > 0 ? el(doc, 'span', { class: 'links' }, ...items) : null;
}

function screenshots(doc: Document, c: CardView): HTMLElement | null {
  const shots: HTMLElement[] = [];
  for (const src of c.screenshots) {
    try {
      shots.push(el(doc, 'a', { href: src, target: '_blank', rel: 'noreferrer' }, el(doc, 'img', { src, alt: 'Screenshot', loading: 'lazy' })));
    } catch {
      // An address the page may not load is left out.
    }
  }
  return shots.length > 0 ? el(doc, 'div', { class: 'shots' }, ...shots) : null;
}

/** What the owner sent for this version. */
function sent(doc: Document, c: CardView): HTMLElement | null {
  const a = c.lastAnswer;
  if (!a) return null;
  const lines: HTMLElement[] = [];
  if (a.approval !== null) lines.push(el(doc, 'li', {}, a.approval));
  for (const [n, choice] of Object.entries(a.choices)) {
    const q = c.questions.find((x) => String(x.n) === n);
    lines.push(el(doc, 'li', {}, q ? `${n}. ${q.text}: ${choice}` : `${n}. ${choice}`));
  }
  if (a.note !== '') lines.push(el(doc, 'li', {}, `Note: ${a.note}`));
  return el(doc, 'div', { class: 'sent' },
    el(doc, 'div', {}, `You answered at ${clock(new Date(a.at))}`),
    lines.length > 0 ? el(doc, 'ul', {}, ...lines) : null,
  );
}

/**
 * A choice for each option, the default in bold. A group with no legend is named for screen readers only, by
 * `unseenName`: the approval, unless a caller says otherwise.
 */
export function radioGroup(
  doc: Document,
  name: string,
  legend: string | null,
  choices: string[],
  defaultChoice: string,
  chosen: string | undefined,
  onPick: (choice: string) => void,
  unseenName = 'Approval',
): HTMLElement {
  return el(doc, 'fieldset', { class: 'question', ...(legend === null ? { 'aria-label': unseenName } : {}) },
    legend !== null ? el(doc, 'legend', {}, legend) : null,
    ...choices.map((choice) => {
      const input = el(doc, 'input', { type: 'radio', name, value: choice, ...(chosen === choice ? { checked: '' } : {}) }) as HTMLInputElement;
      input.addEventListener('change', () => {
        if (input.checked) onPick(choice);
      });
      return el(doc, 'label', { class: choice === defaultChoice ? 'choice default' : 'choice' }, input, ' ', choice);
    }),
  );
}

/**
 * What happened to a session that may be stuck, and a button to start again. The button asks first, since a fresh
 * session in the same worktree would collide with the old one if that is in fact still alive.
 */
function stuckLine(doc: Document, c: CardView, h: CardHandlers, now: Date): HTMLElement | null {
  if (!c.stuck) return null;
  const start = el(doc, 'button', { type: 'button', class: 'small', 'data-role': 'start-again' }, START_AGAIN_LABEL);
  const yes = el(doc, 'button', { type: 'button', class: 'small', 'data-role': 'start-again-yes' }, CONFIRM_START_AGAIN_LABEL);
  const no = el(doc, 'button', { type: 'button', class: 'linkish' }, 'Cancel');
  const confirm = el(doc, 'span', { class: 'confirm', 'data-role': 'start-again-confirm', hidden: '' },
    'If that session is still running, the two will work in the same worktree at once. ', yes, ' ', no);
  start.addEventListener('click', () => {
    start.hidden = true;
    confirm.hidden = false;
  });
  no.addEventListener('click', () => {
    confirm.hidden = true;
    start.hidden = false;
  });
  yes.addEventListener('click', () => h.startAgain(c.key));
  return el(doc, 'p', { class: 'stuck-line', 'data-role': 'stuck' },
    `A session picked up your answers at ${clock(new Date(c.stuck.claimedAt))} and nothing has come from it for ${age(c.stuck.quietSince, now)}. `,
    start, confirm,
  );
}

/** Shows that a start-again is on its way to the board, or that it isn't any more. */
export function showStartingAgain(node: HTMLElement, busy: boolean): void {
  const b = part(node, 'start-again-yes') as HTMLButtonElement | null;
  if (!b) return;
  b.disabled = busy;
  b.textContent = busy ? 'Starting…' : CONFIRM_START_AGAIN_LABEL;
}

/**
 * Says the base branch has moved on since prep, with a button that asks a Mac session to rebase the PR. No confirm step:
 * once prep is handed off nothing is working on the PR, so a fresh session can't collide with one.
 */
function rebaseLine(doc: Document, c: CardView, h: CardHandlers): HTMLElement | null {
  if (!c.rebase) return null;
  const button = el(doc, 'button', { type: 'button', class: 'small', 'data-role': 'rebase' }, REBASE_LABEL);
  button.addEventListener('click', () => h.rebase(c.key));
  return el(doc, 'p', { class: 'rebase-line', 'data-role': 'rebase-line' }, `${c.rebase.base} has moved on since prep. `, button);
}

/** Shows that a rebase request is on its way to the board, or that it isn't any more. */
export function showRebasing(node: HTMLElement, busy: boolean): void {
  const b = part(node, 'rebase') as HTMLButtonElement | null;
  if (!b) return;
  b.disabled = busy;
  b.textContent = busy ? 'Sending…' : REBASE_LABEL;
}

function form(doc: Document, c: CardView, s: FormState, h: CardHandlers): HTMLElement {
  const parts: HTMLElement[] = [];
  const offered = offersQuestions(c);
  const note = el(doc, 'textarea', { rows: '1', maxlength: String(NOTE_MAX), 'aria-label': 'Note', 'data-role': 'note' }) as HTMLTextAreaElement;
  note.value = s.note;
  const showRequired = () => {
    const need = offered ? noteNeed(s.approval, s.choices) : null;
    note.required = need !== null;
    note.setAttribute('placeholder', need === null ? c.noteLabel : { changes: NEEDS_CHANGES_PLACEHOLDER, other: OTHER_PLACEHOLDER }[need]);
  };
  if (offered) {
    for (const q of c.questions) {
      parts.push(radioGroup(doc, `${c.key}-q${q.n}`, `${q.n}. ${q.text}`, q.choices, q.defaultChoice, s.choices[String(q.n)], (choice) => {
        s.choices[String(q.n)] = choice;
        s.touched = true;
        showRequired();
        h.changed(c.key);
      }));
    }
  }
  if (offered && c.approval) {
    parts.push(radioGroup(doc, `${c.key}-approval`, null, c.approval.choices, c.approval.defaultChoice, s.approval ?? undefined, (choice) => {
      s.approval = choice;
      s.touched = true;
      showRequired();
      h.changed(c.key);
    }));
  }
  showRequired();
  note.addEventListener('input', () => {
    s.note = note.value;
    if (s.note !== '') s.touched = true;
    h.changed(c.key);
  });
  const button = el(doc, 'button', { type: 'button', title: 'Ctrl+Enter', 'data-role': 'send' }, 'Send');
  button.addEventListener('click', () => h.send(c.key));
  parts.push(el(doc, 'div', { class: 'note-row' }, note, button));
  return el(doc, 'div', { class: 'form' }, ...parts);
}

export function drawCard(doc: Document, c: CardView, s: FormState, h: CardHandlers, now: Date): HTMLElement {
  const changed = el(doc, 'div', { class: 'changed', 'data-role': 'changed', hidden: '' }, 'Changed since you started. ');
  const reload = el(doc, 'button', { type: 'button', class: 'linkish' }, 'Reload');
  reload.addEventListener('click', () => h.reload(c.key));
  changed.appendChild(reload);
  changed.appendChild(doc.createTextNode(' (loses what you typed)'));

  const linkLine = links(doc, c, h);
  const node = el(doc, 'article', { class: 'card', 'data-key': c.key },
    header(doc, c, now),
    changed,
    c.boxes.length > 0 ? strip(doc, c) : null,
    c.ask !== '' || linkLine ? el(doc, 'p', { class: 'ask' }, c.ask, linkLine) : null,
    c.rex?.failure ? el(doc, 'p', { class: 'rex-failed', 'data-role': 'rex-failed' }, `Couldn't open in Rex: ${c.rex.failure}`) : null,
    c.backReason ? el(doc, 'p', { class: 'reopened' }, el(doc, 'strong', {}, 'Reopened: '), c.backReason) : null,
    c.toTest ? el(doc, 'p', { class: 'to-test' }, el(doc, 'strong', {}, 'Testing: '), c.toTest) : null,
    screenshots(doc, c),
    offersQuestions(c) && c.answerState !== 'gave-up' ? null : sent(doc, c),
    c.gaveUpHint ? el(doc, 'p', { class: 'gave-up-hint', 'data-role': 'gave-up-hint' }, c.gaveUpHint) : null,
    stuckLine(doc, c, h, now),
    rebaseLine(doc, c, h),
    el(doc, 'p', { class: 'error', 'data-role': 'error', hidden: '' }),
    canAnswer(c) ? form(doc, c, s, h) : null,
  );
  node.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && canAnswer(c)) {
      e.preventDefault();
      h.send(c.key);
    }
  });
  return node;
}

function part(node: HTMLElement, role: string): HTMLElement | null {
  return node.querySelector(`[data-role="${role}"]`);
}

export function showError(node: HTMLElement, message: string | null): void {
  const p = part(node, 'error');
  if (!p) return;
  p.textContent = message ?? '';
  p.hidden = message === null;
}

export function showSending(node: HTMLElement, sending: boolean): void {
  const b = part(node, 'send') as HTMLButtonElement | null;
  if (!b) return;
  b.disabled = sending;
  b.textContent = sending ? 'Sending…' : 'Send';
}

export function showChanged(node: HTMLElement, changed: boolean): void {
  const p = part(node, 'changed');
  if (p) p.hidden = !changed;
}

/** Puts exactly these nodes in the container, in this order, moving only the ones out of place, so a card being typed in keeps its focus. */
export function arrange(container: HTMLElement, nodes: HTMLElement[]): void {
  const wanted = new Set<Node>(nodes);
  for (const child of [...container.children]) if (!wanted.has(child)) child.remove();
  nodes.forEach((n, i) => {
    const at = container.children[i];
    if (at !== n) container.insertBefore(n, at ?? null);
  });
}
