// The page's pure parts: the element builder, the answer form, and what a refresh replaces.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { drawBacklog, drawProposal, drawSessions, initialProposalForm } from '../src/page/backlog.ts';
import { drawCard, statusText } from '../src/page/draw.ts';
import type { ProposalCard } from '../src/shared/backlog-view.ts';
import { el } from '../src/page/el.ts';
import { drawHistory } from '../src/page/history-draw.ts';
import type { HistoryEntry, HistoryPage } from '../src/shared/history.ts';
import { afterRefusal, formProblem, initialForm, offersQuestions, toAnswer } from '../src/page/form.ts';
import { plan } from '../src/page/merge.ts';
import type { BoardView, CardView } from '../src/shared/view.ts';

/** A stand-in for the browser's Document that records what was made. */
class FakeText {
  readonly data: string;
  constructor(data: string) {
    this.data = data;
  }
}
class FakeElement {
  readonly attrs: Record<string, string> = {};
  readonly children: (FakeElement | FakeText)[] = [];
  readonly tag: string;
  constructor(tag: string) {
    this.tag = tag;
  }
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }
  appendChild<T extends FakeElement | FakeText>(n: T): T {
    this.children.push(n);
    return n;
  }
  readonly listeners: Record<string, (() => void)[]> = {};
  addEventListener(type: string, f: () => void): void {
    (this.listeners[type] ??= []).push(f);
  }
  /** Runs the listeners for `type`, as the browser would on that event. */
  dispatch(type: string): void {
    for (const f of this.listeners[type] ?? []) f();
  }
}

/** Every element under `e`, itself included. */
function walk(e: FakeElement): FakeElement[] {
  return [e, ...e.children.flatMap((c) => (c instanceof FakeElement ? walk(c) : []))];
}

/** The text directly and indirectly inside `e`. */
function textOf(e: FakeElement): string {
  return e.children.map((c) => (c instanceof FakeElement ? textOf(c) : c.data)).join('');
}
class FakeDocument {
  readonly made: (FakeElement | FakeText)[] = [];
  createElement(tag: string): FakeElement {
    const e = new FakeElement(tag);
    this.made.push(e);
    return e;
  }
  createTextNode(data: string): FakeText {
    const t = new FakeText(data);
    this.made.push(t);
    return t;
  }
}

function fakeDoc(): { fake: FakeDocument; doc: Document } {
  const fake = new FakeDocument();
  return { fake, doc: fake as unknown as Document };
}

function card(over: Partial<CardView> = {}): CardView {
  return {
    key: 'o/r#5', repo: 'o/r', number: 5, title: 'Item 5', url: 'https://github.com/o/r/pull/5', kind: 'pr', version: 3,
    boxes: [], tag: '1 question', tone: 'owner', sessionGone: false, turn: 'owner', waitingSince: null, startedAt: '2026-11-19T00:00:00.000Z',
    ask: 'One thing', toTest: null, backReason: null,
    questions: [
      { n: 1, text: 'Pin colour?', choices: ['gold', 'grey'], defaultChoice: 'gold' },
      { n: 2, text: 'Where?', choices: ['top', 'bottom', 'other: see note'], defaultChoice: 'bottom' },
    ],
    approval: null, noteLabel: 'Note', answerState: null, lastAnswer: null, gaveUpHint: null, stuck: null, rebase: null, rex: null,
    links: { pr: 'https://github.com/o/r/pull/5', issue: null, preview: null, merge: null },
    screenshots: [], labels: { add: [], remove: [] },
    ...over,
  };
}

function board(cards: CardView[]): BoardView {
  return { waiting: cards, onClaude: [], quiet: [], everything: cards, errors: [], generatedAt: '2026-11-20T12:00:00.000Z' };
}

