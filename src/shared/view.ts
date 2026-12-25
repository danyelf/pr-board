// The board the page draws, worked out from the board's own records and answers and from what GitHub says.
// Nothing here writes anything: the label changes it lists are for the Worker to make.
import type { Facts } from './facts.ts';
import { newest } from './helpers.ts';
import { OTHER_SEE_NOTE, PICKUP_GRACE_MS, WORKING_GOES_SILENT_MS, WORKING_STALLS_MS } from './names.ts';
import { APPROVAL_CHOICES, GATES, gatesOf, itemKey, recordNumber, turnOf, type AnswerRow, type Gate, type WorkRecord } from './work.ts';
import { labelChanges, wantedLabels } from './labels.ts';
import { rexOffer, type RexOffer, type RexState } from './rex.ts';

/**
 * Where a gate stands. 'now' is the gate the work is at; once the owner has approved it and answered,
 * that is the next gate. 'on-hold' is a later gate that had been started before a move back.
 */
export type GateLook = 'approved' | 'now' | 'on-hold' | 'todo';

export interface GateBox {
  gate: Gate;
  look: GateLook;
  /** Shown from the second round on; null otherwise. */
  round: number | null;
}

/** The colour of a card's status: whose turn it is, or, once prep is handed off, whether it can merge. */
export type Tone = 'owner' | 'claude' | 'ready' | 'blocked' | 'nobody';

/**
 * Where the owner's answers to the record's current version have got to.
 * 'awaiting-pickup': nobody has claimed one yet, within the grace period or while the session working on the item is alive.
 * 'not-picked-up': still unclaimed after that, so it is back with the owner.
 * 'picked-up': a Claude session claimed them.
 * 'stalled': a session claimed them and nothing has come from it for a while, so it may be stuck.
 * 'service-working': the Mac service claimed them and is running a session.
 * 'gave-up': that session ended without writing a new status.
 */
export type AnswerState = 'awaiting-pickup' | 'not-picked-up' | 'picked-up' | 'stalled' | 'service-working' | 'gave-up';

export interface CardView {
  key: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  kind: 'pr' | 'issue';
  /** The record's version, sent back with an answer; null for a PR with no record. */
  version: number | null;
  boxes: GateBox[];
  /** The card's status in a few words, such as "approve design?" or "working". */
  tag: string;
  tone: Tone;
  /**
   * True when work marked as working has had nothing written, confirmed or pushed for a while, so its
   * session seems to be gone. A note would wait for that session, so the card offers none.
   */
  sessionGone: boolean;
  /** Whose turn the card shows. Once the owner has answered, it is Claude's until the answer comes back to the owner. */
  turn: 'owner' | 'claude' | 'nobody';
  waitingSince: string | null;
  startedAt: string;
  ask: string;
  toTest: string | null;
  backReason: string | null;
  questions: { n: number; text: string; choices: string[]; defaultChoice: string }[];
  approval: { choices: string[]; defaultChoice: string } | null;
  /** The note box's placeholder. When Prep is handed off there is nothing to approve, so a note there means it needs changes. */
  noteLabel: string;
  answerState: AnswerState | null;
  lastAnswer: { at: string; note: string; choices: Record<string, string>; approval: string | null } | null;
  /** When a session gave up on the answer, or the Mac service stopped it, why and where its output is. */
  gaveUpHint: string | null;
  /**
   * When a session claimed the answers and may be stuck: when it claimed them and its last sign of life. The card then
   * offers to free the answers so the Mac service starts a fresh session on them.
   */
  stuck: { claimedAt: string; quietSince: string } | null;
  /**
   * When prep is handed off but the PR has fallen behind its base branch or conflicts with it, and no answer is on its
   * way: the base branch's name. The card then offers a button that asks a Mac session to rebase the PR.
   */
  rebase: { base: string } | null;
  /** The button that opens a Claude session on the item in Rex, on the Mac; null when the Mac service doesn't serve the repo. */
  rex: RexOffer | null;
  links: { pr: string | null; issue: string | null; preview: string | null; merge: string | null };
  screenshots: string[];
  /** What the Worker should change on GitHub so the labels match the card. */
  labels: { add: string[]; remove: string[] };
}

