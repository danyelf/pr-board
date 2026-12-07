// The history page, drawn from `/api/history`'s JSON. Every element comes from `el`, so a note, question or
// title is always shown as text.
import { pickQuestion, type HistoryEntry, type HistoryPage, type RecordHistoryView } from '../shared/history.ts';
import { GATE_NAMES } from '../shared/work.ts';
import { clock, link } from './draw.ts';
import { el } from './el.ts';

/** The link from the history page back to the board, in the same tab. */
export const backLink = (doc: Document) => el(doc, 'a', { href: '/' }, 'Back to the board');

const LOST_NOTICE = "Questions from before this page existed weren't saved; only the answers to them are shown.";

/** "2026-12-01" in the viewer's own time. */
function day(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const when = (iso: string) => `${day(iso)} ${clock(new Date(iso))}`;

function pickLine(p: Extract<HistoryEntry, { kind: 'answer' }>['picks'][number]): string {
  return `${pickQuestion(p)} → ${p.choice}${p.tookDefault ? ' (the default)' : ''}`;
}

function entry(doc: Document, e: HistoryEntry): HTMLElement {
  if (e.kind === 'event') return el(doc, 'p', { class: 'event' }, `${when(e.at)} · ${e.text}`);
  if (e.kind === 'status') {
    return el(doc, 'div', { class: 'said' },
      el(doc, 'div', { class: 'when' }, `${when(e.at)} · Claude · ${e.state}`),
      e.replaces !== null || e.reopened
        ? el(doc, 'p', {}, [e.replaces !== null ? `Replaces PR #${e.replaces}` : null, e.reopened ? 'Reopened' : null].filter((s) => s !== null).join(' · '))
        : null,
      e.ask !== '' ? el(doc, 'p', {}, e.ask) : null,
      e.questions && e.questions.length > 0
        ? el(doc, 'ul', {}, ...e.questions.map((q) => el(doc, 'li', {}, `${q.n}. ${q.text} (${q.choices.join(' | ')}; default ${q.defaultChoice})`)))
        : null,
      e.toTest ? el(doc, 'p', {}, el(doc, 'strong', {}, 'Testing: '), e.toTest) : null,
      e.backReason ? el(doc, 'p', {}, el(doc, 'strong', {}, 'Sent back: '), e.backReason) : null,
    );
  }
  return el(doc, 'div', { class: 'reply' },
    el(doc, 'div', { class: 'when' }, `${when(e.at)} · You answered`),
    e.approval !== null ? el(doc, 'p', {}, e.approval) : null,
    e.picks.length > 0 ? el(doc, 'ul', {}, ...e.picks.map((p) => el(doc, 'li', {}, pickLine(p)))) : null,
    e.note !== '' ? el(doc, 'p', {}, `Note: ${e.note}`) : null,
    e.rebase ? el(doc, 'p', {}, 'Asked for a rebase') : null,
  );
}

function record(doc: Document, r: RecordHistoryView): HTMLElement {
  return el(doc, 'section', { class: 'record' },
    el(doc, 'h2', {}, `Started ${day(r.startedAt)}`),
    ...r.rounds.map((round) => el(doc, 'div', { class: 'round' },
      el(doc, 'h3', {}, `${GATE_NAMES[round.gate]} · ${day(round.at)}`),
      ...round.entries.map((e) => entry(doc, e)),
    )),
  );
}

export function drawHistory(doc: Document, h: HistoryPage): HTMLElement {
  // The board answers 404 for an item with no records, so there is always one.
  const state = h.records[0]!.endedHow ?? 'open';
  return el(doc, 'div', { class: 'history' },
    el(doc, 'header', { class: 'history-head' },
      el(doc, 'span', { class: 'title' }, link(doc, h.url, `#${h.number}${h.title ? ` ${h.title}` : ''}`), ' ', el(doc, 'span', { class: 'repo' }, h.repo)),
      el(doc, 'span', { class: 'ended' }, state),
      backLink(doc),
    ),
    h.records.some((r) => r.olderQuestionsLost) ? el(doc, 'p', { class: 'event' }, LOST_NOTICE) : null,
    ...h.records.map((r) => record(doc, r)),
  );
}
