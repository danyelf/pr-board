// The board's interface: the page (the owner) reads the board and sends answers; Claude's tools on the Mac
// (the service token) write statuses and handle claims. Everything is JSON.
import { buildBacklog, type BoardPage } from '../shared/backlog-view.ts';
import type { Facts } from '../shared/facts.ts';
import { buildHistory, type HistoryPage } from '../shared/history.ts';
import { commentBody } from './history-comment.ts';
import { buildView, issueUrl, type BoardView, type CardView } from '../shared/view.ts';
import { GATES, STATES, Refused, itemKey, recordNumber, type AnswerInput, type SetInput, type StatusInput, type WorkRecord } from '../shared/work.ts';
import type { Caller, Env } from './access.ts';
import { BadRequest } from './bad-request.ts';
import { BACKLOG_CLAUDE_GET, BACKLOG_CLAUDE_POST, BACKLOG_OWNER_POST, handleBacklog } from './backlog-api.ts';
import { endPickup, lastLook, openPickups, pageProposals } from './backlog-store.ts';
import { GitHubRefused, type editComment, type postComment, type setLabels } from './github.ts';
import { keepErrors, keepRead, keptRead, startRefresh, type BacklogRead, type GithubRead } from './github-read-store.ts';
import { addAnswer, answersFor, claim, claimComment, commentDone, commentFailed, commentGaveUp, commentsDue, confirm, endWork, findWork, giveUp, historyFor, historyOfRecord, importWork, openWork, serviceClaims, sessionStopped, setStatus, startAgain, unclaim, unclaimedAnswers, unclaimedOlderThan, type CommentDue, type ItemRef } from './store.ts';
import { message } from '../shared/helpers.ts';
import type { RexState } from '../shared/rex.ts';
import { askRex, rexFailed, rexRequests, takeRex, waitingRex } from './rex-store.ts';

export type { BoardPage };

export interface FactsResult {
  facts: Facts[];
  errors: string[];
}

export interface ApiDeps {
  now: () => Date;
  /** Reads GitHub for the records' items; `extra` names items to read even when they have no record yet. */
  facts: (env: Env, records: WorkRecord[], extra: ItemRef[]) => Promise<FactsResult>;
  setLabels: typeof setLabels;
  waitUntil: (p: Promise<unknown>) => void;
  /** Reads each repo's open issues from GitHub, for the backlog's counts. */
  backlogIssues: (env: Env, repos: string[]) => Promise<BacklogRead>;
  postComment: typeof postComment;
  editComment: typeof editComment;
}

/** A kept GitHub read younger than this is shown as current; an older one is shown while a fresh read runs behind it. */
export const FRESH_MS = 60_000;
/** A fresh read that started less than this long ago is left to finish rather than another started. */
export const REFRESH_GAP_MS = 30_000;
/** A claim on a closing comment older than this belongs to a load that never finished, and another load takes it over. */
const COMMENT_CLAIM_STALE_MS = 10 * 60_000;

/** GitHub will never take this comment: the conversation is locked, the repo archived, the item gone or out of reach. A 403 for a rate limit will pass, so it is tried again. */
const refusedForGood = (e: unknown) =>
  e instanceof GitHubRefused && [403, 404, 410, 422].includes(e.status) && !/rate limit/i.test(e.message);

const MAX_BODY_BYTES = 64 * 1024;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function str(b: Record<string, unknown>, key: string): string {
  const v = b[key];
  if (typeof v !== 'string' || v === '') throw new BadRequest(`"${key}" must be a non-empty string`);
  return v;
}
function int(b: Record<string, unknown>, key: string): number {
  const v = b[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new BadRequest(`"${key}" must be a positive whole number`);
  return v;
}
function intOrNull(b: Record<string, unknown>, key: string): number | null {
  return b[key] === undefined || b[key] === null ? null : int(b, key);
}
function strOrNull(b: Record<string, unknown>, key: string): string | null {
  const v = b[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw new BadRequest(`"${key}" must be text`);
  return v;
}
function ids(b: Record<string, unknown>): number[] {
  const v = b.answerIds;
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'number' || !Number.isInteger(x))) throw new BadRequest('"answerIds" must be a list of whole numbers');
  return v as number[];
}
function refOf(b: Record<string, unknown>): ItemRef {
  return { repo: str(b, 'repo'), n: int(b, 'number') };
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) throw new TooLarge();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new BadRequest('The body is not valid JSON');
  }
  if (!isObject(body)) throw new BadRequest('The body must be a JSON object');
  return body;
}