export interface BoardView {
  waiting: CardView[];
  onClaude: CardView[];
  quiet: CardView[];
  /** Every open card, in the order the work started, newest first. */
  everything: CardView[];
  errors: string[];
  generatedAt: string;
}

const ANSWER_TAG: Record<AnswerState, string> = {
  'awaiting-pickup': 'sent',
  'not-picked-up': 'sent, not picked up',
  'picked-up': 'working',
  stalled: 'may be stuck',
  'service-working': 'working',
  'gave-up': 'Claude gave up',
};

/** The answer states that put a card back in front of the owner. */
const BACK_WITH_OWNER: ReadonlySet<AnswerState> = new Set(['not-picked-up', 'stalled', 'gave-up']);

const APPROVE_TAG: Record<'design' | 'implementation', string> = { design: 'approve design?', implementation: 'approve build?' };

/** The tag for an unclaimed note to a record marked as working, which only that session can pick up. */
const SENT_TO_SESSION_TAG = 'sent, waiting for the session';
const NO_STATUS_TAG = 'no status';
const STOPPED_TAG = 'stopped';

const NOTE_PLACEHOLDER = 'Note';
/** The note box's placeholder wherever a note means the work needs changes. */
export const NEEDS_CHANGES_PLACEHOLDER = 'What needs changing?';
/** The note box's placeholder once a question is answered "other: see note". */
export const OTHER_PLACEHOLDER = 'What should happen instead?';

const CONFLICTS = 'conflicts';
const REBASE_FIRST = 'rebase first';

/**
 * Whether the PR can be merged as prep left it; when it can't, the first reason, in a fixed order.
 * `waiting` is true when GitHub hasn't finished checking, so the answer may soon be yes.
 */
export function readyToMerge(r: WorkRecord, f: Facts | undefined): { ready: true } | { ready: false; reason: string; waiting: boolean } {
  const no = (reason: string, waiting = false) => ({ ready: false as const, reason, waiting });
  if (r.pr === null || !f || f.kind !== 'pr') return no('no PR');
  if (f.isDraft) return no('draft');
  if (f.stackedOn !== null && f.stackedOnOpen) return no(`after #${f.stackedOn}`);
  if (r.prepSha !== f.headSha) return no('commits since prep');
  if (f.mergeState === 'DIRTY') return no(CONFLICTS);
  if (f.mergeState === 'BEHIND' || f.behindBase) return no(REBASE_FIRST);
  if (f.mergeState === 'UNSTABLE' || f.checks === 'FAILURE' || f.checks === 'ERROR') return no('checks failing');
  if (f.checks === 'PENDING' || f.checks === 'EXPECTED') return no('checks running', true);
  if (f.mergeState === 'UNKNOWN' || f.mergeState === null) return no('GitHub checking', true);
  if (f.mergeState === 'CLEAN' || f.mergeState === 'HAS_HOOKS') return { ready: true };
  // The owner supplies a required review when merging, so that alone doesn't hold the PR back.
  if (f.mergeState === 'BLOCKED' && f.reviewDecision === 'REVIEW_REQUIRED' && (f.checks === 'SUCCESS' || f.checks === null)) return { ready: true };
  return no('blocked by GitHub');
}

function time(iso: string): number {
  return Date.parse(iso);
}

/** Work marked as working with nothing written, confirmed or pushed for a while: the session seems to be gone. */
function goneSilent(r: WorkRecord, activity: string, now: Date): boolean {
  return r.state === 'working' && now.getTime() - time(activity) >= WORKING_GOES_SILENT_MS;
}

