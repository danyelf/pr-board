import { beforeEach, describe, expect, it } from 'vitest';
import type { Facts } from '../src/shared/facts.ts';
import { REX_EXPIRED } from '../src/shared/rex.ts';
import type { Env } from '../src/worker/access.ts';
import { handleApi, type ApiDeps } from '../src/worker/api.ts';
import { GitHubRefused } from '../src/worker/github.ts';
import { findWork, setStatus, type Db, type ItemRef } from '../src/worker/store.ts';
import { NOW, facts } from './view-helpers.ts';
import { sqliteDb } from './sqlite-d1.ts';

const ORIGIN = 'https://board.example';
const NOW_ISO = NOW.toISOString();

const assert = {
  equal: (actual: unknown, expected: unknown) => expect(actual).toBe(expected),
  deepEqual: (actual: unknown, expected: unknown) => expect(actual).toEqual(expected),
  ok: (value: unknown) => expect(value).toBeTruthy(),
  match: (text: string, pattern: RegExp) => expect(text).toMatch(pattern),
};

interface Harness {
  db: Db;
  env: Env;
  deps: ApiDeps;
  items: Facts[];
  /** Error lines the next GitHub reads give. */
  githubErrors: string[];
  /** The clock the API reads. */
  at: Date;
  /** While set, GitHub reads wait for it. */
  hold: Promise<void> | null;
  labelCalls: { number: number; add: string[]; remove: string[] }[];
  waiting: Promise<unknown>[];
  askedExtra: ItemRef[][];
  posted: { repo: string; n: number; body: string }[];
  edited: { repo: string; id: number; body: string }[];
  /** When set, the next postComment throws it. */
  postFails: Error | null;
  /** When set, the next editComment throws it. */
  editFails: Error | null;
}

function harness(): Harness {
  const db = sqliteDb();
  const h: Harness = { db, env: { DB: db, GITHUB_TOKEN: 't' } as Env, items: [], githubErrors: [], at: NOW, hold: null, labelCalls: [], waiting: [], askedExtra: [], posted: [], edited: [], postFails: null, editFails: null, deps: undefined as never };
  h.deps = {
    now: () => h.at,
    facts: async (_env, _records, extra) => {
      h.askedExtra.push(extra);
      if (h.hold) await h.hold;
      return { facts: h.items, errors: h.githubErrors };
    },
    setLabels: async (_token, f, add, remove) => {
      h.labelCalls.push({ number: f.number, add, remove });
    },
    waitUntil: (p) => {
      h.waiting.push(p);
    },
    backlogIssues: async () => ({ repos: [], errors: [] }),
    postComment: async (_token, repo, n, body) => {
      const fails = h.postFails;
      h.postFails = null;
      if (fails) throw fails;
      h.posted.push({ repo, n, body });
      // The first comment is 77, the next 78, and so on.
      return 76 + h.posted.length;
    },
    editComment: async (_token, repo, id, body) => {
      const fails = h.editFails;
      h.editFails = null;
      if (fails) throw fails;
      h.edited.push({ repo, id, body });
    },
  };
  return h;
}

function call(h: Harness, who: 'owner' | 'claude', method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['Content-Type'] ??= 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  if (method === 'POST' && who === 'owner') (init.headers as Record<string, string>)['Origin'] ??= ORIGIN;
  return handleApi(new Request(`${ORIGIN}${path}`, init), h.env, who, h.deps);
}

const STATUS = { repo: 'o/r', number: 5, gate: 'implementation', state: 'paused', ask: 'One thing', questions: ['Colour? (**gold** | grey)'], toTest: null, reason: null, noDesign: true, issue: null, replaces: null };

async function seedPaused(h: Harness) {
  h.items = [facts({ number: 5 })];
  const res = await call(h, 'claude', 'POST', '/api/status', STATUS);
  assert.equal(res.status, 200);
  return ((await res.json()) as { record: { version: number } }).record;
}