describe('el', () => {
  it('puts text in as one text node with exactly those characters', () => {
    const { fake, doc } = fakeDoc();
    const p = el(doc, 'p', {}, '<script>x</script>') as unknown as FakeElement;
    const texts = fake.made.filter((n): n is FakeText => n instanceof FakeText);
    expect(texts).toHaveLength(1);
    expect(texts[0]!.data).toBe('<script>x</script>');
    expect(p.children).toEqual([texts[0]]);
    expect(fake.made.filter((n) => n instanceof FakeElement).map((n) => (n as FakeElement).tag)).toEqual(['p']);
  });

  it('sets attributes with setAttribute and skips null children', () => {
    const { doc } = fakeDoc();
    const a = el(doc, 'a', { href: 'https://github.com/o/r/pull/5', class: 'link' }, null, 'PR') as unknown as FakeElement;
    expect(a.attrs).toEqual({ href: 'https://github.com/o/r/pull/5', class: 'link' });
    expect(a.children).toHaveLength(1);
  });

  it('refuses event-handler attributes', () => {
    const { doc } = fakeDoc();
    expect(() => el(doc, 'button', { onclick: 'alert(1)' })).toThrow();
    expect(() => el(doc, 'img', { ONerror: 'alert(1)' })).toThrow();
  });

  it('refuses links and sources that are not https or the board\'s own paths', () => {
    const { doc } = fakeDoc();
    expect(() => el(doc, 'a', { href: 'javascript:alert(1)' })).toThrow();
    expect(() => el(doc, 'a', { href: ' javascript:alert(1)' })).toThrow();
    expect(() => el(doc, 'img', { src: 'data:image/png;base64,AAAA' })).toThrow();
    expect(() => el(doc, 'img', { src: 'http://example.com/a.png' })).toThrow();
    expect(() => el(doc, 'a', { href: '/api/board' })).not.toThrow();
    expect(() => el(doc, 'img', { src: 'https://example.com/a.png' })).not.toThrow();
  });
});

describe('page code never writes HTML', () => {
  it('has no innerHTML, outerHTML, insertAdjacentHTML or document.write anywhere under src/page', () => {
    const dir = fileURLToPath(new URL('../src/page/', import.meta.url));
    const files: string[] = [];
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) walk(p);
        else files.push(p);
      }
    };
    walk(dir);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      for (const banned of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write']) {
        expect(text.includes(banned), `${f} contains ${banned}`).toBe(false);
      }
    }
  });
});