class TooLarge extends Error {}

const keyOf = (f: Facts) => itemKey(f.repo, f.number);

/** The label writes each card needs; the facts say what each item has now. None of them fails. */
function labelWrites(env: Env, deps: ApiDeps, cards: CardView[], facts: Facts[]): Promise<unknown>[] {
  const byKey = new Map(facts.map((f) => [keyOf(f), f]));
  const writes: Promise<unknown>[] = [];
  for (const card of cards) {
    const f = byKey.get(card.key);
    if (!f || (card.labels.add.length === 0 && card.labels.remove.length === 0)) continue;
    // A failed label write is not worth failing the request, and the next fresh read tries again.
    writes.push(deps.setLabels(env.GITHUB_TOKEN, f, card.labels.add, card.labels.remove).catch(() => undefined));
  }
  return writes;
}

/** Queues the label changes each card needs, to run after the answer is sent. */
function queueLabels(env: Env, deps: ApiDeps, cards: CardView[], facts: Facts[]): void {
  for (const w of labelWrites(env, deps, cards, facts)) deps.waitUntil(w);
}

/** What the cards need to offer "Open in Rex", with the repos of the Mac service's last look. */
async function rexState(db: Env['DB'], look: Awaited<ReturnType<typeof lastLook>>): Promise<RexState> {
  return { requests: await rexRequests(db), repos: look?.repos ?? [] };
}

/**
 * The board built from every open record and its answers. Without facts given, it uses the kept GitHub read
 * whatever its age, so an answer never waits on GitHub, or reads GitHub when there is none.
 */
async function currentView(env: Env, deps: ApiDeps, given?: FactsResult): Promise<{ view: BoardView; records: WorkRecord[] }> {
  const { records, answers } = await openWork(env.DB);
  const got = given ?? (await keptRead(env.DB)) ?? (await deps.facts(env, records, []));
  const rex = await rexState(env.DB, await lastLook(env.DB));
  return { view: buildView(records, answers, got.facts, got.errors, deps.now(), rex), records };
}

async function cardFor(env: Env, deps: ApiDeps, ref: ItemRef): Promise<CardView | null> {
  const { view, records } = await currentView(env, deps);
  const record = records.find((r) => r.repo === ref.repo && (r.pr === ref.n || r.issue === ref.n));
  return record ? (view.everything.find((c) => c.key === itemKey(record.repo, recordNumber(record))) ?? null) : null;
}

/** What the board reads from GitHub: each open record's item, each picked-up issue, and the backlog of each repo the Mac service looks at. */
interface Wanted { records: WorkRecord[]; extra: ItemRef[]; backlogRepos: string[] }

/** The open work, the picked-up issues and the last look, and from them what the board reads from GitHub now. */
async function wantedNow(db: Env['DB']) {
  const { records, answers } = await openWork(db);
  const pickups = await openPickups(db);
  const look = await lastLook(db);
  // The picked-up issues are read too, for their titles and to see whether they have closed.
  const wanted: Wanted = { records, extra: pickups.map((u) => ({ repo: u.repo, n: u.issue })), backlogRepos: look?.repos ?? [] };
  return { records, answers, pickups, look, wanted };
}

const itemsOf = (w: Wanted) => [...w.records.map((r) => itemKey(r.repo, recordNumber(r))), ...w.extra.map((e) => itemKey(e.repo, e.n))];

/** Reads the facts and the backlog from GitHub at the same time. */
async function readGithub(env: Env, deps: ApiDeps, w: Wanted): Promise<GithubRead> {
  const readAt = deps.now().toISOString();
  const [got, backlog] = await Promise.all([deps.facts(env, w.records, w.extra), deps.backlogIssues(env, w.backlogRepos)]);
  return { readAt, items: itemsOf(w), backlogRepos: w.backlogRepos, facts: got.facts, errors: got.errors, backlog };
}

/** A read that got no facts at all but error lines failed as a whole (GitHub refused, or couldn't be reached), and replaces no kept read. */
const failed = (read: GithubRead) => read.facts.length === 0 && read.errors.length > 0;

interface BoardRead extends GithubRead {
  /** True when GitHub was read for this answer, so the labels can be set from it. */
  fresh: boolean;
  /** True when the facts are older than FRESH_MS, or miss an item, and a fresh read is on its way. */
  refreshing: boolean;
}

