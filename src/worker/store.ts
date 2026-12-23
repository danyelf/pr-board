// The board's database: each piece of work, the answers sent to it, and a log of every change.
// Every write is one `db.batch`, which D1 runs as a single transaction. Statements in a batch can't read each
// other's results from JavaScript, so a statement that must depend on an earlier one asks the database itself
// (a `WHERE EXISTS` over what the earlier statement wrote).
import type { HistorySource } from '../shared/history.ts';
import { GAVE_UP_ASK, SERVICE_WORKING_ASK, START_AGAIN_ASK, STOPPED_ASK, WORKING_ASK } from '../shared/names.ts';
import {
  APPROVAL_CHOICES, Refused, applySet, checkAnswer, itemKey, movesBack, turnOf, type Actor, type AnswerInput, type AnswerRow, type Found, type RecordFields, type State,
  type Stamp, type StatusInput, type WorkRecord,
} from '../shared/work.ts';

/** The part of D1Database the store uses. */
export interface Db {
  prepare(sql: string): Stmt;
  batch(stmts: Stmt[]): Promise<unknown[]>;
}
export interface Stmt {
  bind(...v: unknown[]): Stmt;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}

export interface ItemRef {
  repo: string;
  n: number;
}

interface WorkRow {
  id: number;
  repo: string;
  issue: number | null;
  pr: number | null;
  has_design: number;
  gate: WorkRecord['gate'];
  state: State;
  reached: WorkRecord['reached'];
  ask: string;
  questions: string;
  to_test: string | null;
  back_reason: string | null;
  approved: string;
  rounds: string;
  prep_sha: string | null;
  version: number;
  turn_since: string;
  written_at: string;
  confirmed_at: string | null;
  started_at: string;
  ended_at: string | null;
  ended_how: WorkRecord['endedHow'];
  stop_hint: string | null;
}

interface AnswerDbRow {
  id: number;
  work_id: number;
  version: number;
  at: string;
  choices: string;
  approval: string | null;
  note: string;
  claimed_at: string | null;
  claimed_by: AnswerRow['claimedBy'];
  claimed_at_version: number | null;
  state_before: State | null;
  ask_before: string | null;
  turn_since_before: string | null;
  gave_up_at: string | null;
  give_up_hint: string | null;
  released_at: string | null;
  rebase: number;
}

type Written = { results: { id: number }[] };

function toRecord(r: WorkRow): WorkRecord {
  return {
    id: r.id, repo: r.repo, issue: r.issue, pr: r.pr, hasDesign: r.has_design === 1, gate: r.gate, state: r.state, reached: r.reached,
    ask: r.ask, questions: JSON.parse(r.questions), toTest: r.to_test, backReason: r.back_reason, approved: JSON.parse(r.approved),
    rounds: JSON.parse(r.rounds), prepSha: r.prep_sha, version: r.version, turnSince: r.turn_since, writtenAt: r.written_at,
    confirmedAt: r.confirmed_at, startedAt: r.started_at, endedAt: r.ended_at, endedHow: r.ended_how, stopHint: r.stop_hint,
  };
}

function toAnswer(r: AnswerDbRow): AnswerRow {
  return {
    id: r.id, workId: r.work_id, version: r.version, at: r.at, choices: JSON.parse(r.choices), approval: r.approval, note: r.note,
    claimedAt: r.claimed_at, claimedBy: r.claimed_by, stateBefore: r.state_before, gaveUpAt: r.gave_up_at,
    giveUpHint: r.give_up_hint, releasedAt: r.released_at, rebase: r.rebase === 1,
  };
}

async function recordById(db: Db, id: number): Promise<WorkRecord> {
  const row = await db.prepare('SELECT * FROM work WHERE id = ?').bind(id).first<WorkRow>();
  if (!row) throw new Refused('That work is not on the board');
  return toRecord(row);
}

/** "?,?,?": one SQL placeholder for each of n values. */
function placeholders(n: number): string {
  return Array<string>(n).fill('?').join(',');
}

async function answersByIds(db: Db, ids: number[]): Promise<AnswerRow[]> {
  if (ids.length === 0) return [];
  const { results } = await db.prepare(`SELECT * FROM answer WHERE id IN (${placeholders(ids.length)}) ORDER BY id`).bind(...ids).all<AnswerDbRow>();
  return results.map(toAnswer);
}

/** Pairs each answer with its record, for the answers of open work only. */
async function withRecords(db: Db, answers: AnswerRow[]): Promise<Found[]> {
  const out: Found[] = [];
  for (const workId of [...new Set(answers.map((a) => a.workId))]) {
    out.push({ record: await recordById(db, workId), answers: answers.filter((a) => a.workId === workId) });
  }
  return out;
}