describe('the answer form', () => {
  it('starts with each question\'s default and the approval\'s default chosen, untouched', () => {
    const c = card({ approval: { choices: ['approve, build it', 'needs changes'], defaultChoice: 'approve, build it' } });
    expect(initialForm(c)).toEqual({ choices: { '1': 'gold', '2': 'bottom' }, approval: 'approve, build it', note: '', touched: false });
  });

  it('has no approval when the card asks for none', () => {
    expect(initialForm(card()).approval).toBeNull();
  });

  it('turns the form into the answer the board takes', () => {
    const c = card({ approval: { choices: ['looks good, prep for merge', 'needs changes'], defaultChoice: 'looks good, prep for merge' } });
    const s = { choices: { '1': 'grey', '2': 'other: see note' }, approval: 'needs changes', note: 'fix the check', touched: true };
    expect(toAnswer(c, s)).toEqual({ version: 3, choices: { '1': 'grey', '2': 'other: see note' }, approval: 'needs changes', note: 'fix the check' });
  });

  it('sends only the note once the questions have been answered', () => {
    const c = card({ answerState: 'awaiting-pickup', lastAnswer: { at: '2026-11-20T11:59:00.000Z', note: '', choices: { '1': 'gold' }, approval: null } });
    expect(offersQuestions(c)).toBe(false);
    const s = { choices: { '1': 'grey' }, approval: null, note: 'and also this', touched: true };
    expect(toAnswer(c, s)).toEqual({ version: 3, choices: {}, approval: null, note: 'and also this' });
  });

  it('offers the whole form again, with defaults, after a session gave up, and shows where its output is', () => {
    const c = card({
      answerState: 'gave-up', tag: 'Claude gave up', gaveUpHint: 'Its output is the newest o-r-5-*.log',
      approval: { choices: ['approve, build it', 'needs changes'], defaultChoice: 'approve, build it' },
      lastAnswer: { at: '2026-11-20T11:00:00.000Z', note: '', choices: { '1': 'grey' }, approval: null },
    });
    expect(offersQuestions(c)).toBe(true);
    const s = initialForm(c);
    expect(s).toEqual({ choices: { '1': 'gold', '2': 'bottom' }, approval: 'approve, build it', note: '', touched: false });
    expect(toAnswer(c, s)).toEqual({ version: 3, choices: { '1': 'gold', '2': 'bottom' }, approval: 'approve, build it', note: '' });

    const { doc } = fakeDoc();
    const node = drawCard(doc, c, s, { send: () => {}, changed: () => {}, reload: () => {}, startAgain: () => {}, rebase: () => {}, openInRex: () => {} }, new Date('2026-11-20T12:00:00.000Z')) as unknown as FakeElement;
    const radios = walk(node).filter((e) => e.tag === 'input' && e.attrs.type === 'radio');
    expect(radios.map((r) => r.attrs.value)).toEqual(['gold', 'grey', 'top', 'bottom', 'other: see note', 'approve, build it', 'needs changes']);
    expect(walk(node).filter((e) => e.attrs['data-role'] === 'gave-up-hint').map(textOf)).toEqual(['Its output is the newest o-r-5-*.log']);
  });

  it('draws a box per gate, the current one in the card\'s tone holding the status and round, and the reason for the move back on its own line', () => {
    const c = card({
      tone: 'claude', backReason: 'too slow',
      boxes: [{ gate: 'design', look: 'approved', round: null }, { gate: 'implementation', look: 'now', round: 2 }, { gate: 'prep', look: 'on-hold', round: null }],
    });
    const { doc } = fakeDoc();
    const node = drawCard(doc, c, initialForm(c), { send: () => {}, changed: () => {}, reload: () => {}, startAgain: () => {}, rebase: () => {}, openInRex: () => {} }, new Date('2026-11-20T12:00:00.000Z')) as unknown as FakeElement;
    const boxes = walk(node).filter((e) => (e.attrs.class ?? '').startsWith('box '));
    expect(boxes.map((b) => b.attrs.class)).toEqual(['box look-approved', 'box look-now tone-claude', 'box look-on-hold']);
    expect(boxes.map(textOf)).toEqual(['Design ✓', 'Build1 questionround 2', 'Prep']);
    expect(walk(node).filter((e) => e.attrs.class === 'reopened').map(textOf)).toEqual(['Reopened: too slow']);
    // The status is in the box, so the header shows no tag.
    expect(walk(node).some((e) => (e.attrs.class ?? '').startsWith('tag '))).toBe(false);
    expect(node.attrs.class).toBe('card');
  });

  it('shows the session\'s summary of its own testing under "Testing:"', () => {
    const c = card({ toTest: '6 steps checked, all as expected (PR description, Tested)' });
    const { doc } = fakeDoc();
    const node = drawCard(doc, c, initialForm(c), { send: () => {}, changed: () => {}, reload: () => {}, startAgain: () => {}, rebase: () => {}, openInRex: () => {} }, new Date('2026-11-20T12:00:00.000Z')) as unknown as FakeElement;
    expect(walk(node).filter((e) => e.attrs.class === 'to-test').map(textOf)).toEqual(['Testing: 6 steps checked, all as expected (PR description, Tested)']);
  });

  it('offers no note box when the session seems to be gone, since a note would wait for nobody', () => {
    const c = card({ questions: [], sessionGone: true, tag: 'working, nothing since' });
    const { doc } = fakeDoc();
    const node = drawCard(doc, c, initialForm(c), { send: () => {}, changed: () => {}, reload: () => {}, startAgain: () => {}, rebase: () => {}, openInRex: () => {} }, new Date('2026-11-20T12:00:00.000Z')) as unknown as FakeElement;
    expect(walk(node).some((e) => e.tag === 'textarea')).toBe(false);
    expect(walk(node).some((e) => e.attrs['data-role'] === 'send')).toBe(false);
  });

  it('says when a session may be stuck, with a button to start again that asks first', () => {
    const now = new Date('2026-11-20T12:00:00.000Z');
    const c = card({
      questions: [], tag: 'may be stuck', answerState: 'stalled',
      stuck: { claimedAt: new Date(now.getTime() - 4 * 3600_000).toISOString(), quietSince: new Date(now.getTime() - 3 * 3600_000).toISOString() },
    });
    const { doc } = fakeDoc();
    const node = drawCard(doc, c, initialForm(c), { send: () => {}, changed: () => {}, reload: () => {}, startAgain: () => {}, rebase: () => {}, openInRex: () => {} }, now) as unknown as FakeElement;
    const line = walk(node).find((e) => e.attrs['data-role'] === 'stuck')!;
    expect(textOf(line)).toMatch(/^A session picked up your answers at \d\d:\d\d and nothing has come from it for 3 h\. Start again on the Mac/);
    const start = walk(line).find((e) => e.attrs['data-role'] === 'start-again')!;
    expect(start.attrs.hidden).toBeUndefined();
    const confirm = walk(line).find((e) => e.attrs['data-role'] === 'start-again-confirm')!;
    expect(confirm.attrs.hidden).toBe('');
    expect(textOf(confirm)).toContain('the two will work in the same worktree at once');
    expect(walk(confirm).some((e) => e.attrs['data-role'] === 'start-again-yes')).toBe(true);
    // A note can still be sent; it goes with the fresh start.
    expect(walk(node).some((e) => e.tag === 'textarea')).toBe(true);
    expect(walk(drawCard(doc, card(), initialForm(card()), { send: () => {}, changed: () => {}, reload: () => {}, startAgain: () => {}, rebase: () => {}, openInRex: () => {} }, now) as unknown as FakeElement)
      .some((e) => e.attrs['data-role'] === 'stuck')).toBe(false);
  });

  it('offers a rebase button when the base branch has moved on since prep, which asks without a confirm step', () => {
    const now = new Date('2026-11-20T12:00:00.000Z');
    const c = card({ questions: [], tag: "can't merge: rebase first", tone: 'blocked', noteLabel: 'What needs changing?', rebase: { base: 'develop' } });
    const pressed: string[] = [];
    const { doc } = fakeDoc();
    const node = drawCard(doc, c, initialForm(c), { send: () => {}, changed: () => {}, reload: () => {}, startAgain: () => {}, rebase: (k) => pressed.push(k), openInRex: () => {} }, now) as unknown as FakeElement;
    const line = walk(node).find((e) => e.attrs['data-role'] === 'rebase-line')!;
    expect(textOf(line)).toBe('develop has moved on since prep. Rebase on the Mac');
    walk(line).find((e) => e.attrs['data-role'] === 'rebase')!.dispatch('click');
    expect(pressed).toEqual(['o/r#5']);
    // The note box stays as it is.
    expect(walk(node).some((e) => e.tag === 'textarea')).toBe(true);
    expect(walk(drawCard(doc, card(), initialForm(card()), { send: () => {}, changed: () => {}, reload: () => {}, startAgain: () => {}, rebase: () => {}, openInRex: () => {} }, now) as unknown as FakeElement)
      .some((e) => e.attrs['data-role'] === 'rebase-line')).toBe(false);
  });

  it('offers to open a session in Rex, says when one is on its way, and why one failed', () => {
    const now = new Date('2026-11-20T12:00:00.000Z');
    const pressed: string[] = [];
    const draw = (rex: CardView['rex']) => {
      const c = card({ rex });
      return drawCard(fakeDoc().doc, c, initialForm(c), { send: () => {}, changed: () => {}, reload: () => {}, startAgain: () => {}, rebase: () => {}, openInRex: (k) => pressed.push(k) }, now) as unknown as FakeElement;
    };
    const button = (n: FakeElement) => walk(n).find((e) => e.attrs['data-role'] === 'open-in-rex');
    button(draw({ waitingSince: null, failure: null }))!.dispatch('click');
    expect(pressed).toEqual(['o/r#5']);
    const waiting = draw({ waitingSince: now.toISOString(), failure: null });
    expect(button(waiting)).toBeUndefined();
    expect(textOf(waiting)).toContain('Opening on the Mac…');
    const failed = draw({ waitingSince: null, failure: 'no Rex' });
    expect(button(failed)).toBeDefined();
    expect(textOf(failed)).toContain("Couldn't open in Rex: no Rex");
    expect(textOf(draw(null))).not.toContain('Rex');
  });

  it('asks for a note with "needs changes"', () => {
    const c = card({ approval: { choices: ['approve, build it', 'needs changes'], defaultChoice: 'approve, build it' } });
    expect(formProblem(c, { ...initialForm(c), approval: 'needs changes' })).toBe('Say what needs changing.');
    expect(formProblem(c, { ...initialForm(c), approval: 'needs changes', note: 'redo it' })).toBeNull();
    expect(formProblem(c, initialForm(c))).toBeNull();
  });

  it('asks for a note when a question is answered "other: see note", and marks the note box as needed', () => {
    const c = card();
    const s = { ...initialForm(c), choices: { '1': 'gold', '2': 'other: see note' } };
    expect(formProblem(c, s)).toBe('You picked "other: see note"; say in the note what to do instead.');
    expect(formProblem(c, { ...s, note: 'file it as an issue' })).toBeNull();

    const { doc } = fakeDoc();
    let changed = 0;
    const fresh = initialForm(c);
    const node = drawCard(doc, c, fresh, { send: () => {}, changed: () => { changed++; }, reload: () => {}, startAgain: () => {}, rebase: () => {}, openInRex: () => {} }, new Date('2026-11-20T12:00:00.000Z')) as unknown as FakeElement;
    const note = walk(node).find((e) => e.tag === 'textarea')! as unknown as { required: boolean; attrs: Record<string, string> };
    expect(note.required).toBe(false);
    expect(note.attrs.placeholder).toBe('Note');
    const other = walk(node).find((e) => e.tag === 'input' && e.attrs.name === 'o/r#5-q2' && e.attrs.value === 'other: see note')! as unknown as { checked: boolean; dispatch(type: string): void };
    other.checked = true;
    other.dispatch('change');
    expect(changed).toBe(1);
    expect(fresh.choices['2']).toBe('other: see note');
    expect(note.required).toBe(true);
    expect(note.attrs.placeholder).toBe('What should happen instead?');
  });

  it('keeps the typed note after a refusal, but starts the choices afresh', () => {
    const fresh = card({ version: 4, questions: [{ n: 1, text: 'New question?', choices: ['yes', 'no'], defaultChoice: 'no' }] });
    expect(afterRefusal(fresh, 'please also fix the check')).toEqual({ choices: { '1': 'no' }, approval: null, note: 'please also fix the check', touched: true });
  });

  it('leaves the form untouched after a refusal when no note was typed', () => {
    expect(afterRefusal(card(), '').touched).toBe(false);
  });

  it('asks for a note when there is nothing else to send', () => {
    const c = card({ questions: [] });
    expect(formProblem(c, initialForm(c))).toMatch(/note/);
  });
});