/**
 * The GitHub read the board shows: the kept one when there is one, however old, starting a fresh read behind it
 * when it is old or misses an item asked for now. Only with no kept read at all does the board wait on GitHub.
 */
async function githubFor(env: Env, deps: ApiDeps, w: Wanted): Promise<BoardRead> {
  const kept = await keptRead(env.DB);
  if (!kept) {
    const read = await readGithub(env, deps, w);
    if (!failed(read)) await keepRead(env.DB, read);
    return { ...read, fresh: true, refreshing: false };
  }
  const now = deps.now();
  const covers = itemsOf(w).every((k) => kept.items.includes(k)) && w.backlogRepos.every((r) => kept.backlogRepos.includes(r));
  if (now.getTime() - Date.parse(kept.readAt) < FRESH_MS && covers) return { ...kept, fresh: false, refreshing: false };
  if (await startRefresh(env.DB, now.toISOString(), new Date(now.getTime() - REFRESH_GAP_MS).toISOString())) {
    deps.waitUntil(refreshBehind(env, deps));
  }
  return { ...kept, fresh: false, refreshing: true };
}

/** Reads GitHub for the board as it is now, keeps the read and sets the labels it calls for. Never fails. */
async function refreshBehind(env: Env, deps: ApiDeps): Promise<void> {
  try {
    const read = await readGithub(env, deps, (await wantedNow(env.DB)).wanted);
    if (failed(read)) {
      // The kept facts stay, with the lines saying why they couldn't be refreshed; another try follows after REFRESH_GAP_MS.
      await keepErrors(env.DB, read.errors);
      return;
    }
    await keepRead(env.DB, read);
    // The records are read again: a status written while GitHub was being read sets its own labels, and must not be undone.
    const { records, answers } = await openWork(env.DB);
    await Promise.all(labelWrites(env, deps, buildView(records, answers, read.facts, read.errors, deps.now()).everything, read.facts));
  } catch (e) {
    await keepErrors(env.DB, [`Couldn't read GitHub: ${message(e)}`]).catch(() => undefined);
  }
}

/**
 * Posts the closing comment of each record that has ended since its last one, or edits the one it posted when a
 * reopened record ends again on the same item. A record that moved to a replacing PR gets a new comment there.
 * Each is claimed first, so two loads at once post it once. When GitHub will never take it, the board gives up without
 * a word. Any other failure is saved for the board to show and keeps the claim, so a load tries again only once the
 * claim is stale. Never fails.
 */
async function postClosingComments(env: Env, deps: ApiDeps, due: CommentDue[]): Promise<void> {
  for (const c of due) {
    const nowDate = deps.now();
    const claimedAt = nowDate.toISOString();
    const staleBefore = new Date(nowDate.getTime() - COMMENT_CLAIM_STALE_MS).toISOString();
    try {
      if (!(await claimComment(env.DB, c.id, c.endedAt, claimedAt, staleBefore))) continue;
    } catch {
      continue;
    }
    let id = c.commentId !== null && c.commentNumber === c.number ? c.commentId : null;
    try {
      const found = await historyOfRecord(env.DB, c.id);
      if (!found) throw new Error('its history is missing');
      const body = commentBody(buildHistory(found));
      if (id !== null) {
        try {
          await deps.editComment(env.GITHUB_TOKEN, c.repo, id, body);
        } catch (e) {
          // The comment was deleted on GitHub: post a new one in its place.
          if (!(e instanceof GitHubRefused && e.status === 404)) throw e;
          id = null;
        }
      }
      if (id === null) id = await deps.postComment(env.GITHUB_TOKEN, c.repo, c.number, body);
      await commentDone(env.DB, c.id, claimedAt, { commentId: id, number: c.number, endedAt: c.endedAt });
    } catch (e) {
      if (refusedForGood(e)) {
        await commentGaveUp(env.DB, c.id, claimedAt, c.endedAt).catch(() => undefined);
        continue;
      }
      const why = `Couldn't ${id === null ? 'post' : 'edit'} the closing comment on ${itemKey(c.repo, c.number)}: ${message(e)}`;
      await commentFailed(env.DB, c.id, claimedAt, why.replace(/\s+/g, ' ')).catch(() => undefined);
    }
  }
}

