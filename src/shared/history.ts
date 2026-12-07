// A piece of work's history: its status log and its answers, folded into rounds a person can read top to bottom.
// Pure: the page and the closing GitHub comment are both drawn from this.
import { GATES, recordNumber, type AnswerRow, type Gate, type Question, type State, type WorkRecord } from './work.ts';

export interface HistorySource {
  record: WorkRecord;
  log: { at: string; actor: string; change: Record<string, unknown> }[];
  answers: AnswerRow[];
}

export type HistoryEntry =
  | { kind: 'status'; at: string; gate: Gate; state: State; ask: string; questions: Question[] | null; toTest: string | null; backReason: string | null; replaces: number | null; reopened: boolean }
  | { kind: 'answer'; at: string; approval: string | null; picks: { n: number; question: string | null; choice: string; defaultChoice: string | null; tookDefault: boolean | null }[]; note: string; rebase: boolean }
  | { kind: 'event'; at: string; text: string };

export interface RecordHistoryView {
  repo: string;
  number: number;
  startedAt: string;
  endedAt: string | null;
  endedHow: 'merged' | 'closed' | null;
  rounds: { gate: Gate; at: string; entries: HistoryEntry[] }[];
  /** True when some status before the log kept questions answers questions whose wording is lost. */
  olderQuestionsLost: boolean;
}

/** What `GET /api/history` answers: the item, and each time the board worked on it, newest first. */
export interface HistoryPage {
  repo: string;
  number: number;
  title: string | null;
  url: string;
  records: RecordHistoryView[];
}

/** The page that shows an item's history. */
export const historyPath = (repo: string, n: number) => `/history/${repo}/${n}`;

interface Stamp { gate: Gate; state: State; version: number }

type Item =
  | { at: string; entry: HistoryEntry | null; version: number | null; questions: Question[] | null }
  | { at: string; answer: AnswerRow };

/**
 * The record keeps the reason for its last move back on every later status, so a status row carries it long after.
 * It belongs only on the status that moved back: one whose gate comes before the gate it came from. A switch-over
 * has no earlier status, so it keeps the reason it was imported with.
 */
function movedBack(stamp: Stamp, change: Record<string, unknown>): boolean {
  if (!('from' in change)) return true;
  const from = change.from as Stamp | null;
  return from !== null && GATES.indexOf(stamp.gate) < GATES.indexOf(from.gate);
}

function statusItem(at: string, stamp: Stamp, change: Record<string, unknown>): Item {
  const questions = Array.isArray(change.questions) ? (change.questions as Question[]) : null;
  const backReason = typeof change.backReason === 'string' && movedBack(stamp, change) ? change.backReason : null;
  return {
    at,
    version: stamp.version,
    questions,
    entry: {
      kind: 'status', at, gate: stamp.gate, state: stamp.state, ask: typeof change.ask === 'string' ? change.ask : '',
      questions, toTest: typeof change.toTest === 'string' ? change.toTest : null,
      backReason,
      replaces: typeof change.replaces === 'number' ? change.replaces : null,
      reopened: change.reopened === true,
    },
  };
}

function eventItem(at: string, text: string): Item {
  return { at, version: null, questions: null, entry: { kind: 'event', at, text } };
}

function itemFromLog(row: HistorySource['log'][number]): Item | null {
  const c = row.change;
  switch (row.actor) {
    case 'status':
      return c.confirmed || !c.to ? null : statusItem(row.at, c.to as Stamp, c);
    case 'switch-over':
      return c.imported ? statusItem(row.at, c.imported as Stamp, c) : null;
    case 'claim':
      return eventItem(row.at, c.by === 'service' ? 'The Mac service picked up the answers' : 'A session picked up the answers');
    case 'service':
      if (c.ended) return eventItem(row.at, c.ended === 'merged' ? 'Merged' : 'Closed');
      if (c.gaveUp) return eventItem(row.at, 'The session gave up');
      return null;
    case 'start-again':
      return eventItem(row.at, 'You started it again on the Mac');
    default:
      return null;
  }
}

export function buildHistory(src: HistorySource): RecordHistoryView {
  const logItems = src.log.map(itemFromLog).filter((i): i is Item => i !== null);
  const questionsByVersion = new Map<number, Question[]>();
  for (const i of logItems) {
    if ('entry' in i && i.version !== null && i.questions) questionsByVersion.set(i.version, i.questions);
  }

  // Log rows come first so that on a tie they sort before an answer; the sort is stable.
  const items: Item[] = [...logItems, ...src.answers.map((answer): Item => ({ at: answer.at, answer }))];
  items.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));

  let olderQuestionsLost = false;
  const rounds: RecordHistoryView['rounds'] = [];
  let lastGate: Gate | null = null;
  let afterAnswer = false;

  for (const item of items) {
    let entry: HistoryEntry;
    if ('answer' in item) {
      const a = item.answer;
      const questions = questionsByVersion.get(a.version) ?? null;
      const picks = Object.entries(a.choices)
        .map(([key, choice]) => {
          const n = Number(key);
          const q = questions?.find((x) => x.n === n) ?? null;
          if (!q) olderQuestionsLost = true;
          return {
            n, question: q ? q.text : null, choice, defaultChoice: q ? q.defaultChoice : null,
            tookDefault: q ? choice === q.defaultChoice : null,
          };
        })
        .sort((x, y) => x.n - y.n);
      entry = { kind: 'answer', at: a.at, approval: a.approval, picks, note: a.note, rebase: a.rebase };
      afterAnswer = true;
    } else {
      entry = item.entry!;
      if (entry.kind === 'status') {
        if (rounds.length === 0 || entry.gate !== lastGate || afterAnswer) rounds.push({ gate: entry.gate, at: entry.at, entries: [] });
        lastGate = entry.gate;
        afterAnswer = false;
      }
    }
    if (rounds.length === 0) rounds.push({ gate: src.record.gate, at: entry.at, entries: [] });
    rounds[rounds.length - 1]!.entries.push(entry);
  }

  return {
    repo: src.record.repo,
    number: recordNumber(src.record),
    startedAt: src.record.startedAt,
    endedAt: src.record.endedAt,
    endedHow: src.record.endedHow,
    rounds,
    olderQuestionsLost,
  };
}