describe('what a refresh replaces', () => {
  it('leaves a card being answered alone', () => {
    const old = card();
    const changed = card({ tag: 'approve build?', version: 4 });
    const p = plan(new Map([[old.key, old]]), board([changed]), new Set([old.key]));
    expect(p.flagChanged).toEqual([old.key]);
    expect(p.redraw).toEqual([]);
  });

  it('redraws a changed card nobody is answering', () => {
    const old = card();
    const p = plan(new Map([[old.key, old]]), board([card({ version: 4 })]), new Set());
    expect(p.redraw).toEqual([old.key]);
    expect(p.flagChanged).toEqual([]);
  });

  it('leaves unchanged cards out of both lists, touched or not', () => {
    const a = card({ key: 'o/r#1', number: 1 });
    const b = card({ key: 'o/r#2', number: 2 });
    const p = plan(new Map([[a.key, a], [b.key, b]]), board([card({ key: 'o/r#1', number: 1 }), card({ key: 'o/r#2', number: 2 })]), new Set([a.key]));
    expect(p).toEqual({ redraw: [], flagChanged: [], add: [], remove: [] });
  });

  it('adds new cards and removes the ones that are gone', () => {
    const a = card({ key: 'o/r#1', number: 1 });
    const b = card({ key: 'o/r#2', number: 2 });
    const p = plan(new Map([[a.key, a]]), board([b]), new Set());
    expect(p.add).toEqual([b.key]);
    expect(p.remove).toEqual([a.key]);
  });
});