/** The page, and a Server-Timing header saying where the time went. */
async function board(env: Env, deps: ApiDeps): Promise<{ page: BoardPage; timing: string }> {
  const started = Date.now();
  const nowDate = deps.now();
  const now = nowDate.toISOString();
  const { records, answers, pickups, look, wanted } = await wantedNow(env.DB);
  const githubStarted = Date.now();
  const read = await githubFor(env, deps, wanted);
  const githubMs = Date.now() - githubStarted;
  const view = buildView(records, answers, read.facts, read.errors, nowDate, await rexState(env.DB, look));

  const byKey = new Map(read.facts.map((f) => [keyOf(f), f]));
  for (const r of records) {
    const f = byKey.get(itemKey(r.repo, recordNumber(r)));
    // Only an item whose facts were read can be said to have closed. Old facts can say so too: what merged stays merged.
    if (f && (f.merged || f.closedAt !== null)) await endWork(env.DB, r.id, f.merged ? 'merged' : 'closed', now);
  }
  // On every load, not only when something ended just now, so a comment that failed is tried again once its claim is stale.
  // Read in a try, so a database the history migration hasn't reached yet still shows the board.
  const due = await commentsDue(env.DB).catch((): CommentDue[] => []);
  deps.waitUntil(postClosingComments(env, deps, due));
  const commentErrors = due.flatMap((c) => (c.error === null ? [] : [c.error]));
  // A picked-up issue closed on GitHub needs no session any more.
  const closed = pickups.filter((u) => byKey.get(itemKey(u.repo, u.issue))?.closedAt);
  for (const u of closed) await endPickup(env.DB, u.id, now);
  // Labels are set only from facts read just now, never from a kept read.
  if (read.fresh) queueLabels(env, deps, view.everything, read.facts);

  const backlog = buildBacklog(look, await pageProposals(env.DB), pickups.filter((u) => !closed.includes(u)), records, read.backlog.repos, read.facts, nowDate);
  const page: BoardPage = {
    ...view, errors: [...view.errors, ...read.backlog.errors, ...commentErrors], backlog,
    github: { readAt: read.readAt, refreshing: read.refreshing },
  };
  const ageS = Math.round((nowDate.getTime() - Date.parse(read.readAt)) / 1000);
  const source = read.fresh ? 'read now' : `kept read, ${ageS} s old${read.refreshing ? ', fresh read behind' : ''}`;
  const timing = `db;dur=${Date.now() - started - githubMs}, github;dur=${githubMs};desc="${source}"`;
  return { page, timing };
}

function answerInput(b: Record<string, unknown>): AnswerInput {
  const choices = b.choices ?? {};
  if (!isObject(choices) || Object.values(choices).some((c) => typeof c !== 'string')) throw new BadRequest('"choices" must map question numbers to text');
  const note = b.note ?? '';
  if (typeof note !== 'string') throw new BadRequest('"note" must be text');
  const rebase = b.rebase ?? false;
  if (typeof rebase !== 'boolean') throw new BadRequest('"rebase" must be true or false');
  return { version: int(b, 'version'), choices: choices as Record<string, string>, approval: strOrNull(b, 'approval'), note, rebase };
}

/** The owner asks for a Claude session on the item in Rex; the Mac service opens it at its next look. */
async function openInRex(env: Env, deps: ApiDeps, ref: ItemRef): Promise<Response> {
  // Only the Mac service opens the session, so a request for a repo it doesn't serve would wait for nobody.
  const refused = (await lastLook(env.DB))?.repos.includes(ref.repo) ? null : `The Mac service doesn't serve ${ref.repo}, so it can't open a session there`;
  if (refused === null) await askRex(env.DB, ref, deps.now());
  // Found by its key, not its record: a PR with no status written has a card too.
  const card = (await currentView(env, deps)).view.everything.find((c) => c.key === itemKey(ref.repo, ref.n)) ?? null;
  return refused === null ? json({ card }) : json({ error: refused, card }, 409);
}