function logStmt(db: Db, workId: number | 'last', at: string, actor: Actor, change: unknown, guardSql: string, guardParams: unknown[]): Stmt {
  const id = workId === 'last' ? 'last_insert_rowid()' : '?';
  const params = workId === 'last' ? [] : [workId];
  return db
    .prepare(`INSERT INTO log (work_id, at, actor, change) SELECT ${id}, ?, ?, ? WHERE ${guardSql}`)
    .bind(...params, at, actor, JSON.stringify(change), ...guardParams);
}

const STILL_OPEN_AT = 'EXISTS (SELECT 1 FROM work WHERE id = ? AND version = ? AND ended_at IS NULL)';

async function findOpen(db: Db, column: 'pr' | 'issue', repo: string, n: number, withoutPr = false): Promise<WorkRecord | null> {
  const row = await db
    .prepare(`SELECT * FROM work WHERE repo = ? AND ${column} = ? AND ended_at IS NULL${withoutPr ? ' AND pr IS NULL' : ''}`)
    .bind(repo, n)
    .first<WorkRow>();
  return row ? toRecord(row) : null;
}

/**
 * The record of the PR a new one replaces: its open record, or else its newest record if that ended because the PR
 * was closed without merging. Claude often closes the old PR before writing the new one's first status, and the board
 * may end the record in between; the new PR takes it over and reopens it, approvals and all.
 */
async function findReplaced(db: Db, repo: string, n: number): Promise<WorkRecord | null> {
  const open = await findOpen(db, 'pr', repo, n);
  if (open) return open;
  const row = await db.prepare('SELECT * FROM work WHERE repo = ? AND pr = ? ORDER BY id DESC LIMIT 1').bind(repo, n).first<WorkRow>();
  return row && row.ended_how === 'closed' ? toRecord(row) : null;
}

/** The open record for a PR or issue number. A PR and an issue never share a number, so one lookup serves both. */
export async function findWork(db: Db, ref: ItemRef): Promise<WorkRecord | null> {
  const row = await db
    .prepare('SELECT * FROM work WHERE repo = ? AND (pr = ? OR issue = ?) AND ended_at IS NULL')
    .bind(ref.repo, ref.n, ref.n)
    .first<WorkRow>();
  return row ? toRecord(row) : null;
}