describe('the backlog on the page', () => {
  const handlers = { findMore: () => undefined, answer: () => undefined, act: () => undefined };
  const NOW_D = new Date('2026-11-20T12:00:00.000Z');
  const proposal = (over: Partial<ProposalCard> = {}): ProposalCard => ({
    key: 'o/r proposal 1', id: 1, repo: 'o/r', title: 'Next from the r backlog', tag: '1 question', section: 'waiting', since: '2026-11-20T11:40:00.000Z',
    questions: [{ issue: 25, title: 'Stop hook <b>x</b>', url: 'https://github.com/o/r/issues/25', reason: 'small', choices: ['pick up', 'later', 'close'], defaultChoice: 'later' }],
    answerable: true, failure: null, canRetry: false, canDismiss: false, sent: null, ...over,
  });

  it('draws a question per issue with its reason, the suggestion chosen, and a note box saying a note starts a session', () => {
    const { doc } = fakeDoc();
    const c = proposal();
    const node = drawProposal(doc, c, initialProposalForm(c), handlers, NOW_D) as unknown as FakeElement;
    const text = textOf(node);
    expect(text).toContain('#25 Stop hook <b>x</b>');
    expect(text).toContain('small');
    const checked = walk(node).filter((e) => e.tag === 'input' && 'checked' in e.attrs).map((e) => e.attrs.value);
    expect(checked).toEqual(['later']);
    expect(walk(node).find((e) => e.tag === 'textarea')!.attrs.placeholder).toMatch(/a note starts a short session/);
  });

  it('shows what went wrong on a failed proposal, with Try again only when its list was never written', () => {
    const { doc } = fakeDoc();
    const c = proposal({ answerable: false, failure: 'The session ended without writing a list.', canRetry: true, canDismiss: true, questions: [] });
    const node = drawProposal(doc, c, initialProposalForm(c), handlers, NOW_D) as unknown as FakeElement;
    expect(textOf(node)).toContain('What went wrong: The session ended without writing a list.');
    expect(walk(node).filter((e) => e.tag === 'button').map(textOf)).toEqual(['Try again', 'Dismiss']);
  });

  it('draws the session count and a Find some more button only on a repo with nothing under way', () => {
    const { doc } = fakeDoc();
    const view = {
      sessions: { running: 1, max: 4, at: '2026-11-20T11:59:00.000Z', stale: false },
      repos: [{ repo: 'o/r', name: 'r', open: 6, atLeast: false, busy: null }, { repo: 'o/s', name: 's', open: 3, atLeast: true, busy: 'looking through the backlog…' }],
      proposals: [], pickups: [], waiting: [],
    };
    expect(textOf(drawSessions(doc, view, NOW_D) as unknown as FakeElement)).toContain('1 of 4 sessions on the Mac running');
    const nodes = drawBacklog(doc, view, handlers) as unknown as FakeElement[];
    expect(textOf(nodes[0]!)).toContain('6 open issues nobody has picked up');
    expect(walk(nodes[0]!).some((e) => e.tag === 'button')).toBe(true);
    expect(textOf(nodes[1]!)).toContain('looking through the backlog…');
    expect(walk(nodes[1]!).some((e) => e.tag === 'button')).toBe(false);
  });

  it('says so when the Mac service has never reported', () => {
    const { doc } = fakeDoc();
    const view = { sessions: null, repos: [], proposals: [], pickups: [], waiting: [] };
    expect(textOf(drawSessions(doc, view, NOW_D) as unknown as FakeElement)).toContain("hasn't reported in yet");
  });
});