async function status(env: Env, deps: ApiDeps, b: Record<string, unknown>): Promise<Response> {
  const ref = refOf(b);
  const questions = b.questions ?? [];
  if (!Array.isArray(questions) || questions.some((q) => typeof q !== 'string')) throw new BadRequest('"questions" must be a list of text');
  if (!GATES.includes(b.gate as never)) throw new BadRequest(`"gate" must be one of ${GATES.join(', ')}`);
  if (!STATES.includes(b.state as never)) throw new BadRequest(`"state" must be one of ${STATES.join(', ')}`);
  if (typeof b.ask !== 'string') throw new BadRequest('"ask" must be text');
  const noDesign = b.noDesign ?? false;
  if (typeof noDesign !== 'boolean') throw new BadRequest('"noDesign" must be true or false');

  const named = intOrNull(b, 'issue');
  const existing = await findWork(env.DB, ref);
  const got = await deps.facts(env, existing ? [existing] : [], named === null ? [ref] : [ref, { repo: ref.repo, n: named }]);
  const factsOf = (facts: Facts[], n: number) => facts.find((x) => x.repo === ref.repo && x.number === n);
  const unreadable = (n: number, errors = got.errors) => json({ error: `Couldn't read ${ref.repo}#${n} from GitHub${errors.length > 0 ? `: ${errors.join('; ')}` : ''}` }, 502);
  const f = factsOf(got.facts, ref.n);
  if (!f) return unreadable(ref.n);

  // A number held as a record's issue must really be an issue, or a lookup by that number could find the wrong record.
  let issue: number | null = null;
  if (named !== null) {
    const nf = factsOf(got.facts, named);
    if (!nf) return unreadable(named);
    if (nf.kind !== 'issue') throw new Refused(`${ref.repo}#${named} is a pull request, not an issue; --issue must name an issue`);
    issue = named;
  } else if (f.kind === 'pr' && f.linkedIssue !== null) {
    // With no issue named, a PR joins the issue GitHub links it to (Closes, Fixes, Resolves or Refs), when that is an issue.
    const linked = f.linkedIssue;
    let lf = factsOf(got.facts, linked);
    if (!lf) {
      const again = await deps.facts(env, [], [{ repo: ref.repo, n: linked }]);
      lf = factsOf(again.facts, linked);
      // A failed read is not GitHub saying it is a PR; joining no issue then would split the PR from its issue's record for good.
      if (!lf) return unreadable(linked, again.errors);
    }
    issue = lf.kind === 'pr' ? null : linked;
  }

  const input: StatusInput = {
    gate: b.gate as SetInput['gate'], state: b.state as SetInput['state'], ask: b.ask, questions: questions as string[],
    toTest: strOrNull(b, 'toTest'), reason: strOrNull(b, 'reason'), noDesign,
    // The head and the kind come from GitHub, whatever the client says.
    headSha: f.headSha, isPr: f.kind === 'pr',
    issue, replaces: intOrNull(b, 'replaces'),
  };
  const result = await setStatus(env.DB, ref, input, deps.now().toISOString());

  const { view } = await currentView(env, deps, got);
  queueLabels(env, deps, view.everything, got.facts);
  return json(result);
}

type Imported = Parameters<typeof importWork>[2];

/**
 * Checks every field of a record brought in at the switch-over, so the board never stores one it can't read back,
 * and checks that the record belongs to the item named: its PR when it has one, otherwise its issue.
 */