function isOpen(f: Facts): boolean {
  return !f.merged && f.closedAt === null;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

interface FoundState {
  state: AnswerState;
  answer: AnswerRow;
  /** For the states back with the owner, what its wait is counted from: when the answer was sent, freed or claimed, or a stalled claim's last sign of life. */
  since: string | null;
  stuck: CardView['stuck'];
}

/**
 * The answer state and the answer it is about. A session's claim is stalled once nothing has come from it, or from
 * the record's last activity, for a while. A stalled claim comes before a later note waiting unclaimed, since the
 * stalled claim is why that note waits. While the Mac service holds a claim too, its own session's end settles it.
 */
function answerStateOf(r: WorkRecord, answers: AnswerRow[], activity: string, now: Date): FoundState | null {
  const current = answers.filter((a) => a.version === r.version);
  const live = current.filter((a) => a.gaveUpAt === null);
  if (live.length === 0) {
    const gaveUp = current.filter((a) => a.gaveUpAt !== null).at(-1);
    return gaveUp ? { state: 'gave-up', answer: gaveUp, since: gaveUp.claimedAt ?? gaveUp.gaveUpAt, stuck: null } : null;
  }
  const last = live.at(-1)!;
  const sessionClaims = live.filter((a) => a.claimedBy === 'session' && a.claimedAt !== null).map((a) => a.claimedAt!);
  if (sessionClaims.length > 0 && r.state === 'working' && !live.some((a) => a.claimedBy === 'service')) {
    const claimedAt = newest(sessionClaims);
    const quietSince = newest([claimedAt, activity]);
    if (now.getTime() - time(quietSince) >= WORKING_STALLS_MS) {
      return { state: 'stalled', answer: last, since: quietSince, stuck: { claimedAt, quietSince } };
    }
  }
  const unclaimed = live.filter((a) => a.claimedAt === null);
  if (unclaimed.length > 0) {
    const first = unclaimed[0]!;
    // An answer freed from a stalled claim gets a fresh grace period from when it was freed.
    const waitingFrom = first.releasedAt !== null && time(first.releasedAt) > time(first.at) ? first.releasedAt : first.at;
    // The Mac service leaves a working record alone, so its note waits for that session as long as the session is alive.
    // Claiming an earlier answer is a sign of life too, though it writes no status.
    const claims = live.map((a) => a.claimedAt).filter((t): t is string => t !== null);
    const sessionAlive = r.state === 'working' && !goneSilent(r, newest([activity, ...claims]), now);
    return !sessionAlive && now.getTime() - time(waitingFrom) >= PICKUP_GRACE_MS
      ? { state: 'not-picked-up', answer: last, since: waitingFrom, stuck: null }
      : { state: 'awaiting-pickup', answer: last, since: null, stuck: null };
  }
  if (live.every((a) => a.claimedBy === 'service')) return { state: 'service-working', answer: last, since: null, stuck: null };
  return { state: 'picked-up', answer: last, since: null, stuck: null };
}

function boxesOf(r: WorkRecord, answerState: AnswerState | null): GateBox[] {
  const current = GATES.indexOf(r.gate);
  const reached = GATES.indexOf(r.reached);
  const approvedHere = r.gate !== 'prep' && r.approved[r.gate] !== undefined;
  const gates = gatesOf(r);
  const box = (gate: Gate, look: GateLook, round: number | null = null): GateBox =>
    ({ gate, look, round: round !== null && round >= 2 ? round : null });

  return gates.map((gate, i) => {
    const at = GATES.indexOf(gate);
    if (at < current) return box(gate, 'approved');
    if (at === current) {
      if (approvedHere) return box(gate, 'approved');
      // A gate that isn't handed off is in its next round.
      return box(gate, 'now', r.rounds[gate] + (r.state === 'handed-off' ? 0 : 1));
    }
    // Once the owner has approved the current gate and answered, the work is at the next one.
    if (approvedHere && answerState !== null && gates[i - 1] === r.gate) return box(gate, 'now');
    if (at <= reached) return box(gate, 'on-hold');
    return box(gate, 'todo');
  });
}

function tagOf(r: WorkRecord, ready: ReturnType<typeof readyToMerge> | null, answerState: AnswerState | null, silent: boolean, stopped: boolean): string {
  if (stopped) return STOPPED_TAG;
  if (answerState === 'awaiting-pickup' && r.state === 'working') return SENT_TO_SESSION_TAG;
  if (answerState !== null) return ANSWER_TAG[answerState];
  switch (r.state) {
    case 'working': return silent ? 'working, nothing since' : 'working';
    case 'parked': return 'parked';
    // A give-up from working hands the record back paused with no questions.
    case 'paused': return r.questions.length > 0 ? plural(r.questions.length, 'question') : 'paused';
    case 'handed-off':
      if (r.gate !== 'prep') return APPROVE_TAG[r.gate];
      return ready?.ready ? 'ready to merge' : `can't merge: ${ready?.reason ?? 'no PR'}`;
  }
}

function toneOf(shownTurn: CardView['turn'], ready: ReturnType<typeof readyToMerge> | null, answerState: AnswerState | null): Tone {
  // While GitHub is still checking, the card is nobody's to act on yet.
  if (ready !== null && answerState === null) return ready.ready ? 'ready' : ready.waiting ? 'nobody' : 'blocked';
  return shownTurn;
}

/** An issue's page on GitHub. */
export function issueUrl(repo: string, n: number): string {
  return `https://github.com/${repo}/issues/${n}`;
}

/** The reasons a rebase onto the base branch would fix. */
const REBASE_FIXES: ReadonlySet<string> = new Set([REBASE_FIRST, CONFLICTS]);

/** Whether the card offers the rebase button. Not while an answer is on its way, but again once a session gave up on one. */
function rebaseOffer(ready: ReturnType<typeof readyToMerge> | null, pr: Facts | undefined, answerState: AnswerState | null): CardView['rebase'] {
  if (ready === null || ready.ready || !REBASE_FIXES.has(ready.reason)) return null;
  if (answerState !== null && answerState !== 'gave-up') return null;
  return { base: pr?.baseRef || 'main' };
}

interface Placed { card: CardView; section: 'waiting' | 'onClaude' | 'quiet'; activity: string }

function recordCard(r: WorkRecord, answers: AnswerRow[], factsOf: (n: number | null) => Facts | undefined, rex: RexState, now: Date): Placed | null {
  const number = recordNumber(r);
  const kind = r.pr !== null ? 'pr' : 'issue';
  const main = factsOf(number);
  if (main && !isOpen(main)) return null;
  const pr = r.pr !== null ? main : undefined;
  const issueNumber = r.issue ?? pr?.linkedIssue ?? null;
  const issue = r.issue !== null && r.pr === null ? main : factsOf(issueNumber);

  const prepDone = r.gate === 'prep' && r.state === 'handed-off';
  const ready = prepDone ? readyToMerge(r, pr) : null;
  const activity = newest([main?.lastActivityAt, r.writtenAt, r.confirmedAt].filter((t): t is string => t != null));
  const found = answerStateOf(r, answers, activity, now);
  const answerState = found?.state ?? null;
  const turn = turnOf(r.state);
  const silent = answerState === null && goneSilent(r, activity, now);
  // Once answered, the card is with Claude until the answer comes back to the owner, whatever the record's state says.
  const shownTurn = silent ? 'owner' : answerState === null ? turn : BACK_WITH_OWNER.has(answerState) ? 'owner' : 'claude';
  const gate = r.gate;
  const approvalGate = gate !== 'prep' && r.state === 'handed-off' && r.approved[gate] === undefined ? gate : null;
  const url = main?.url ?? (kind === 'pr' ? `https://github.com/${r.repo}/pull/${number}` : issueUrl(r.repo, number));
  // The Mac service stopped the session and handed the card back: paused as the session left it, or by giving up its claim.
  const stopped = r.stopHint !== null && (answerState === null ? r.state === 'paused' : answerState === 'gave-up' && found?.answer.giveUpHint === r.stopHint);

  const card: CardView = {
    key: itemKey(r.repo, number),
    repo: r.repo,
    number,
    title: main?.title ?? itemKey(r.repo, number),
    url,
    kind,
    version: r.version,
    boxes: boxesOf(r, answerState),
    tag: tagOf(r, ready, answerState, silent, stopped),
    tone: toneOf(shownTurn, ready, answerState),
    sessionGone: silent,
    turn: shownTurn,
    waitingSince: silent ? activity : (found?.since ?? r.turnSince),
    startedAt: r.startedAt,
    ask: r.ask,
    toTest: r.toTest,
    // The reason for the last move back matters only while a later gate is on hold.
    backReason: GATES.indexOf(r.gate) < GATES.indexOf(r.reached) ? r.backReason : null,
    // Every one of Claude's questions also offers "other: see note", last; an approval never does.
    questions: r.state === 'paused' || r.state === 'handed-off'
      ? r.questions.map((q) => ({ ...q, choices: [...q.choices.filter((c) => c !== OTHER_SEE_NOTE), OTHER_SEE_NOTE] }))
      : [],
    approval: approvalGate !== null ? { choices: [...APPROVAL_CHOICES[approvalGate]], defaultChoice: APPROVAL_CHOICES[approvalGate][0] } : null,
    noteLabel: prepDone ? NEEDS_CHANGES_PLACEHOLDER : NOTE_PLACEHOLDER,
    answerState,
    lastAnswer: found ? { at: found.answer.at, note: found.answer.note, choices: found.answer.choices, approval: found.answer.approval } : null,
    gaveUpHint: found?.state === 'gave-up' ? found.answer.giveUpHint : stopped ? r.stopHint : null,
    stuck: found?.stuck ?? null,
    rebase: rebaseOffer(ready, pr, answerState),
    rex: rexOffer(rex, r.repo, [r.pr, r.issue], now),
    links: {
      pr: r.pr !== null ? (pr?.url ?? url) : null,
      issue: issueNumber !== null ? (issue?.url ?? issueUrl(r.repo, issueNumber)) : null,
      preview: main?.previewUrl ?? null,
      merge: ready?.ready ? url : null,
    },
    screenshots: main?.screenshots ?? [],
    labels: labelChanges(main?.labels ?? [], wantedLabels({ gate: r.gate, turn, ready: ready?.ready === true })),
  };

  const section: Placed['section'] = shownTurn === 'owner' ? 'waiting' : shownTurn === 'nobody' ? 'quiet' : 'onClaude';
  return { card, section, activity };
}

function noRecordCard(f: Facts, rex: RexState, now: Date): Placed {
  return {
    card: {
      key: itemKey(f.repo, f.number), repo: f.repo, number: f.number, title: f.title, url: f.url, kind: f.kind,
      version: null, boxes: [], tag: NO_STATUS_TAG, tone: 'owner', sessionGone: false, turn: 'owner', waitingSince: null, startedAt: f.createdAt,
      ask: '', toTest: null, backReason: null, questions: [], approval: null, noteLabel: NOTE_PLACEHOLDER,
      answerState: null, lastAnswer: null, gaveUpHint: null, stuck: null, rebase: null, rex: rexOffer(rex, f.repo, [f.number], now),
      links: { pr: f.url, issue: f.linkedIssue !== null ? issueUrl(f.repo, f.linkedIssue) : null, preview: f.previewUrl, merge: null },
      screenshots: f.screenshots,
      // The board keeps labels only on items with a record.
      labels: { add: [], remove: [] },
    },
    section: 'waiting',
    activity: f.lastActivityAt,
  };
}

export function buildView(
  records: WorkRecord[], answers: AnswerRow[], facts: Facts[], errors: string[], now: Date, rex: RexState = { requests: [], repos: [] },
): BoardView {
  const byKey = new Map(facts.map((f) => [itemKey(f.repo, f.number), f]));
  const covered = new Set<string>();
  const placed: Placed[] = [];

  for (const r of records) {
    if (r.pr !== null) covered.add(itemKey(r.repo, r.pr));
    const mine = answers.filter((a) => a.workId === r.id);
    const p = recordCard(r, mine, (n) => (n === null ? undefined : byKey.get(itemKey(r.repo, n))), rex, now);
    if (p) placed.push(p);
  }
  for (const f of facts) {
    if (f.kind === 'pr' && isOpen(f) && !covered.has(itemKey(f.repo, f.number))) placed.push(noRecordCard(f, rex, now));
  }

  const byActivity = (a: Placed, b: Placed) => time(b.activity) - time(a.activity) || a.card.key.localeCompare(b.card.key);
  const waiting = placed.filter((p) => p.section === 'waiting').sort((a, b) => {
    const x = a.card.waitingSince;
    const y = b.card.waitingSince;
    if (x !== y) {
      if (x === null) return 1;
      if (y === null) return -1;
      const d = time(x) - time(y);
      if (d !== 0) return d;
    }
    return a.card.key.localeCompare(b.card.key);
  });
  const everything = [...placed].sort((a, b) => time(b.card.startedAt) - time(a.card.startedAt) || a.card.key.localeCompare(b.card.key));

  return {
    waiting: waiting.map((p) => p.card),
    onClaude: placed.filter((p) => p.section === 'onClaude').sort(byActivity).map((p) => p.card),
    quiet: placed.filter((p) => p.section === 'quiet').sort(byActivity).map((p) => p.card),
    everything: everything.map((p) => p.card),
    errors,
    generatedAt: now.toISOString(),
  };
}