describe('the status line', () => {
  const now = new Date('2026-12-03T18:45:00');
  const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000).toISOString();

  it('says when the page last refreshed while the GitHub facts are current', () => {
    expect(statusText(false, new Date('2026-12-03T10:41:00'), { readAt: at(0), refreshing: false }, now)).toBe('Updated 10:41');
  });

  it('says how old the GitHub facts are while a fresh read is on its way', () => {
    expect(statusText(false, now, { readAt: at(3), refreshing: true }, now)).toBe('GitHub facts from 3 min ago; refreshing…');
    expect(statusText(false, now, { readAt: at(0.5), refreshing: true }, now)).toBe('GitHub facts from less than a minute ago; refreshing…');
  });

  it('says the page could not refresh, whatever the facts', () => {
    expect(statusText(true, new Date('2026-12-03T10:41:00'), { readAt: at(3), refreshing: true }, now)).toBe("Couldn't refresh; last updated 10:41");
    expect(statusText(true, null, null, now)).toBe("Couldn't refresh; last updated never");
  });
});

describe('drawHistory', () => {
  const page = (): HistoryPage => ({
    repo: 'o/r', number: 5, title: 'Item 5', url: 'https://github.com/o/r/pull/5',
    records: [{
      repo: 'o/r', number: 5, startedAt: '2026-12-01T10:00:00.000Z', endedAt: null, endedHow: null, olderQuestionsLost: true,
      rounds: [{
        gate: 'implementation', at: '2026-12-01T10:00:00.000Z',
        entries: [
          { kind: 'answer', at: '2026-12-01T11:00:00.000Z', approval: null, note: '<b>bold</b> @sam', rebase: false, picks: [
            { n: 2, question: null, choice: 'yes', defaultChoice: null, tookDefault: null },
            { n: 1, question: 'Show the Hebrew?', choice: 'yes', defaultChoice: 'yes', tookDefault: true },
          ] } satisfies HistoryEntry,
        ],
      }],
    }],
  });

  it('shows a note as text, never as markup', () => {
    const { doc } = fakeDoc();
    const node = drawHistory(doc, page()) as unknown as FakeElement;
    expect(textOf(node)).toContain('<b>bold</b> @sam');
    expect(walk(node).some((e) => e.tag === 'b')).toBe(false);
  });

  it('words a pick whose question is lost, and one that took the default', () => {
    const { doc } = fakeDoc();
    const text = textOf(drawHistory(doc, page()) as unknown as FakeElement);
    expect(text).toContain('Question 2 → yes');
    expect(text).toContain('Show the Hebrew? → yes (the default)');
    expect(text).toContain("Questions from before this page existed weren't saved; only the answers to them are shown.");
  });

  const statusPage = (entries: HistoryEntry[]): HistoryPage => {
    const p = page();
    p.records[0]!.rounds[0]!.entries = entries;
    return p;
  };
  const said = (over: Partial<Extract<HistoryEntry, { kind: 'status' }>>): HistoryEntry => ({
    kind: 'status', at: '2026-12-01T10:00:00.000Z', gate: 'implementation', state: 'working', ask: 'Building', questions: null,
    toTest: null, backReason: null, replaces: null, reopened: false, ...over,
  });

  it('labels the reason for a move back "Sent back:"', () => {
    const { doc } = fakeDoc();
    const text = textOf(drawHistory(doc, statusPage([said({ gate: 'design', backReason: 'Needs another look' }), said({})])) as unknown as FakeElement);
    expect(text).toContain('Sent back: Needs another look');
    expect(text).not.toContain('Reopened');
    expect(text.split('Sent back:').length - 1).toBe(1);
  });

  it('says which PR a status replaces, and that it reopened the record', () => {
    const { doc } = fakeDoc();
    const text = textOf(drawHistory(doc, statusPage([said({ replaces: 7, reopened: true })])) as unknown as FakeElement);
    expect(text).toContain('Replaces PR #7');
    expect(text).toContain('Reopened');
    const plain = textOf(drawHistory(doc, statusPage([said({})])) as unknown as FakeElement);
    expect(plain).not.toContain('Replaces PR');
    expect(plain).not.toContain('Reopened');
  });

  it('goes back to the board in the same tab', () => {
    const { doc } = fakeDoc();
    const back = walk(drawHistory(doc, page()) as unknown as FakeElement).find((e) => e.tag === 'a' && e.attrs.href === '/');
    expect(back).toBeDefined();
    expect(textOf(back!)).toBe('Back to the board');
    expect(back!.attrs.target).toBeUndefined();
  });
});