function importedRecord(ref: ItemRef, v: unknown): Imported {
  const no = (why: string): never => { throw new Refused(`The record can't be imported: ${why}`); };
  if (!isObject(v)) return no('it must be a JSON object');
  const text = (k: string) => (typeof v[k] === 'string' ? (v[k] as string) : no(`"${k}" must be text`));
  const textOrNull = (k: string) => (v[k] === null || typeof v[k] === 'string' ? (v[k] as string | null) : no(`"${k}" must be text or null`));
  const time = (k: string) => (Number.isNaN(Date.parse(text(k))) ? no(`"${k}" must be a time`) : text(k));
  const whole = (x: unknown) => typeof x === 'number' && Number.isInteger(x) && x >= 0;
  const numberOrNull = (k: string) => (v[k] === null || (whole(v[k]) && (v[k] as number) > 0) ? (v[k] as number | null) : no(`"${k}" must be a number or null`));
  const oneOf = <T extends string>(k: string, list: readonly T[]) => (list.includes(v[k] as T) ? (v[k] as T) : no(`"${k}" must be one of ${list.join(', ')}`));

  const questions = Array.isArray(v.questions) ? v.questions : no('"questions" must be a list');
  for (const q of questions) {
    const ok = isObject(q) && whole(q.n) && typeof q.text === 'string' && typeof q.defaultChoice === 'string'
      && Array.isArray(q.choices) && q.choices.every((c) => typeof c === 'string');
    if (!ok) no('each question must have a number "n", "text", "choices" and a "defaultChoice"');
  }
  const approved = isObject(v.approved) ? v.approved : no('"approved" must be an object');
  for (const [k, at] of Object.entries(approved)) {
    if ((k !== 'design' && k !== 'implementation') || typeof at !== 'string' || Number.isNaN(Date.parse(at))) no('"approved" may only give a time for design and implementation');
  }
  const rounds = isObject(v.rounds) ? v.rounds : no('"rounds" must be an object');
  if (Object.keys(rounds).length !== GATES.length || !GATES.every((g) => whole(rounds[g]))) no(`"rounds" must give a count for each of ${GATES.join(', ')}`);
  if (typeof v.hasDesign !== 'boolean') no('"hasDesign" must be true or false');

  const r: Imported = {
    issue: numberOrNull('issue'), pr: numberOrNull('pr'), hasDesign: v.hasDesign as boolean,
    gate: oneOf('gate', GATES), state: oneOf('state', STATES), reached: oneOf('reached', GATES),
    ask: text('ask'), questions: questions as Imported['questions'], toTest: textOrNull('toTest'), backReason: textOrNull('backReason'),
    approved: approved as Imported['approved'], rounds: rounds as Imported['rounds'], prepSha: textOrNull('prepSha'),
    turnSince: time('turnSince'), writtenAt: time('writtenAt'), startedAt: time('startedAt'),
  };
  const known = r.pr ?? r.issue;
  if (known !== ref.n) no(`it is for #${known ?? 'nothing'} (its ${r.pr !== null ? 'PR' : 'issue'}), not #${ref.n}`);
  return r;
}

async function importRecord(env: Env, deps: ApiDeps, b: Record<string, unknown>): Promise<Response> {
  const ref = refOf(b);
  const record = await importWork(env.DB, ref, importedRecord(ref, b.record), deps.now().toISOString());
  return json({ record });
}