describe('the API', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  describe('who may call', () => {
    it('refuses the owner on a Claude route and Claude on an owner route', async () => {
      assert.equal((await call(h, 'owner', 'POST', '/api/status', STATUS)).status, 403);
      assert.equal((await call(h, 'owner', 'GET', '/api/service-claims')).status, 403);
      assert.equal((await call(h, 'claude', 'GET', '/api/board')).status, 403);
      assert.equal((await call(h, 'claude', 'POST', '/api/answer', {}, {})).status, 403);
    });
    it('answers 404 for an unknown route', async () => {
      assert.equal((await call(h, 'owner', 'GET', '/api/nothing')).status, 404);
    });
  });

  describe('every POST', () => {
    it('needs a JSON content type', async () => {
      const res = await call(h, 'claude', 'POST', '/api/ok', '{"repo":"o/r","number":5}', { 'Content-Type': 'text/plain' });
      assert.equal(res.status, 400);
    });
    it('refuses an owner POST with a foreign Origin, or none', async () => {
      assert.equal((await call(h, 'owner', 'POST', '/api/answer', {}, { Origin: 'https://evil.example' })).status, 403);
      const noOrigin = await handleApi(new Request(`${ORIGIN}/api/answer`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), h.env, 'owner', h.deps);
      assert.equal(noOrigin.status, 403);
    });
    it('lets Claude POST without an Origin', async () => {
      await seedPaused(h);
      assert.equal((await call(h, 'claude', 'POST', '/api/ok', { repo: 'o/r', number: 5 })).status, 200);
    });
    it('refuses a body over 64 KB', async () => {
      const res = await call(h, 'claude', 'POST', '/api/ok', { repo: 'o/r', number: 5, pad: 'x'.repeat(70 * 1024) });
      assert.equal(res.status, 413);
    });
    it('refuses malformed JSON and missing fields with 400', async () => {
      assert.equal((await call(h, 'claude', 'POST', '/api/ok', '{nope')).status, 400);
      assert.equal((await call(h, 'claude', 'POST', '/api/ok', { repo: 'o/r' })).status, 400);
    });
  });

  describe('/api/status', () => {
    it('stores the status and says the item was handed over', async () => {
      h.items = [facts({ number: 5 })];
      const res = await call(h, 'claude', 'POST', '/api/status', STATUS);
      const body = (await res.json()) as { record: { gate: string; version: number }; handedOver: boolean };
      assert.equal(res.status, 200);
      assert.equal(body.record.gate, 'implementation');
      assert.equal(body.record.version, 1);
      assert.equal(body.handedOver, true);
      assert.deepEqual(h.askedExtra, [[{ repo: 'o/r', n: 5 }]]);
    });
    it('refuses the state\'s old name, "complete", and names the states it takes', async () => {
      h.items = [facts({ number: 5 })];
      const res = await call(h, 'claude', 'POST', '/api/status', { ...STATUS, state: 'complete', questions: [], toTest: 'click it' });
      assert.equal(res.status, 400);
      assert.match(await res.text(), /working, paused, handed-off, parked/);
    });
    it('takes the head and the kind from GitHub, not from the client', async () => {
      h.items = [facts({ number: 5, headSha: 'abc123' })];
      await call(h, 'claude', 'POST', '/api/status', { ...STATUS, state: 'handed-off', questions: [], toTest: 'click it' });
      const approve = await call(h, 'owner', 'POST', '/api/answer', { repo: 'o/r', number: 5, version: 1, choices: {}, approval: 'looks good, prep for merge', note: '' });
      assert.equal(approve.status, 200);
      const done = await call(h, 'claude', 'POST', '/api/status', {
        ...STATUS, gate: 'prep', state: 'handed-off', questions: [], ask: 'Ready', noDesign: false, headSha: 'forged', isPr: false,
      });
      assert.equal(done.status, 200);
      const record = await findWork(h.db, { repo: 'o/r', n: 5 });
      assert.equal(record?.prepSha, 'abc123');
    });
    it('joins a PR to the issue GitHub links it to when the client names none, and lets the client override it', async () => {
      h.items = [facts({ number: 3, kind: 'issue' })];
      const onIssue = await call(h, 'claude', 'POST', '/api/status', { ...STATUS, number: 3, gate: 'design', state: 'working', questions: [], noDesign: false });
      assert.equal(onIssue.status, 200);
      const issueRecord = await findWork(h.db, { repo: 'o/r', n: 3 });

      h.items = [facts({ number: 5, linkedIssue: 3 }), facts({ number: 3, kind: 'issue' })];
      const onPr = await call(h, 'claude', 'POST', '/api/status', { ...STATUS, gate: 'design', state: 'working', questions: [], noDesign: false, issue: null });
      assert.equal(onPr.status, 200);
      const joined = await findWork(h.db, { repo: 'o/r', n: 5 });
      assert.equal(joined?.id, issueRecord?.id);
      assert.equal(joined?.issue, 3);

      h.items = [facts({ number: 7, linkedIssue: 3 }), facts({ number: 9, kind: 'issue' })];
      await call(h, 'claude', 'POST', '/api/status', { ...STATUS, number: 7, issue: 9 });
      assert.deepEqual(h.askedExtra.at(-1), [{ repo: 'o/r', n: 7 }, { repo: 'o/r', n: 9 }]);
      assert.equal((await findWork(h.db, { repo: 'o/r', n: 7 }))?.issue, 9);
    });
    it('refuses an --issue that names a pull request', async () => {
      h.items = [facts({ number: 5 }), facts({ number: 12 })];
      const res = await call(h, 'claude', 'POST', '/api/status', { ...STATUS, issue: 12 });
      assert.equal(res.status, 409);
      assert.match(((await res.json()) as { error: string }).error, /o\/r#12 is a pull request, not an issue/);
      assert.equal(await findWork(h.db, { repo: 'o/r', n: 5 }), null);
    });
    it('answers 502 and writes nothing when the linked issue cannot be read', async () => {
      h.items = [facts({ number: 3, kind: 'issue' })];
      await call(h, 'claude', 'POST', '/api/status', { ...STATUS, number: 3, gate: 'design', state: 'working', questions: [], noDesign: false });
      h.items = [facts({ number: 5, linkedIssue: 3 })];
      const res = await call(h, 'claude', 'POST', '/api/status', { ...STATUS, gate: 'design', state: 'working', questions: [], noDesign: false });
      assert.equal(res.status, 502);
      assert.match(((await res.json()) as { error: string }).error, /Couldn't read o\/r#3 from GitHub/);
      assert.equal((await findWork(h.db, { repo: 'o/r', n: 3 }))?.pr, null);
    });
    it('does not take a linked number as the issue when GitHub says it is a pull request', async () => {
      h.items = [facts({ number: 12 })];
      await call(h, 'claude', 'POST', '/api/status', { ...STATUS, number: 12 });
      h.items = [facts({ number: 20, linkedIssue: 12 }), facts({ number: 12 })];
      const res = await call(h, 'claude', 'POST', '/api/status', { ...STATUS, number: 20 });
      assert.equal(res.status, 200);
      assert.equal((await findWork(h.db, { repo: 'o/r', n: 20 }))?.issue, null);
      assert.equal((await findWork(h.db, { repo: 'o/r', n: 12 }))?.pr, 12);
    });
    it('queues the label changes', async () => {
      await seedPaused(h);
      await Promise.all(h.waiting);
      assert.equal(h.labelCalls.length, 1);
      assert.ok(h.labelCalls[0]!.add.includes('gate: implementation'));
    });
    it('says so when GitHub cannot show the item', async () => {
      const res = await call(h, 'claude', 'POST', '/api/status', STATUS);
      assert.equal(res.status, 502);
    });
    it('turns a refused status into 409', async () => {
      h.items = [facts({ number: 5 })];
      const res = await call(h, 'claude', 'POST', '/api/status', { ...STATUS, questions: [] });
      assert.equal(res.status, 409);
      assert.match(((await res.json()) as { error: string }).error, /question/);
    });
  });

  describe('/api/history', () => {
    it('returns the item with its records, rounds and entries', async () => {
      const rec = await seedPaused(h);
      await call(h, 'owner', 'POST', '/api/answer', { repo: 'o/r', number: 5, version: rec.version, choices: { '1': 'grey' }, approval: null, note: 'hi' });
      const res = await call(h, 'owner', 'GET', '/api/history?repo=o/r&number=5');
      assert.equal(res.status, 200);
      const body = (await res.json()) as { repo: string; number: number; title: string | null; url: string; records: { rounds: { entries: { kind: string }[] }[] }[] };
      assert.equal(body.repo, 'o/r');
      assert.equal(body.number, 5);
      assert.equal(body.title, 'Item 5');
      const kinds = body.records[0]!.rounds[0]!.entries.map((e) => e.kind);
      assert.ok(kinds.includes('status'));
      assert.ok(kinds.includes('answer'));
    });
    it('leaves the title empty when GitHub cannot be read, and links to the issue address', async () => {
      await seedPaused(h);
      h.items = [];
      const body = (await (await call(h, 'owner', 'GET', '/api/history?repo=o/r&number=5')).json()) as { title: string | null; url: string };
      assert.equal(body.title, null);
      assert.equal(body.url, 'https://github.com/o/r/issues/5');
    });
    it("still answers for the old PR's number after a replacing PR took the record over", async () => {
      h.items = [facts({ number: 7 })];
      assert.equal((await call(h, 'claude', 'POST', '/api/status', { ...STATUS, number: 7 })).status, 200);
      h.items = [facts({ number: 5 })];
      assert.equal((await call(h, 'claude', 'POST', '/api/status', { ...STATUS, noDesign: false, replaces: 7 })).status, 200);
      const res = await call(h, 'owner', 'GET', '/api/history?repo=o/r&number=7');
      assert.equal(res.status, 200);
      const body = (await res.json()) as { records: { number: number }[] };
      assert.deepEqual(body.records.map((r) => r.number), [5]);
    });
    it('answers 404 for an item the board never had', async () => {
      const res = await call(h, 'owner', 'GET', '/api/history?repo=o/r&number=99');
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { error: 'o/r#99 has no history on the board' });
    });
    it('is for the owner only', async () => {
      assert.equal((await call(h, 'claude', 'GET', '/api/history?repo=o/r&number=5')).status, 403);
    });
  });

  describe('/api/answer', () => {
    it('stores an answer and returns the fresh card', async () => {
      const rec = await seedPaused(h);
      const res = await call(h, 'owner', 'POST', '/api/answer', { repo: 'o/r', number: 5, version: rec.version, choices: { '1': 'grey' }, approval: null, note: 'hi' });
      const body = (await res.json()) as { card: { key: string; answerState: string; lastAnswer: { note: string } } };
      assert.equal(res.status, 200);
      assert.equal(body.card.key, 'o/r#5');
      assert.equal(body.card.answerState, 'awaiting-pickup');
      assert.equal(body.card.lastAnswer.note, 'hi');
    });
    it('answers 409 with the fresh card when the version is stale', async () => {
      await seedPaused(h);
      const res = await call(h, 'owner', 'POST', '/api/answer', { repo: 'o/r', number: 5, version: 99, choices: {}, approval: null, note: 'x' });
      const body = (await res.json()) as { error: string; card: { version: number } };
      assert.equal(res.status, 409);
      assert.match(body.error, /changed/);
      assert.equal(body.card.version, 1);
    });
    it('answers 409 to the second of two sends for one version', async () => {
      const rec = await seedPaused(h);
      const send = () => call(h, 'owner', 'POST', '/api/answer', { repo: 'o/r', number: 5, version: rec.version, choices: { '1': 'gold' }, approval: null, note: '' });
      assert.equal((await send()).status, 200);
      const second = await send();
      assert.equal(second.status, 409);
      assert.ok(((await second.json()) as { card: unknown }).card);
    });
  });

  describe('a rebase request through /api/answer', () => {
    it('is refused before prep, and takes only true or false', async () => {
      const rec = await seedPaused(h);
      const ask = (rebase: unknown) => call(h, 'owner', 'POST', '/api/answer', { repo: 'o/r', number: 5, version: rec.version, choices: {}, approval: null, note: 'Rebase onto main', rebase });
      assert.equal((await ask('yes')).status, 400);
      const early = await ask(true);
      assert.equal(early.status, 409);
      assert.match(((await early.json()) as { error: string }).error, /nothing to rebase/);
      // A plain note is not a rebase request, so it waits out the grace period.
      assert.equal((await ask(false)).status, 200);
      const waiting = await call(h, 'claude', 'POST', '/api/unclaimed', { olderThanMs: 5 * 60 * 1000 });
      assert.deepEqual(await waiting.json(), []);
    });
  });

  describe('/api/start-again', () => {
    async function seedClaimed() {
      const rec = await seedPaused(h);
      await call(h, 'owner', 'POST', '/api/answer', { repo: 'o/r', number: 5, version: rec.version, choices: { '1': 'grey' }, approval: null, note: '' });
      assert.equal((await call(h, 'claude', 'POST', '/api/claim', { repo: 'o/r', number: 5, by: 'session' })).status, 200);
      return rec;
    }
    it('frees the claim and returns the fresh card, waiting for a session', async () => {
      const rec = await seedClaimed();
      const res = await call(h, 'owner', 'POST', '/api/start-again', { repo: 'o/r', number: 5, version: rec.version });
      const body = (await res.json()) as { card: { answerState: string; ask: string; turn: string } };
      assert.equal(res.status, 200);
      assert.equal(body.card.answerState, 'awaiting-pickup');
      assert.equal(body.card.ask, 'You asked to start again; waiting for a Mac session');
      assert.equal(body.card.turn, 'claude');
    });
    it('answers 409 with the card when there is no session claim to free', async () => {
      const rec = await seedPaused(h);
      const res = await call(h, 'owner', 'POST', '/api/start-again', { repo: 'o/r', number: 5, version: rec.version });
      const body = (await res.json()) as { error: string; card: { version: number } };
      assert.equal(res.status, 409);
      assert.match(body.error, /changed since you opened it/);
      assert.equal(body.card.version, rec.version);
    });
    it('is for the owner only', async () => {
      assert.equal((await call(h, 'claude', 'POST', '/api/start-again', { repo: 'o/r', number: 5, version: 1 })).status, 403);
    });
  });

  describe('/api/board', () => {
    it('lists the cards', async () => {
      await seedPaused(h);
      const res = await call(h, 'owner', 'GET', '/api/board');
      const body = (await res.json()) as { waiting: { key: string }[] };
      assert.deepEqual(body.waiting.map((c) => c.key), ['o/r#5']);
    });
    it('ends a merged record and leaves it out', async () => {
      await seedPaused(h);
      h.items = [facts({ number: 5, merged: true, closedAt: NOW_ISO })];
      const res = await call(h, 'owner', 'GET', '/api/board');
      const body = (await res.json()) as { everything: unknown[] };
      assert.equal(body.everything.length, 0);
      assert.equal(await findWork(h.db, { repo: 'o/r', n: 5 } satisfies ItemRef), null);
      const row = await h.db.prepare('SELECT ended_how FROM work').first<{ ended_how: string }>();
      assert.equal(row?.ended_how, 'merged');
    });
    it('does not end a record whose facts were not read', async () => {
      await seedPaused(h);
      h.items = [];
      await call(h, 'owner', 'GET', '/api/board');
      assert.ok(await findWork(h.db, { repo: 'o/r', n: 5 }));
    });
  });

  describe('/api/board and the closing comment', () => {
    /** Waits for everything the API queued, including what the queued work queues in turn. */
    async function settle(): Promise<void> {
      while (h.waiting.length > 0) await Promise.all(h.waiting.splice(0));
    }
    async function seedMerged(): Promise<void> {
      await h.db.prepare("UPDATE history_start SET at = '2026-01-01T00:00:00.000Z'").run();
      await seedPaused(h);
      await settle();
      h.items = [facts({ number: 5, merged: true, closedAt: NOW_ISO })];
    }

    it('posts one comment, with the history link, even when two loads end the work at once', async () => {
      await seedMerged();
      await Promise.all([call(h, 'owner', 'GET', '/api/board'), call(h, 'owner', 'GET', '/api/board')]);
      await settle();
      assert.equal(h.posted.length, 1);
      assert.equal(h.posted[0]!.repo, 'o/r');
      assert.equal(h.posted[0]!.n, 5);
      assert.match(h.posted[0]!.body, /\/history\/o\/r\/5/);
    });

    /** Loads the board, waits for what it queued, and returns its error lines. */
    async function load(): Promise<string[]> {
      const res = await call(h, 'owner', 'GET', '/api/board');
      const errors = ((await res.json()) as { errors: string[] }).errors;
      await settle();
      return errors;
    }
    const failure = "Couldn't post the closing comment on o/r#5: GitHub said 502 Bad Gateway";

    it('still shows the board when the database has not had the history migration yet', async () => {
      await seedMerged();
      await h.db.prepare('DROP TABLE history_start').run();
      const res = await call(h, 'owner', 'GET', '/api/board');
      assert.equal(res.status, 200);
      await settle();
      assert.equal(h.posted.length, 0);
    });

    it('gives up, without a banner line, when GitHub refuses the post for good', async () => {
      for (const status of [403, 404, 410, 422]) {
        h = harness();
        await seedMerged();
        h.postFails = new GitHubRefused(status, 'Refused');
        assert.deepEqual((await load()).filter((e) => e.includes('closing comment')), []);
        const row = await h.db.prepare('SELECT comment_ended_at, ended_at, comment_claimed_at, comment_error FROM work').first<{ comment_ended_at: string | null; ended_at: string; comment_claimed_at: string | null; comment_error: string | null }>();
        assert.equal(row?.comment_ended_at, row?.ended_at);
        assert.equal(row?.comment_claimed_at, null);
        assert.equal(row?.comment_error, null);
        h.at = new Date(NOW.getTime() + 11 * 60_000);
        await load();
        assert.equal(h.posted.length, 0);
      }
    });

    it('tries again after a 403 for a rate limit', async () => {
      await seedMerged();
      h.postFails = new GitHubRefused(403, 'Forbidden', 'You have exceeded a secondary rate limit');
      await load();
      h.at = new Date(NOW.getTime() + 11 * 60_000);
      await load();
      assert.equal(h.posted.length, 1);
    });

    it('keeps a failed post claimed for ten minutes, shows why on the board, then tries again', async () => {
      await seedMerged();
      h.postFails = new Error('GitHub said 502 Bad Gateway');
      await load();
      assert.equal(h.posted.length, 0);
      const row = await h.db.prepare('SELECT comment_claimed_at, comment_error FROM work').first<{ comment_claimed_at: string | null; comment_error: string | null }>();
      assert.equal(row?.comment_claimed_at, NOW_ISO);
      assert.equal(row?.comment_error, failure);

      h.at = new Date(NOW.getTime() + 9 * 60_000);
      assert.ok((await load()).includes(failure));
      assert.equal(h.posted.length, 0);

      h.at = new Date(NOW.getTime() + 11 * 60_000);
      await load();
      assert.equal(h.posted.length, 1);
      assert.ok(!(await load()).includes(failure));
      const after = await h.db.prepare('SELECT comment_error FROM work').first<{ comment_error: string | null }>();
      assert.equal(after?.comment_error, null);
    });

    it('posts a new comment on the PR that replaced the one the first comment is on', async () => {
      await h.db.prepare("UPDATE history_start SET at = '2026-01-01T00:00:00.000Z'").run();
      h.items = [facts({ number: 7 })];
      assert.equal((await call(h, 'claude', 'POST', '/api/status', { ...STATUS, number: 7 })).status, 200);
      await settle();
      h.items = [facts({ number: 7, closedAt: NOW_ISO })];
      await load();
      await load();
      assert.deepEqual(h.posted.map((p) => p.n), [7]);

      h.at = new Date(NOW.getTime() + 60 * 60_000);
      h.items = [facts({ number: 5 })];
      assert.equal((await call(h, 'claude', 'POST', '/api/status', { ...STATUS, noDesign: false, replaces: 7 })).status, 200);
      await settle();
      h.items = [facts({ number: 5, merged: true, closedAt: h.at.toISOString() })];
      await load();
      await load();
      assert.deepEqual(h.posted.map((p) => p.n), [7, 5]);
      assert.equal(h.edited.length, 0);
    });

    it('edits the comment it posted when the record ends again', async () => {
      await seedMerged();
      await call(h, 'owner', 'GET', '/api/board');
      await settle();
      assert.equal(h.posted.length, 1);
      await h.db.prepare("UPDATE work SET ended_at = '2026-11-21T00:00:00.000Z'").run();
      await call(h, 'owner', 'GET', '/api/board');
      await settle();
      assert.equal(h.posted.length, 1);
      assert.deepEqual(h.edited.map((e) => ({ repo: e.repo, id: e.id })), [{ repo: 'o/r', id: 77 }]);
      assert.match(h.edited[0]!.body, /\/history\/o\/r\/5/);
    });

    it('posts a new comment, and keeps its id, when the one it would edit was deleted on GitHub', async () => {
      await seedMerged();
      await load();
      assert.equal(h.posted.length, 1);
      await h.db.prepare("UPDATE work SET ended_at = '2026-11-21T00:00:00.000Z'").run();
      h.editFails = new GitHubRefused(404, 'Not Found');
      const errors = await load();
      assert.deepEqual(h.posted.map((p) => p.n), [5, 5]);
      assert.equal(h.edited.length, 0);
      assert.ok(!errors.some((e) => e.includes('closing comment')));
      const row = await h.db.prepare('SELECT comment_id, comment_number, comment_error FROM work').first();
      assert.deepEqual(row, { comment_id: 78, comment_number: 5, comment_error: null });
    });

    it('still fails an edit GitHub refuses for another reason', async () => {
      await seedMerged();
      await load();
      await h.db.prepare("UPDATE work SET ended_at = '2026-11-21T00:00:00.000Z'").run();
      h.editFails = new GitHubRefused(502, 'Bad Gateway');
      await load();
      assert.equal(h.posted.length, 1);
      const row = await h.db.prepare('SELECT comment_error FROM work').first<{ comment_error: string | null }>();
      assert.equal(row?.comment_error, "Couldn't edit the closing comment on o/r#5: GitHub said 502 Bad Gateway");
    });
  });

  describe('/api/board and the kept GitHub read', () => {
    const later = (ms: number) => new Date(NOW.getTime() + ms);
    type Page = { everything: { key: string; title: string | null }[]; errors: string[]; github: { readAt: string; refreshing: boolean } };
    async function load(): Promise<{ page: Page; timing: string | null }> {
      const res = await call(h, 'owner', 'GET', '/api/board');
      assert.equal(res.status, 200);
      return { page: (await res.json()) as Page, timing: res.headers.get('Server-Timing') };
    }
    /** Seeds a record, then clears what the status write queued and read. */
    async function seeded(): Promise<void> {
      await seedPaused(h);
      await Promise.all(h.waiting);
      h.labelCalls.length = 0;
      h.waiting.length = 0;
      h.askedExtra.length = 0;
    }
    async function finishBehind(): Promise<void> {
      while (h.waiting.length > 0) await Promise.all(h.waiting.splice(0));
    }

    it('with no kept read, reads GitHub and waits, keeps the read, and sets labels from it', async () => {
      await seeded();
      const { page, timing } = await load();
      assert.equal(h.askedExtra.length, 1);
      assert.deepEqual(page.github, { readAt: NOW_ISO, refreshing: false });
      assert.match(timing!, /^db;dur=\d+, github;dur=\d+;desc="read now"$/);
      await finishBehind();
      assert.equal(h.labelCalls.length, 1);
      const row = await h.db.prepare('SELECT read_at FROM github_read').first<{ read_at: string }>();
      assert.equal(row?.read_at, NOW_ISO);
    });

    it('answers from a kept read younger than a minute without reading GitHub or setting labels', async () => {
      await seeded();
      await load();
      await finishBehind();
      h.askedExtra.length = 0;
      h.labelCalls.length = 0;
      h.at = later(30_000);
      const { page, timing } = await load();
      assert.equal(h.askedExtra.length, 0);
      // Only the closing comments are queued, as on every load.
      assert.equal(h.waiting.length, 1);
      await finishBehind();
      assert.equal(h.labelCalls.length, 0);
      assert.deepEqual(page.github, { readAt: NOW_ISO, refreshing: false });
      assert.match(timing!, /desc="kept read, 30 s old"/);
    });

    it('answers at once from an older kept read, says a fresh read is on its way, and the fresh read replaces it', async () => {
      await seeded();
      h.items = [facts({ number: 5, title: 'Old title' })];
      await load();
      await finishBehind();
      h.askedExtra.length = 0;
      h.labelCalls.length = 0;
      h.items = [facts({ number: 5, title: 'New title' })];
      h.at = later(180_000);
      // GitHub is held shut, so this answer can only come back if it doesn't wait on GitHub.
      let release = () => {};
      h.hold = new Promise((r) => { release = r; });
      const { page, timing } = await load();
      assert.equal(page.everything[0]?.title, 'Old title');
      assert.deepEqual(page.github, { readAt: NOW_ISO, refreshing: true });
      assert.match(timing!, /desc="kept read, 180 s old, fresh read behind"/);
      release();
      await finishBehind();
      assert.equal(h.askedExtra.length, 1);
      // The labels the old facts called for were set already; the fresh read checks them again.
      assert.equal(h.labelCalls.length, 1);
      const next = await load();
      assert.equal(next.page.everything[0]?.title, 'New title');
      assert.deepEqual(next.page.github, { readAt: later(180_000).toISOString(), refreshing: false });
    });

    it('runs one fresh read at a time, and allows another 30 seconds after the last one started', async () => {
      await seeded();
      await load();
      await finishBehind();
      let release = () => {};
      h.hold = new Promise((r) => { release = r; });
      h.at = later(120_000);
      await load();
      h.at = later(149_000);
      await load();
      // Each load also queues the closing comments, so the fresh reads are what is queued beyond one per load.
      assert.equal(h.waiting.length - 2, 1);
      h.at = later(151_000);
      await load();
      assert.equal(h.waiting.length - 3, 2);
      release();
      await finishBehind();
    });

    it('does not let a slow fresh read replace one begun after it', async () => {
      await seeded();
      await load();
      await finishBehind();
      let release = () => {};
      h.hold = new Promise((r) => { release = r; });
      h.at = later(120_000);
      await load();
      h.hold = null;
      h.items = [facts({ number: 5, title: 'Later read' })];
      h.at = later(151_000);
      await load();
      await h.waiting[1];
      h.items = [facts({ number: 5, title: 'Slow read' })];
      release();
      await finishBehind();
      const { page } = await load();
      assert.equal(page.everything[0]?.title, 'Later read');
      assert.equal(page.github.readAt, later(151_000).toISOString());
    });

    it('sets labels from the records as they are once GitHub has answered, not as they were when the read began', async () => {
      await seeded();
      await load();
      await finishBehind();
      h.labelCalls.length = 0;
      let release = () => {};
      h.hold = new Promise((r) => { release = r; });
      h.at = later(120_000);
      await load();
      // The status is written straight to the database, since the status route would wait on the held GitHub read.
      await setStatus(h.db, { repo: 'o/r', n: 5 }, { gate: 'implementation', state: 'parked', ask: 'Waiting on a deploy', questions: [], toTest: null, reason: null, noDesign: false, headSha: null, isPr: true, issue: null, replaces: null }, NOW_ISO);
      release();
      await finishBehind();
      assert.equal(h.labelCalls.length, 1);
      assert.ok(h.labelCalls[0]!.add.includes('parked'));
    });

    it('reads fresh behind a young kept read that misses an item asked for now', async () => {
      await seeded();
      await load();
      await finishBehind();
      h.items = [facts({ number: 5 }), facts({ number: 6 })];
      await call(h, 'claude', 'POST', '/api/status', { ...STATUS, number: 6 });
      await finishBehind();
      const { page } = await load();
      assert.equal(page.github.refreshing, true);
      assert.deepEqual(page.everything.map((c) => c.key).sort(), ['o/r#5', 'o/r#6']);
      assert.equal(page.everything.find((c) => c.key === 'o/r#6')?.title, 'o/r#6');
      await finishBehind();
      const next = await load();
      assert.equal(next.page.github.refreshing, false);
      assert.equal(next.page.everything.find((c) => c.key === 'o/r#6')?.title, 'Item 6');
    });

    it('keeps the old facts when a fresh read gets nothing, and shows why', async () => {
      await seeded();
      h.items = [facts({ number: 5, title: 'Old title' })];
      await load();
      await finishBehind();
      h.items = [];
      h.githubErrors = ['GitHub said 401 Unauthorized'];
      h.at = later(120_000);
      await load();
      await finishBehind();
      const { page } = await load();
      assert.equal(page.everything[0]?.title, 'Old title');
      assert.deepEqual(page.errors, ['GitHub said 401 Unauthorized']);
      assert.deepEqual(page.github, { readAt: NOW_ISO, refreshing: true });
    });

    it('does not keep a first read that got nothing, so the next load tries again', async () => {
      await seeded();
      h.items = [];
      h.githubErrors = ['GitHub said 401 Unauthorized'];
      await load();
      await load();
      assert.equal(h.askedExtra.length, 2);
      assert.equal(await h.db.prepare('SELECT id FROM github_read').first(), null);
    });
  });

  describe("Claude's routes", () => {
    it('/api/ok confirms the status', async () => {
      await seedPaused(h);
      const res = await call(h, 'claude', 'POST', '/api/ok', { repo: 'o/r', number: 5 });
      const body = (await res.json()) as { record: { confirmedAt: string } };
      assert.equal(body.record.confirmedAt, NOW_ISO);
    });
    it('/api/work finds the record and its answers, or 404', async () => {
      const rec = await seedPaused(h);
      await call(h, 'owner', 'POST', '/api/answer', { repo: 'o/r', number: 5, version: rec.version, choices: { '1': 'gold' }, approval: null, note: '' });
      const res = await call(h, 'claude', 'GET', '/api/work?repo=o/r&number=5');
      const body = (await res.json()) as { record: { version: number }; answers: unknown[] };
      assert.equal(body.answers.length, 1);
      assert.equal((await call(h, 'claude', 'GET', '/api/work?repo=o/r&number=9')).status, 404);
    });
    it('lists unclaimed answers by ref or by age, and claims them', async () => {
      const rec = await seedPaused(h);
      await call(h, 'owner', 'POST', '/api/answer', { repo: 'o/r', number: 5, version: rec.version, choices: { '1': 'gold' }, approval: null, note: '' });
      const byRef = (await (await call(h, 'claude', 'POST', '/api/unclaimed', { refs: [{ repo: 'o/r', number: 5 }] })).json()) as unknown[];
      assert.equal(byRef.length, 1);
      assert.equal(((await (await call(h, 'claude', 'POST', '/api/unclaimed', { olderThanMs: 60_000 })).json()) as unknown[]).length, 0);
      const claimed = (await (await call(h, 'claude', 'POST', '/api/claim', { repo: 'o/r', number: 5, by: 'service' })).json()) as { record: { state: string }; answers: { id: number }[] };
      assert.equal(claimed.record.state, 'working');
      const mine = (await (await call(h, 'claude', 'GET', '/api/service-claims')).json()) as unknown[];
      assert.equal(mine.length, 1);
      const ans = claimed.answers.map((a) => a.id);
      assert.equal((await call(h, 'claude', 'POST', '/api/gave-up', { answerIds: ans, hint: 'look at the log' })).status, 200);
      assert.equal(((await (await call(h, 'claude', 'GET', '/api/service-claims')).json()) as unknown[]).length, 0);
    });
    it('/api/unclaim puts the answers back', async () => {
      const rec = await seedPaused(h);
      await call(h, 'owner', 'POST', '/api/answer', { repo: 'o/r', number: 5, version: rec.version, choices: { '1': 'gold' }, approval: null, note: '' });
      const claimed = (await (await call(h, 'claude', 'POST', '/api/claim', { repo: 'o/r', number: 5, by: 'session' })).json()) as { answers: { id: number }[] };
      const res = await call(h, 'claude', 'POST', '/api/unclaim', { answerIds: claimed.answers.map((a) => a.id) });
      assert.deepEqual(await res.json(), {});
      const again = (await (await call(h, 'claude', 'POST', '/api/unclaimed', { refs: [{ repo: 'o/r', number: 5 }] })).json()) as unknown[];
      assert.equal(again.length, 1);
    });
    it('/api/import brings in a record, and refuses a repeat with 409', async () => {
      h.items = [facts({ number: 7 })];
      await setStatus(h.db, { repo: 'o/r', n: 8 }, { gate: 'implementation', state: 'working', ask: 'a', questions: [], toTest: null, reason: null, noDesign: true, headSha: null, isPr: true, issue: null, replaces: null }, NOW_ISO);
      const record = {
        issue: null, pr: 7, hasDesign: false, gate: 'implementation', state: 'working', reached: 'implementation', ask: 'Imported', questions: [],
        toTest: null, backReason: null, approved: {}, rounds: { design: 0, implementation: 0, prep: 0 }, prepSha: null, turnSince: NOW_ISO,
        writtenAt: NOW_ISO, startedAt: NOW_ISO,
      };
      const res = await call(h, 'claude', 'POST', '/api/import', { repo: 'o/r', number: 7, record });
      assert.equal(res.status, 200);
      assert.equal(((await res.json()) as { record: { ask: string } }).record.ask, 'Imported');
      assert.equal((await call(h, 'claude', 'POST', '/api/import', { repo: 'o/r', number: 7, record })).status, 409);
    });
    it('/api/import refuses a record for another item, or one with a field missing or of the wrong kind, and stores nothing', async () => {
      const record = {
        issue: null, pr: 12, hasDesign: false, gate: 'implementation', state: 'working', reached: 'implementation', ask: 'Imported', questions: [],
        toTest: null, backReason: null, approved: {}, rounds: { design: 0, implementation: 0, prep: 0 }, prepSha: null, turnSince: NOW_ISO,
        writtenAt: NOW_ISO, startedAt: NOW_ISO,
      };
      const { rounds: _, ...noRounds } = record;
      const bad: [unknown, RegExp][] = [
        [{ ...record, pr: 13 }, /it is for #13 \(its PR\), not #12/],
        [{ ...record, pr: null }, /not #12/],
        [noRounds, /"rounds"/],
        [{ ...record, questions: [{ n: 1, text: 'Q?' }] }, /each question/],
        [{ ...record, approved: { prep: NOW_ISO } }, /"approved"/],
        [{ ...record, hasDesign: 'no' }, /"hasDesign"/],
        [{ ...record, turnSince: 'yesterday' }, /"turnSince" must be a time/],
      ];
      for (const [r, why] of bad) {
        const res = await call(h, 'claude', 'POST', '/api/import', { repo: 'o/r', number: 12, record: r });
        assert.equal(res.status, 409);
        assert.match(((await res.json()) as { error: string }).error, why);
      }
      assert.equal(await findWork(h.db, { repo: 'o/r', n: 12 }), null);
      assert.equal(await findWork(h.db, { repo: 'o/r', n: 13 }), null);
    });
  });
});

describe('opening a session in Rex', () => {
  let h: Harness;
  const ITEM = { repo: 'o/r', number: 5 };
  const press = () => call(h, 'owner', 'POST', '/api/open-in-rex', ITEM);
  const waitingAsks = async () => (await (await call(h, 'claude', 'GET', '/api/rex-requests')).json()) as { number: number; record: { pr: number } | null }[];
  const cardNow = async () => ((await (await call(h, 'owner', 'GET', '/api/board')).json()) as { everything: { rex: unknown }[] }).everything[0]!;
  const later = (minutes: number) => { h.at = new Date(NOW.getTime() + minutes * 60_000); };
  beforeEach(async () => {
    h = harness();
    await seedPaused(h);
    await call(h, 'claude', 'POST', '/api/service-look', { running: 0, max: 4, repos: ['o/r'] });
  });

  it('keeps the press for the service, which can take it once', async () => {
    expect((await cardNow()).rex).toEqual({ waitingSince: null, failure: null });
    const res = await press();
    expect(res.status).toBe(200);
    expect(((await res.json()) as { card: { rex: unknown } }).card.rex).toEqual({ waitingSince: NOW_ISO, failure: null });
    expect(await waitingAsks()).toMatchObject([{ number: 5, record: { pr: 5 } }]);
    const take = async () => (await call(h, 'claude', 'POST', '/api/rex-take', ITEM)).json();
    expect(await take()).toEqual({ taken: true });
    expect(await take()).toEqual({ taken: false });
    expect((await cardNow()).rex).toEqual({ waitingSince: null, failure: null });
  });

  it('shows why it failed until the next press, and keeps a press made meanwhile', async () => {
    const failed = () => call(h, 'claude', 'POST', '/api/rex-failed', { ...ITEM, failure: 'no Rex' });
    await failed();
    expect((await cardNow()).rex).toEqual({ waitingSince: null, failure: 'no Rex' });
    expect(await waitingAsks()).toEqual([]);
    await press();
    await failed();
    expect((await cardNow()).rex).toEqual({ waitingSince: NOW_ISO, failure: null });
  });

  it('drops a request nobody took within an hour, says so, and forgets it after a day', async () => {
    await press();
    later(61);
    expect(await waitingAsks()).toEqual([]);
    expect((await cardNow()).rex).toMatchObject({ waitingSince: null, failure: REX_EXPIRED });
    later(24 * 60 + 1);
    expect((await cardNow()).rex).toEqual({ waitingSince: null, failure: null });
  });

  it('works on a PR with no status, whose card has no record', async () => {
    h.items = [facts({ number: 5 }), facts({ number: 6 })];
    const res = await call(h, 'owner', 'POST', '/api/open-in-rex', { repo: 'o/r', number: 6 });
    expect(await res.json()).toMatchObject({ card: { key: 'o/r#6', version: null, rex: { waitingSince: NOW_ISO } } });
    expect(await waitingAsks()).toEqual([{ repo: 'o/r', number: 6, record: null }]);
  });

  it('is refused, and not offered, for a repo the Mac service doesn’t serve', async () => {
    await call(h, 'claude', 'POST', '/api/service-look', { running: 0, max: 4, repos: ['o/other'] });
    expect((await press()).status).toBe(409);
    expect(await waitingAsks()).toEqual([]);
    expect((await cardNow()).rex).toBeNull();
  });

  it('is for the owner to ask and for Claude to take', async () => {
    expect((await call(h, 'claude', 'POST', '/api/open-in-rex', ITEM)).status).toBe(403);
    expect((await call(h, 'owner', 'POST', '/api/rex-take', ITEM)).status).toBe(403);
  });
});