describe('a card with a history', () => {
  it('links to the history page', () => {
    const { doc } = fakeDoc();
    const node = drawCard(doc, card(), initialForm(card()), { send: () => {}, changed: () => {}, reload: () => {}, startAgain: () => {}, rebase: () => {}, openInRex: () => {} }, new Date('2026-11-20T12:00:00.000Z')) as unknown as FakeElement;
    const a = walk(node).find((e) => e.tag === 'a' && e.attrs.href === '/history/o/r/5');
    expect(a).toBeDefined();
    expect(textOf(a!)).toBe('History');
  });

  it('puts the history link in the title line, after the repo', () => {
    const { doc } = fakeDoc();
    const node = drawCard(doc, card(), initialForm(card()), { send: () => {}, changed: () => {}, reload: () => {}, startAgain: () => {}, rebase: () => {}, openInRex: () => {} }, new Date('2026-11-20T12:00:00.000Z')) as unknown as FakeElement;
    const title = walk(node).find((e) => e.attrs.class === 'title')!;
    const inTitle = walk(title);
    const repo = inTitle.findIndex((e) => e.attrs.class === 'repo');
    const history = inTitle.findIndex((e) => e.tag === 'a' && e.attrs.href === '/history/o/r/5');
    expect(repo).toBeGreaterThan(-1);
    expect(history).toBeGreaterThan(repo);
    expect(walk(node).filter((e) => e.tag === 'a' && e.attrs.href === '/history/o/r/5')).toHaveLength(1);
  });

  it('opens the history page in the same tab', () => {
    const { doc } = fakeDoc();
    const node = drawCard(doc, card(), initialForm(card()), { send: () => {}, changed: () => {}, reload: () => {}, startAgain: () => {}, rebase: () => {}, openInRex: () => {} }, new Date('2026-11-20T12:00:00.000Z')) as unknown as FakeElement;
    const history = walk(node).find((e) => e.tag === 'a' && e.attrs.href === '/history/o/r/5')!;
    expect(history.attrs.target).toBeUndefined();
  });
});