export async function handleApi(req: Request, env: Env, who: Caller, deps: ApiDeps): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const get = req.method === 'GET';
  const post = req.method === 'POST';

  const OWNER_GET = ['/api/board', '/api/history'];
  const OWNER_POST = ['/api/answer', '/api/start-again', '/api/open-in-rex', ...BACKLOG_OWNER_POST];
  const CLAUDE_GET = ['/api/work', '/api/service-claims', '/api/rex-requests', ...BACKLOG_CLAUDE_GET];
  const CLAUDE_POST = ['/api/status', '/api/ok', '/api/unclaimed', '/api/claim', '/api/unclaim', '/api/gave-up', '/api/session-stopped', '/api/import', '/api/rex-take', '/api/rex-failed', ...BACKLOG_CLAUDE_POST];
  const BACKLOG = [...BACKLOG_OWNER_POST, ...BACKLOG_CLAUDE_GET, ...BACKLOG_CLAUDE_POST];
  const known = [...OWNER_GET, ...OWNER_POST, ...CLAUDE_GET, ...CLAUDE_POST];
  if (!known.includes(path)) return json({ error: 'Not found' }, 404);
  const isGetRoute = OWNER_GET.includes(path) || CLAUDE_GET.includes(path);
  if ((isGetRoute && !get) || (!isGetRoute && !post)) return json({ error: 'Method not allowed' }, 405);
  const wants: Caller = OWNER_GET.includes(path) || OWNER_POST.includes(path) ? 'owner' : 'claude';
  if (who !== wants) return json({ error: `This is for ${wants === 'owner' ? 'the owner' : 'Claude'}` }, 403);

  if (post) {
    // A page on another site could make the browser send the owner's cookie; it can't make the Origin match.
    if (who === 'owner' && req.headers.get('Origin') !== url.origin) return json({ error: 'Origin not allowed' }, 403);
    if (!(req.headers.get('Content-Type') ?? '').toLowerCase().startsWith('application/json')) {
      return json({ error: 'Send JSON with Content-Type: application/json' }, 400);
    }
  }

  const now = deps.now().toISOString();
  try {
    if (path === '/api/board') {
      const { page, timing } = await board(env, deps);
      const res = json(page);
      // The browser's developer tools show this under Network, Timing.
      res.headers.set('Server-Timing', timing);
      return res;
    }
    if (path === '/api/work') {
      const n = Number(url.searchParams.get('number'));
      const repo = url.searchParams.get('repo');
      if (!repo || !Number.isInteger(n) || n < 1) throw new BadRequest('Give ?repo= and ?number=');
      const record = await findWork(env.DB, { repo, n });
      if (!record) return json({ error: `${repo}#${n} is not open on the board` }, 404);
      return json({ record, answers: await answersFor(env.DB, record.id) });
    }
    if (path === '/api/history') {
      const n = Number(url.searchParams.get('number'));
      const repo = url.searchParams.get('repo');
      if (!repo || !Number.isInteger(n) || n < 1) throw new BadRequest('Give ?repo= and ?number=');
      const ref = { repo, n };
      const found = await historyFor(env.DB, ref);
      if (found.length === 0) return json({ error: `${repo}#${n} has no history on the board` }, 404);
      const got = await deps.facts(env, [], [ref]);
      const f = got.facts.find((x) => x.repo === repo && x.number === n);
      const page: HistoryPage = {
        repo, number: n, title: f?.title ?? null, url: f?.url ?? issueUrl(repo, n),
        records: found.map(buildHistory),
      };
      return json(page);
    }
    if (path === '/api/service-claims') return json(await serviceClaims(env.DB));
    if (path === '/api/rex-requests') return json(await waitingRex(env.DB, deps.now()));

    const b = get ? {} : await readBody(req);
    if (BACKLOG.includes(path)) return json(await handleBacklog(path, env, deps, b, now));
    switch (path) {
      case '/api/answer': {
        const ref = refOf(b);
        try {
          await addAnswer(env.DB, ref, answerInput(b), now);
        } catch (e) {
          if (!(e instanceof Refused)) throw e;
          return json({ error: e.message, card: await cardFor(env, deps, ref) }, 409);
        }
        return json({ card: await cardFor(env, deps, ref) });
      }
      case '/api/start-again': {
        const ref = refOf(b);
        try {
          await startAgain(env.DB, ref, int(b, 'version'), now);
        } catch (e) {
          if (!(e instanceof Refused)) throw e;
          return json({ error: e.message, card: await cardFor(env, deps, ref) }, 409);
        }
        return json({ card: await cardFor(env, deps, ref) });
      }
      case '/api/open-in-rex': return await openInRex(env, deps, refOf(b));
      case '/api/rex-take': return json({ taken: await takeRex(env.DB, refOf(b)) });
      case '/api/rex-failed': {
        await rexFailed(env.DB, refOf(b), str(b, 'failure'), now);
        return json({});
      }
      case '/api/status': return await status(env, deps, b);
      case '/api/ok': return json({ record: await confirm(env.DB, refOf(b), now) });
      case '/api/unclaimed': {
        if (Array.isArray(b.refs)) {
          const refs = b.refs.map((r) => {
            if (!isObject(r)) throw new BadRequest('Each ref needs a repo and a number');
            return refOf(r);
          });
          return json(await unclaimedAnswers(env.DB, refs));
        }
        const age = b.olderThanMs;
        if (typeof age !== 'number' || !Number.isFinite(age) || age < 0) throw new BadRequest('Send "refs" or "olderThanMs"');
        return json(await unclaimedOlderThan(env.DB, new Date(deps.now().getTime() - age).toISOString()));
      }
      case '/api/claim': {
        if (b.by !== 'session' && b.by !== 'service') throw new BadRequest('"by" must be session or service');
        return json(await claim(env.DB, refOf(b), b.by, now));
      }
      case '/api/unclaim': {
        await unclaim(env.DB, ids(b));
        return json({});
      }
      case '/api/gave-up': {
        await giveUp(env.DB, ids(b), strOrNull(b, 'hint') ?? '', now);
        return json({});
      }
      case '/api/session-stopped': return json({ handedBack: await sessionStopped(env.DB, refOf(b), str(b, 'hint'), now) });
      case '/api/import': return await importRecord(env, deps, b);
    }
    return json({ error: 'Not found' }, 404);
  } catch (e) {
    if (e instanceof BadRequest) return json({ error: e.message }, 400);
    if (e instanceof TooLarge) return json({ error: `The body is larger than ${MAX_BODY_BYTES / 1024} KB` }, 413);
    if (e instanceof Refused) return json({ error: e.message }, 409);
    throw e;
  }
}