function insertRecord(db: Db, repo: string, issue: number | null, pr: number | null, f: RecordFields, startedAt: string): Stmt {
  return db
    .prepare(
      `INSERT INTO work (repo, issue, pr, has_design, gate, state, reached, ask, questions, to_test, back_reason, approved, rounds,
        prep_sha, version, turn_since, written_at, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(
      repo, issue, pr, f.hasDesign ? 1 : 0, f.gate, f.state, f.reached, f.ask, JSON.stringify(f.questions), f.toTest, f.backReason,
      JSON.stringify(f.approved), JSON.stringify(f.rounds), f.prepSha, f.version, f.turnSince, f.writtenAt, startedAt,
    );
}

const summary = (r: Stamp): Stamp => ({ gate: r.gate, state: r.state, version: r.version });

/** A picked-up issue is done once a status names it: its record's card takes over from the pick-up's. */
function pickupStarted(db: Db, repo: string, issue: number | null, now: string): Stmt[] {
  // Only once the record really holds the issue, so a write refused for a conflict leaves the pick-up alone.
  return issue === null ? [] : [
    db
      .prepare('UPDATE pickup SET done_at = ? WHERE repo = ? AND issue = ? AND done_at IS NULL AND EXISTS (SELECT 1 FROM work WHERE repo = ? AND issue = ? AND ended_at IS NULL AND written_at = ?)')
      .bind(now, repo, issue, repo, issue, now),
  ];
}

/**
 * Writes a new status. The record it belongs to is found by the item's own number; failing that, by the PR it
 * replaces; failing that, by the issue it names (which attaches a new PR to the issue's record).
 */
export async function setStatus(
  db: Db,
  ref: ItemRef,
  input: StatusInput,
  now: string,
): Promise<{ record: WorkRecord; handedOver: boolean }> {
  const prev =
    (await findWork(db, ref)) ??
    (input.replaces !== null ? await findReplaced(db, ref.repo, input.replaces) : null) ??
    // An issue's record takes a PR only while it has none. Otherwise this PR (a split, say) gets a record of its own.
    (input.issue !== null ? await findOpen(db, 'issue', ref.repo, input.issue, true) : null);
  const f = applySet(prev, input, now);
  const handedOver = turnOf(f.state) === 'owner' && (prev === null || turnOf(prev.state) !== 'owner');
  // The issue can sit on one open record only; a PR that names an issue another record already holds goes without it.
  const issueFree =
    input.issue !== null && input.issue !== prev?.issue && (await findOpen(db, 'issue', ref.repo, input.issue)) === null ? input.issue : null;

  if (prev === null) {
    const issue = input.isPr ? issueFree : ref.n;
    const pr = input.isPr ? ref.n : null;
    const results = (await db.batch([
      insertRecord(db, ref.repo, issue, pr, f, now),
      logStmt(db, 'last', now, 'status', { from: null, to: summary(f), ask: f.ask, questions: f.questions, toTest: f.toTest, issue, pr }, '1', []),
      ...pickupStarted(db, ref.repo, issue, now),
    ])) as Written[];
    return { record: await recordById(db, results[0]!.results[0]!.id), handedOver };
  }

  // A closed record taken over by --replaces is reopened. While it was closed another record may have taken its issue.
  const reopens = prev.endedAt !== null;
  const prevIssue = reopens && prev.issue !== null && (await findOpen(db, 'issue', ref.repo, prev.issue)) !== null ? null : prev.issue;
  const issue = input.isPr ? (issueFree ?? prevIssue) : ref.n;
  const pr = input.isPr ? ref.n : prev.pr;
  const results = (await db.batch([
    // The approvals are compared too: an approval leaves the version alone, and this write must not wipe one out.
    db
      .prepare(
        `UPDATE work SET issue = ?, pr = ?, has_design = ?, gate = ?, state = ?, reached = ?, ask = ?, questions = ?, to_test = ?,
          back_reason = ?, approved = ?, rounds = ?, prep_sha = ?, version = ?, turn_since = ?, written_at = ?, ended_at = NULL, ended_how = NULL,
          stop_hint = NULL
         WHERE id = ? AND version = ? AND json(approved) = json(?) AND ${reopens ? "ended_how = 'closed'" : 'ended_at IS NULL'} RETURNING id`,
      )
      .bind(
        issue, pr, f.hasDesign ? 1 : 0, f.gate, f.state, f.reached, f.ask, JSON.stringify(f.questions), f.toTest, f.backReason,
        JSON.stringify(f.approved), JSON.stringify(f.rounds), f.prepSha, f.version, f.turnSince, f.writtenAt, prev.id, prev.version,
        JSON.stringify(prev.approved),
      ),
    logStmt(db, prev.id, now, 'status', { from: summary(prev), to: summary(f), ask: f.ask, questions: f.questions, toTest: f.toTest, backReason: movesBack(prev, f.gate) ? f.backReason : null, issue, pr, replaces: input.replaces, ...(reopens ? { reopened: true } : {}) }, STILL_OPEN_AT, [prev.id, f.version]),
    ...pickupStarted(db, ref.repo, issue, now),
  ])) as Written[];
  if (results[0]!.results.length === 0) throw new Refused('This work changed while the status was being written. Try again.');
  return { record: await recordById(db, prev.id), handedOver };
}

/** Records that Claude looked at the item and the status is still right. */
export async function confirm(db: Db, ref: ItemRef, now: string): Promise<WorkRecord> {
  const r = await findWork(db, ref);
  if (!r) throw new Refused(`${itemKey(ref.repo, ref.n)} has no status on the board. Run pr-status set first.`);
  await db.batch([
    db.prepare('UPDATE work SET confirmed_at = ? WHERE id = ? AND ended_at IS NULL').bind(now, r.id),
    logStmt(db, r.id, now, 'status', { confirmed: true, version: r.version }, STILL_OPEN_AT, [r.id, r.version]),
  ]);
  return recordById(db, r.id);
}

/**
 * Stores an answer from the owner. A version takes one answer with choices or an approval; notes alone are always kept.
 * An answer a session gave up on doesn't count, so the owner can answer again after a give-up.
 * The checks run inside the insert, so two sends at once can't both land.
 */
export async function addAnswer(db: Db, ref: ItemRef, a: AnswerInput, now: string): Promise<AnswerRow> {
  const r = await findWork(db, ref);
  if (!r) throw new Refused(`${itemKey(ref.repo, ref.n)} is not open on the board`);
  const refusal = checkAnswer(r, a);
  if (refusal) throw new Refused(refusal);

  const takesTheAnswer = Object.keys(a.choices).length > 0 || a.approval !== null;
  const noOtherAnswer = takesTheAnswer
    ? " AND NOT EXISTS (SELECT 1 FROM answer WHERE work_id = ? AND version = ? AND gave_up_at IS NULL AND (approval IS NOT NULL OR choices <> '{}'))"
    : '';
  // One rebase request per version is enough; a second press while the first waits or runs would start a second session.
  const noOtherRebase = a.rebase ? ' AND NOT EXISTS (SELECT 1 FROM answer WHERE work_id = ? AND version = ? AND gave_up_at IS NULL AND rebase = 1)' : '';
  const insert = db
    .prepare(
      `INSERT INTO answer (work_id, version, at, choices, approval, note, rebase)
       SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${STILL_OPEN_AT}${noOtherAnswer}${noOtherRebase} RETURNING id`,
    )
    .bind(
      r.id, a.version, now, JSON.stringify(a.choices), a.approval, a.note, a.rebase ? 1 : 0, r.id, a.version,
      ...(takesTheAnswer ? [r.id, a.version] : []), ...(a.rebase ? [r.id, a.version] : []),
    );

  const stored = 'EXISTS (SELECT 1 FROM answer WHERE work_id = ? AND version = ? AND at = ? AND IFNULL(approval, \'\') = ? AND note = ?)';
  const storedParams = [r.id, a.version, now, a.approval ?? '', a.note];
  const stmts = [insert];
  const approves = r.gate !== 'prep' && a.approval !== null && a.approval === APPROVAL_CHOICES[r.gate][0];
  if (approves) {
    stmts.push(
      db
        .prepare(`UPDATE work SET approved = json_set(approved, '$.' || ?, ?) WHERE id = ? AND version = ? AND ${stored}`)
        .bind(r.gate, now, r.id, a.version, ...storedParams),
    );
  }
  stmts.push(logStmt(db, r.id, now, 'answer', { version: a.version, choices: a.choices, approval: a.approval, hasNote: a.note !== '', ...(a.rebase ? { rebase: true } : {}) }, stored, storedParams));

  const results = (await db.batch(stmts)) as Written[];
  const id = results[0]!.results[0]?.id;
  if (id === undefined) {
    const now2 = await findWork(db, ref);
    throw new Refused(
      now2 && now2.version === a.version
        ? 'This already has an answer. Reload the card to see it.'
        : 'This changed since you opened it. Reload the card and answer again.',
    );
  }
  return (await answersByIds(db, [id]))[0]!;
}

/**
 * Answers nobody has claimed, to any version. A choice or approval can only be stored against the version it answers,
 * but a note can arrive late; an unclaimed answer to an older version is a note Claude hasn't seen.
 */
async function waiting(db: Db, r: WorkRecord): Promise<AnswerRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM answer WHERE work_id = ? AND claimed_at IS NULL ORDER BY id')
    .bind(r.id)
    .all<AnswerDbRow>();
  return results.map(toAnswer);
}

export async function unclaimedAnswers(db: Db, refs: ItemRef[]): Promise<Found[]> {
  const out: Found[] = [];
  const seen = new Set<number>();
  for (const ref of refs) {
    const record = await findWork(db, ref);
    if (!record || seen.has(record.id)) continue;
    seen.add(record.id);
    const answers = await waiting(db, record);
    if (answers.length > 0) out.push({ record, answers });
  }
  return out;
}

/** SQLite keeps a CROSS JOIN in the order written. With a plain JOIN it reads every answer ever given, ended work's too. */
const OPEN_WORK_ANSWERS = 'SELECT a.* FROM work w CROSS JOIN answer a ON a.work_id = w.id WHERE w.ended_at IS NULL';

/**
 * For the Mac service. Records in the working state are left out, whether a claim set it or a session wrote it, so the
 * service never starts a second session beside one that is working. A note to such a record waits for that session's watcher.
 * A rebase request to the current status doesn't wait out the grace period: it comes once prep is handed off, where no chat
 * session is watching.
 */
export async function unclaimedOlderThan(db: Db, before: string): Promise<Found[]> {
  const { results } = await db
    .prepare(
      `${OPEN_WORK_ANSWERS} AND a.claimed_at IS NULL AND (a.at < ? OR (a.rebase = 1 AND a.version = w.version)) AND w.state <> 'working'
       ORDER BY a.id`,
    )
    .bind(before)
    .all<AnswerDbRow>();
  return withRecords(db, results.map(toAnswer));
}

/**
 * Claims every waiting answer of a record and sets the record to working, in one batch. The answers update
 * only takes answers nobody has claimed, and the record update only runs if this call's claim is there to find,
 * so a second claim changes nothing. The claim leaves the version alone. It takes the answers of every version.
 * A claim that lands on a record already working (a late note) marks the answers and leaves the record as it is;
 * its "before" values come from the record's live claim if there is one, since that claim saw the record first.
 */
export async function claim(db: Db, ref: ItemRef, by: 'session' | 'service', now: string): Promise<Found> {
  const r = await findWork(db, ref);
  if (!r) throw new Refused(`${itemKey(ref.repo, ref.n)} is not open on the board`);
  const mine = 'EXISTS (SELECT 1 FROM answer WHERE work_id = ? AND claimed_at = ? AND claimed_by = ?)';
  const liveClaim = (column: string) =>
    `(SELECT l.${column} FROM answer l WHERE l.work_id = ? AND l.claimed_at_version = (SELECT version FROM work WHERE id = ?)
       AND l.claimed_at IS NOT NULL AND l.gave_up_at IS NULL AND l.state_before IS NOT NULL ORDER BY l.claimed_at, l.id LIMIT 1)`;
  const results = (await db.batch([
    db
      .prepare(
        `UPDATE answer SET claimed_at = ?, claimed_by = ?, claimed_at_version = (SELECT version FROM work WHERE id = ?),
           state_before = COALESCE(${liveClaim('state_before')}, (SELECT state FROM work WHERE id = ?)),
           ask_before = COALESCE(${liveClaim('ask_before')}, (SELECT ask FROM work WHERE id = ?)),
           turn_since_before = COALESCE(${liveClaim('turn_since_before')}, (SELECT turn_since FROM work WHERE id = ?))
         WHERE work_id = ? AND claimed_at IS NULL RETURNING id`,
      )
      .bind(now, by, ...Array<number>(11).fill(r.id)),
    db
      .prepare(`UPDATE work SET state = 'working', ask = ?, turn_since = ? WHERE id = ? AND state <> 'working' AND ${mine}`)
      .bind(by === 'service' ? SERVICE_WORKING_ASK : WORKING_ASK, now, r.id, r.id, now, by),
    logStmt(db, r.id, now, 'claim', { by, version: r.version }, mine, [r.id, now, by]),
  ])) as Written[];
  return { record: await recordById(db, r.id), answers: await answersByIds(db, results[0]!.results.map((x) => x.id)) };
}

/** What a set of claimed answers was claimed from. The earliest claim saw the record as it was before any claim. */
async function claimedFrom(db: Db, answerIds: number[]): Promise<AnswerDbRow | null> {
  if (answerIds.length === 0) return null;
  return db
    .prepare(`SELECT * FROM answer WHERE id IN (${placeholders(answerIds.length)}) AND claimed_at IS NOT NULL AND gave_up_at IS NULL ORDER BY claimed_at, id LIMIT 1`)
    .bind(...answerIds)
    .first<AnswerDbRow>();
}

/**
 * Puts the record back as it was before the claim, or hands it to the owner: it sets the state, the ask and the turn time,
 * but only while no claim other than these answers is still live, so a late note's claim leaves the first claim's work alone.
 * A `stopHint` (a string, or null to clear it) replaces the record's; left out, the record keeps its own.
 */
function putRecordBack(db: Db, first: AnswerDbRow, answerIds: number[], state: State, ask: string, turnSince: string | null, stopHint?: string | null): Stmt {
  const claimedVersion = first.claimed_at_version ?? first.version;
  const setHint = stopHint === undefined ? [] : [stopHint];
  return db
    .prepare(
      `UPDATE work SET state = ?, ask = ?, turn_since = ?${stopHint === undefined ? '' : ', stop_hint = ?'}
       WHERE id = ? AND version = ? AND state = 'working' AND ended_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM answer WHERE work_id = ? AND claimed_at_version = ? AND claimed_at IS NOT NULL AND gave_up_at IS NULL
           AND id NOT IN (${placeholders(answerIds.length)}))`,
    )
    .bind(state, ask, turnSince, ...setHint, first.work_id, claimedVersion, first.work_id, claimedVersion, ...answerIds);
}

/** The columns an answer's claim set, cleared so the answer waits again. */
const CLEAR_CLAIM = 'claimed_at = NULL, claimed_by = NULL, claimed_at_version = NULL, state_before = NULL, ask_before = NULL, turn_since_before = NULL';

/** Handing answers back to the owner never writes "working" next to an ask that says the session is gone. */
function handBackState(first: AnswerDbRow): State {
  return first.state_before === 'paused' || first.state_before === 'handed-off' ? first.state_before : 'paused';
}

/** The session failed to start: the answers go back to waiting, and the record to what it was before the claim. */
export async function unclaim(db: Db, answerIds: number[]): Promise<void> {
  const first = await claimedFrom(db, answerIds);
  if (!first || first.state_before === null || first.ask_before === null) return;
  await db.batch([
    putRecordBack(db, first, answerIds, first.state_before, first.ask_before, first.turn_since_before),
    db
      .prepare(
        `UPDATE answer SET ${CLEAR_CLAIM}
         WHERE id IN (${placeholders(answerIds.length)}) AND claimed_at IS NOT NULL AND gave_up_at IS NULL`,
      )
      .bind(...answerIds),
    // Putting answers back has no time of its own to pass in, so the log takes the database's clock.
    db
      .prepare("INSERT INTO log (work_id, at, actor, change) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'service', ?)")
      .bind(first.work_id, JSON.stringify({ unclaimed: answerIds })),
  ]);
}

/**
 * The session ended without writing a new status: the record goes back to the owner. The hint where to look is kept on
 * the answers, and the record's how-to-test is left as it was.
 */
export async function giveUp(db: Db, answerIds: number[], hint: string, now: string): Promise<void> {
  const first = await claimedFrom(db, answerIds);
  if (!first || first.state_before === null) return;
  await db.batch(giveUpStmts(db, first, answerIds, hint, GAVE_UP_ASK, now));
}

function giveUpStmts(db: Db, first: AnswerDbRow, answerIds: number[], hint: string, ask: string, now: string, stopped = false): Stmt[] {
  const gaveUp = 'EXISTS (SELECT 1 FROM answer WHERE id = ? AND gave_up_at = ?)';
  return [
    putRecordBack(db, first, answerIds, handBackState(first), ask, now, stopped ? hint : null),
    db
      .prepare(`UPDATE answer SET gave_up_at = ?, give_up_hint = ? WHERE id IN (${placeholders(answerIds.length)}) AND claimed_at IS NOT NULL AND gave_up_at IS NULL`)
      .bind(now, hint, ...answerIds),
    logStmt(db, first.work_id, now, 'service', { gaveUp: answerIds, hint, ...(stopped ? { stopped: true } : {}) }, gaveUp, [first.id, now]),
  ];
}

/**
 * The Mac service stopped a session that was working on the item. A record still working goes back to the owner with
 * the hint kept on it: if the service's own claim on its answers is live, by giving those answers up; otherwise paused,
 * as the session left it. A record the session had already handed on is left alone. True when it handed the record back.
 */
export async function sessionStopped(db: Db, ref: ItemRef, hint: string, now: string): Promise<boolean> {
  const r = await findWork(db, ref);
  if (!r || r.state !== 'working') return false;
  const { results } = await db
    .prepare(`SELECT id FROM answer WHERE work_id = ? AND claimed_by = 'service' AND claimed_at_version = ? AND claimed_at IS NOT NULL AND gave_up_at IS NULL ORDER BY id`)
    .bind(r.id, r.version)
    .all<{ id: number }>();
  const answerIds = results.map((a) => a.id);
  const first = await claimedFrom(db, answerIds);
  if (first && first.state_before !== null) {
    await db.batch(giveUpStmts(db, first, answerIds, hint, STOPPED_ASK, now, true));
  } else {
    const handedBack = "EXISTS (SELECT 1 FROM work WHERE id = ? AND state = 'paused' AND ask = ? AND turn_since = ?)";
    await db.batch([
      db
        .prepare("UPDATE work SET state = 'paused', ask = ?, turn_since = ?, stop_hint = ? WHERE id = ? AND version = ? AND state = 'working' AND ended_at IS NULL")
        .bind(STOPPED_ASK, now, hint, r.id, r.version),
      logStmt(db, r.id, now, 'service', { stopped: true, hint }, handedBack, [r.id, STOPPED_ASK, now]),
    ]);
  }
  const after = await recordById(db, r.id);
  return after.state !== 'working';
}

/**
 * The owner frees the answers a silent session claimed, so the Mac service picks them up like any unclaimed answer.
 * The record is handed back as a give-up hands it back. It refuses once the version the owner saw is gone.
 */
export async function startAgain(db: Db, ref: ItemRef, version: number, now: string): Promise<void> {
  const changed = 'This changed since you opened it. Reload the card.';
  const r = await findWork(db, ref);
  if (!r || r.version !== version || r.state !== 'working') throw new Refused(changed);
  const { results } = await db
    .prepare(
      `SELECT * FROM answer WHERE work_id = ? AND claimed_by = 'session' AND claimed_at_version = ? AND claimed_at IS NOT NULL AND gave_up_at IS NULL ORDER BY id`,
    )
    .bind(r.id, r.version)
    .all<AnswerDbRow>();
  const answerIds = results.map((a) => a.id);
  const first = await claimedFrom(db, answerIds);
  if (!first || first.state_before === null) throw new Refused(changed);
  const handBackTo = handBackState(first);
  // The answers are freed only if the record was handed back just now, so a status written meanwhile leaves them claimed.
  const handedBack = 'EXISTS (SELECT 1 FROM work WHERE id = ? AND version = ? AND state = ? AND ask = ? AND turn_since = ?)';
  const handedBackParams = [r.id, r.version, handBackTo, START_AGAIN_ASK, now];
  const batch = (await db.batch([
    putRecordBack(db, first, answerIds, handBackTo, START_AGAIN_ASK, now, null),
    db
      .prepare(
        `UPDATE answer SET ${CLEAR_CLAIM}, released_at = ?
         WHERE id IN (${placeholders(answerIds.length)}) AND claimed_at IS NOT NULL AND gave_up_at IS NULL AND ${handedBack} RETURNING id`,
      )
      .bind(now, ...answerIds, ...handedBackParams),
    logStmt(db, r.id, now, 'start-again', { released: answerIds, version: r.version }, handedBack, handedBackParams),
  ])) as Written[];
  if (batch[1]!.results.length === 0) throw new Refused(changed);
}

/** Answers claimed by the service that it hasn't given up on, while the record is still at the version it had when they were claimed. */
export async function serviceClaims(db: Db): Promise<Found[]> {
  const { results } = await db
    .prepare(`${OPEN_WORK_ANSWERS} AND a.claimed_at_version = w.version AND a.claimed_by = 'service' AND a.gave_up_at IS NULL ORDER BY a.id`)
    .all<AnswerDbRow>();
  return withRecords(db, results.map(toAnswer));
}

/** The answers the board shows for open work: every answer to the record's current version, and the newest one a session gave up on. */
const SHOWN_ANSWERS = `${OPEN_WORK_ANSWERS} AND (a.version = w.version OR a.id = (
    SELECT g.id FROM answer g WHERE g.work_id = a.work_id AND g.gave_up_at IS NOT NULL ORDER BY g.gave_up_at DESC, g.id DESC LIMIT 1))`;

/** Every open record and the answers the board shows for it. */
export async function openWork(db: Db): Promise<{ records: WorkRecord[]; answers: AnswerRow[] }> {
  const records = (await db.prepare('SELECT * FROM work WHERE ended_at IS NULL ORDER BY id').all<WorkRow>()).results.map(toRecord);
  const { results } = await db.prepare(`${SHOWN_ANSWERS} ORDER BY a.id`).all<AnswerDbRow>();
  return { records, answers: results.map(toAnswer) };
}

/** The answers the board shows for one open record. */
export async function answersFor(db: Db, workId: number): Promise<AnswerRow[]> {
  const { results } = await db.prepare(`${SHOWN_ANSWERS} AND a.work_id = ? ORDER BY a.id`).bind(workId).all<AnswerDbRow>();
  return results.map(toAnswer);
}

/** Closes a record. The log says which gate it was in. */
export async function endWork(db: Db, workId: number, how: 'merged' | 'closed', now: string): Promise<void> {
  await db.batch([
    db.prepare('UPDATE work SET ended_at = ?, ended_how = ? WHERE id = ? AND ended_at IS NULL').bind(now, how, workId),
    db
      .prepare(
        `INSERT INTO log (work_id, at, actor, change)
         SELECT id, ?, 'service', json_object('ended', ?, 'gate', gate, 'state', state) FROM work WHERE id = ? AND ended_at = ?`,
      )
      .bind(now, how, workId, now),
  ]);
}

/** Brings in a piece of work that already exists outside the board. It refuses when the board already has it. */
export async function importWork(
  db: Db,
  ref: ItemRef,
  r: Omit<WorkRecord, 'id' | 'repo' | 'version' | 'endedAt' | 'endedHow' | 'confirmedAt' | 'stopHint'>,
  now: string,
): Promise<WorkRecord> {
  if (await findWork(db, ref)) throw new Refused(`${itemKey(ref.repo, ref.n)} already has a record on the board`);
  const results = (await db.batch([
    insertRecord(db, ref.repo, r.issue, r.pr, { ...r, version: 1 }, r.startedAt),
    logStmt(db, 'last', now, 'switch-over', { imported: summary({ ...r, version: 1 }), ask: r.ask, questions: r.questions, toTest: r.toTest, backReason: r.backReason }, '1', []),
  ])) as Written[];
  return recordById(db, results[0]!.results[0]!.id);
}

/** One record with all its log rows and all its answers. */
async function sourceOf(db: Db, row: WorkRow): Promise<HistorySource> {
  const log = (await db.prepare('SELECT at, actor, change FROM log WHERE work_id = ? ORDER BY id').bind(row.id).all<{ at: string; actor: Actor; change: string }>()).results;
  const answers = (await db.prepare('SELECT * FROM answer WHERE work_id = ? ORDER BY id').bind(row.id).all<AnswerDbRow>()).results;
  return {
    record: toRecord(row),
    log: log.map((l) => ({ at: l.at, actor: l.actor, change: JSON.parse(l.change) })),
    answers: answers.map(toAnswer),
  };
}

/** Every record of a PR or issue, open or ended, newest first, each with all its log rows and all its answers. */
export async function historyFor(db: Db, ref: ItemRef): Promise<HistorySource[]> {
  // A replacing PR rewrites the record's pr, and a reopened record can lose its issue, so a record is also found by
  // a number its status log once named.
  const rows = (await db.prepare(
    `SELECT * FROM work WHERE repo = ? AND (pr = ? OR issue = ? OR id IN (
       SELECT work_id FROM log WHERE json_extract(change, '$.pr') = ? OR json_extract(change, '$.issue') = ? OR json_extract(change, '$.replaces') = ?
     )) ORDER BY id DESC`,
  ).bind(ref.repo, ref.n, ref.n, ref.n, ref.n, ref.n).all<WorkRow>()).results;
  const out: HistorySource[] = [];
  for (const row of rows) out.push(await sourceOf(db, row));
  return out;
}

/** One record's history, by its id; null when there is no such record. */
export async function historyOfRecord(db: Db, workId: number): Promise<HistorySource | null> {
  const row = await db.prepare('SELECT * FROM work WHERE id = ?').bind(workId).first<WorkRow>();
  return row ? sourceOf(db, row) : null;
}

export interface CommentDue {
  id: number;
  repo: string;
  number: number;
  /** The comment already posted for an earlier end; null when none was posted. */
  commentId: number | null;
  /** The item that comment is on, which differs from `number` once a replacing PR took the record over. */
  commentNumber: number | null;
  endedAt: string;
  /** Why the last try to post or edit failed, if it did. */
  error: string | null;
}

/**
 * Ended records whose closing comment doesn't cover their end yet: never posted, or posted before the record was
 * reopened and ended again. Only records that ended since the board began keeping history get one.
 */
export async function commentsDue(db: Db): Promise<CommentDue[]> {
  const { results } = await db
    .prepare(
      `SELECT id, repo, COALESCE(pr, issue) AS number, comment_id, comment_number, ended_at, comment_error FROM work
       WHERE ended_at >= (SELECT at FROM history_start) AND (comment_ended_at IS NULL OR comment_ended_at <> ended_at) ORDER BY id`,
    )
    .all<{ id: number; repo: string; number: number; comment_id: number | null; comment_number: number | null; ended_at: string; comment_error: string | null }>();
  return results.map((r) => ({
    id: r.id, repo: r.repo, number: r.number, commentId: r.comment_id, commentNumber: r.comment_number, endedAt: r.ended_at, error: r.comment_error,
  }));
}

/**
 * Claims the closing comment of a record, so two board loads at once can't both post it. A claim older than
 * `staleBefore` belongs to a load that never finished, and can be taken over. True when this call took the claim.
 */
export async function claimComment(db: Db, workId: number, endedAt: string, now: string, staleBefore: string): Promise<boolean> {
  const results = (await db.batch([
    db
      .prepare('UPDATE work SET comment_claimed_at = ? WHERE id = ? AND ended_at = ? AND (comment_claimed_at IS NULL OR comment_claimed_at < ?) RETURNING id')
      .bind(now, workId, endedAt, staleBefore),
  ])) as Written[];
  return results[0]!.results.length > 0;
}

/**
 * The comment was posted or edited and now covers the record's end at `endedAt`: saves where it is, clears any error
 * and releases the claim. Only while the claim taken at `claimedAt` is still this load's.
 */
export async function commentDone(
  db: Db, workId: number, claimedAt: string, done: { commentId: number; number: number; endedAt: string },
): Promise<void> {
  await db.batch([
    db
      .prepare(
        `UPDATE work SET comment_id = ?, comment_number = ?, comment_ended_at = ?, comment_error = NULL, comment_claimed_at = NULL
         WHERE id = ? AND comment_claimed_at = ?`,
      )
      .bind(done.commentId, done.number, done.endedAt, workId, claimedAt),
  ]);
}

/**
 * GitHub will never take the comment (a locked conversation, an archived repo, an item gone): counts the end as
 * covered, so it isn't tried again or shown. Only while the claim taken at `claimedAt` is still this load's.
 */
export async function commentGaveUp(db: Db, workId: number, claimedAt: string, endedAt: string): Promise<void> {
  await db.batch([
    db
      .prepare('UPDATE work SET comment_ended_at = ?, comment_error = NULL, comment_claimed_at = NULL WHERE id = ? AND comment_claimed_at = ?')
      .bind(endedAt, workId, claimedAt),
  ]);
}

/**
 * The post or edit failed: saves why, and keeps the claim, so it is tried again only once the claim is stale.
 * Only while the claim taken at `claimedAt` is still this load's.
 */
export async function commentFailed(db: Db, workId: number, claimedAt: string, error: string): Promise<void> {
  await db.batch([db.prepare('UPDATE work SET comment_error = ? WHERE id = ? AND comment_claimed_at = ?').bind(error, workId, claimedAt)]);
}
