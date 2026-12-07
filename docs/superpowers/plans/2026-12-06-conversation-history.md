# Conversation History Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every piece of work gets a history page showing what Claude asked and what the owner answered, round by round, and one GitHub comment holding that exchange when the work ends.

**Architecture:** Each `status` log row starts saving the questions, testing notes and reason. A pure builder (`src/shared/history.ts`) turns a record's log rows and answers into a list of entries; the history page (`/history/<owner>/<repo>/<n>`, its own page bundle) and the closing comment (`src/worker/history-comment.ts`) are both drawn from that list. The board's page load, which already ends merged or closed records, also posts or edits the closing comment.

**Tech Stack:** Cloudflare Worker + D1, TypeScript run directly by Node 24, vitest, esbuild for the page.

**Spec:** `docs/superpowers/specs/2026-12-06-conversation-history-design.md`

## Global Constraints

- pnpm only. `pnpm test`, `pnpm typecheck` must both pass before every commit.
- No ticket or stage references in code comments.
- Never write the owner's name or login into code: use `OWNER_NAME` and `BOARD_URL` from `src/shared/config.ts` (the tests swap in a config with owner "Sam" and board `https://board.example.test`).
- Every element on a page is made with `el` from `src/page/el.ts`, so text from Claude, GitHub or the owner is always shown as text.
- Database changes go in a new migration, `migrations/0007_history.sql`.
- Each store write is one `db.batch`, guarded in SQL (see the header of `src/worker/store.ts`).
- Comments are posted with the Worker's `GITHUB_TOKEN` (danyel-claude's). Nothing is posted to GitHub until a record ends.
- Only records that end at or after the time the migration runs get a comment.

## Review Focus

1. **A note or question that mentions `@someone`.** GitHub would notify that person when the comment is posted. Expect the comment to break every `@` so no one is notified (test in Task 5).
2. **A very long exchange.** GitHub refuses comment bodies over 65,536 characters. Expect the comment to drop the oldest rounds and say so, with the link to the history page (test in Task 5).
3. **Two board loads at the same moment after a merge.** Expect exactly one comment (test in Task 6).
4. **HTML or markdown in a note or ask on the history page.** Expect it shown as literal text (test in Task 4).
5. **A history address for an item the board has never had.** Expect the page to say there is no history for it, not a blank page or an error trace (test in Task 3).

---

### Task 1: Save everything Claude said in each status

**Files:**
- Modify: `src/worker/store.ts:209` and `:233` (the two `logStmt(... 'status' ...)` calls in `setStatus`), and `:535` (`importWork`'s switch-over row)
- Test: `test/store.test.ts`

**Interfaces:**
- Produces: every `status` log row's `change` JSON (and the `switch-over` row's) now also holds `questions: Question[]`, `toTest: string | null`, `backReason: string | null`, taken from the new record fields `f`. `ok` rows (`confirmed: true`) are unchanged.

- [ ] **Step 1: Write the failing test** in `describe('setStatus and findWork')`:

```ts
it('logs the questions, testing notes and reason with each status', async () => {
  const { record } = await setStatus(db, PR, input({ toTest: 'Tried it' }), T0);
  const change = JSON.parse((await logs(db, record.id))[0]!.change);
  expect(change.questions).toEqual([{ n: 1, text: 'Colour?', choices: ['red', 'green'], defaultChoice: 'red' }]);
  expect(change.toTest).toBe('Tried it');
  expect(change.backReason).toBeNull();
});
```

Add a second test that writes a design status, approves it with `addAnswer(... { approval: 'approve, build it', choices: {} ...})` against a handed-off design, moves to implementation, then back to design with `reason: 'Wrong shape'`, and asserts the last status row's `backReason` is `'Wrong shape'`.

- [ ] **Step 2:** `pnpm test test/store.test.ts` — the new tests fail (`change.questions` undefined).
- [ ] **Step 3:** Add `questions: f.questions, toTest: f.toTest, backReason: f.backReason` to the three log objects.
- [ ] **Step 4:** `pnpm test` and `pnpm typecheck` pass.
- [ ] **Step 5:** Commit: `Save the questions, testing notes and reason with every status in the log`.

---

### Task 2: Migration and reading a whole item's history

**Files:**
- Create: `migrations/0007_history.sql`
- Modify: `src/worker/store.ts` (new exports at the end)
- Test: `test/store.test.ts`

**Interfaces:**
- Produces, in `store.ts`:
  - `export interface LogEntry { at: string; actor: string; change: Record<string, unknown> }`
  - `export interface RecordHistory { record: WorkRecord; log: LogEntry[]; answers: AnswerRow[] }`
  - `export async function historyFor(db: Db, ref: ItemRef): Promise<RecordHistory[]>` — every record (open or ended) whose `pr` or `issue` is `ref.n` in `ref.repo`, newest record first; each with all its log rows (`ORDER BY id`) and all its answers (`ORDER BY id`). Empty list when there are none.
- The migration:

```sql
-- The closing comment each record gets on GitHub once it ends, and since when records get one.
ALTER TABLE work ADD COLUMN comment_id INTEGER;
-- The ended_at the posted comment covers; a reopened record that ends again differs, and its comment is edited.
ALTER TABLE work ADD COLUMN comment_ended_at TEXT;
-- Set while a board load is posting, so two loads at once can't both post.
ALTER TABLE work ADD COLUMN comment_claimed_at TEXT;
CREATE TABLE history_start (at TEXT NOT NULL);
INSERT INTO history_start (at) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
```

`toRecord` and `WorkRecord` are not changed: the comment columns are read only by Task 6's functions.

- [ ] **Step 1: Write the failing tests** in a new `describe('historyFor')`:
  - `returns nothing for an item the board never had` → `expect(await historyFor(db, PR)).toEqual([])`.
  - `returns every log row and every answer, not only the current version's`: set (v1, paused), answer v1, set (v2, handed-off), then `historyFor` → one entry, `log.map(l => l.actor)` equals `['status', 'answer', 'status']`, `answers.length === 1`, and `log[0].change.questions` is set.
  - `finds a record by its issue as well as its PR, and ended records too, newest first`: a record on PR 5 with `issue: 3`, `endWork(... 'closed' ...)`, then a new status on PR 5 is refused-or-new as the store does; simplest: end it, then `setStatus` on issue `{repo:'o/r', n: 3}` with `isPr: false` to make a second record; `historyFor(db, {repo:'o/r', n: 3})` returns two, the newer first.
- [ ] **Step 2:** Run; they fail (`historyFor` not exported).
- [ ] **Step 3:** Write the migration and `historyFor`.
- [ ] **Step 4:** `pnpm test`, `pnpm typecheck` pass.
- [ ] **Step 5:** Commit: `Read a whole item's history, and add the columns for the closing comment`.

---

### Task 3: Build the history from the log and answers

**Files:**
- Create: `src/shared/history.ts`
- Test: `test/history.test.ts`

**Interfaces:**
- Consumes: `RecordHistory` (Task 2) — import the type only; `history.ts` must not import worker code, so declare a structural type `HistorySource = { record: WorkRecord; log: { at: string; actor: string; change: Record<string, unknown> }[]; answers: AnswerRow[] }` that `RecordHistory` satisfies.
- Produces:

```ts
export type HistoryEntry =
  | { kind: 'status'; at: string; gate: Gate; state: State; ask: string; questions: Question[] | null; toTest: string | null; backReason: string | null; replaces: number | null }
  | { kind: 'answer'; at: string; approval: string | null; picks: { n: number; question: string | null; choice: string; defaultChoice: string | null; tookDefault: boolean | null }[]; note: string; rebase: boolean }
  | { kind: 'event'; at: string; text: string };

export interface RecordHistoryView {
  repo: string; number: number; startedAt: string; endedAt: string | null; endedHow: 'merged' | 'closed' | null;
  rounds: { gate: Gate; at: string; entries: HistoryEntry[] }[];
  /** True when some status before the log kept questions answers questions whose wording is lost. */
  olderQuestionsLost: boolean;
}

export function buildHistory(src: HistorySource): RecordHistoryView;
```

Rules:
- A `status` row with `change.confirmed` is skipped. A `status` row without `change.questions` gives `questions: null`. A `switch-over` row gives a status entry from `change.imported` and `change.ask`.
- An answer's picks: look up the `status` row whose `change.to.version` (or the switch-over's `imported.version`) equals the answer's `version`; `question`, `defaultChoice` and `tookDefault` are `null` when that row has no questions. Set `olderQuestionsLost` when any answer has a pick with `question === null`.
- Answers come from `src.answers` (they carry the note); the `answer` log rows are not used for content.
- Events, with plain text: `claim` → "A session picked up the answers" / "The Mac service picked up the answers" (`by`); `service` with `gaveUp` → "The session gave up"; `start-again` → "You started it again on the Mac"; `service` with `unclaimed` is skipped; the end row (`change.ended`) → "Merged" / "Closed".
- Entries are merged in time order (answers by `at`, log rows by `at`, log before answer on a tie). A new round starts at each status entry whose gate differs from the previous status's gate, or that follows an answer; the round's `gate` and `at` are that status's.

- [ ] **Step 1: Write the failing tests** using hand-made `HistorySource` objects (no database):
  - `matches an answer to the question it answered by version`: status v1 with question 2 "Show the Hebrew? (**no** | yes)", answer v1 `{ '2': 'yes' }` → pick `{ n: 2, question: 'Show the Hebrew?', choice: 'yes', defaultChoice: 'no', tookDefault: false }`.
  - `shows an older answer without its question and says so`: status v1 log row with no `questions`, answer v1 `{ '1': 'red' }` → pick `question: null`, `olderQuestionsLost: true`.
  - `groups a status with the answers that follow it, and starts a round when the gate changes`: design paused v1, answer, design handed-off v2, approval answer, implementation working v3 → rounds' gates `['design', 'design', 'implementation']`.
  - `skips confirmations and unclaims, and names the end`: an `ok` row and an `unclaimed` row produce nothing; an `ended: 'merged'` row gives event text `'Merged'`.
- [ ] **Step 2:** `pnpm test test/history.test.ts` fails.
- [ ] **Step 3:** Implement `buildHistory`.
- [ ] **Step 4:** `pnpm test`, `pnpm typecheck` pass.
- [ ] **Step 5:** Commit: `Build a piece of work's history from its log and answers`.

---

### Task 4: The history page

**Files:**
- Modify: `src/worker/api.ts` (new owner GET route `/api/history`), `src/worker/index.ts` (serve a shell for `/history/…`), `package.json` (`build:page` also bundles the history page), `src/page/app.css`, `src/page/draw.ts` (`links()` adds the History link)
- Create: `src/page/history.ts` (entry: reads the address, fetches, draws), `src/page/history-draw.ts` (`drawHistory`)
- Test: `test/api.test.ts`, `test/worker.test.ts`, `test/page.test.ts`

**Interfaces:**
- Consumes: `historyFor` (Task 2), `buildHistory` (Task 3).
- Produces:
  - `GET /api/history?repo=<owner/repo>&number=<n>` (owner only) → `200 { repo, number, title: string | null, url: string, records: RecordHistoryView[] }`; `404 { error: '<repo>#<n> has no history on the board' }` when `historyFor` is empty. `title` and `url` come from `deps.facts(env, [], [ref])` (url falls back to `https://github.com/<repo>/issues/<n>`, which GitHub redirects for PRs); a failed read leaves `title: null`.
  - `export const historyPath = (repo: string, n: number) => \`/history/${repo}/${n}\`` in `src/shared/history.ts`.
  - `export function drawHistory(doc: Document, h: HistoryPage): HTMLElement` in `src/page/history-draw.ts`, where `HistoryPage` is the 200 body's type (export it from `src/shared/history.ts`).
- The Worker serves `HISTORY_SHELL` (same as `SHELL` but `<title>PR Board history</title>` and `/history.js`) for `GET /history/<owner>/<repo>/<n>` with a matching pattern `^/history/[^/]+/[^/]+/\d+$`; anything else under `/history/` is 404.
- `build:page`: `esbuild src/page/main.ts src/page/history.ts --bundle --format=esm --target=es2022 --outdir=dist/page --entry-names=[name]` then rename `main.js` → `app.js`, or keep two esbuild commands joined with `&&` (implementer's choice; `dist/page/app.js` and `dist/page/history.js` must both exist).
- Look (as in the mockup B): top line with `#<n> <title>` linked to GitHub, repo, "open / merged / closed", "Back to the board" (`/`). Each record a section headed "Started <date>"; each round headed "<Gate name> · <date>"; status entries in a block with class `said` (blue left border, `var(--claude)`), answers in `reply` (amber, `var(--owner)`), events as small muted lines. The `olderQuestionsLost` notice once at the top: "Questions from before this page existed weren't saved; only the answers to them are shown." A pick with `question === null` reads "Question 2 → yes"; otherwise "Show the Hebrew? → yes (the default)" when `tookDefault`.
- Card link: in `links()` in `draw.ts`, when `c.version !== null`, add `link(doc, historyPath(c.repo, c.number), 'History')`.

- [ ] **Step 1: Write the failing tests:**
  - `api.test.ts`: `GET /api/history` for an item with a paused status and an answer returns 200 with `records[0].rounds[0].entries` holding a status and an answer; for an unknown item returns 404 with that error; called as `claude` returns 403.
  - `worker.test.ts`: `GET /history/o/r/5` returns 200 HTML containing `/history.js`; `GET /history/o/r/x` returns 404.
  - `page.test.ts`: `drawHistory` with a note `'<b>bold</b> @sam'` shows that exact string as a text node and makes no `b` element; a pick with `question: null` shows "Question 2 → yes"; `drawCard` of a card with a version has a link whose href is `/history/o/r/5`.
- [ ] **Step 2:** `pnpm test` — the new tests fail.
- [ ] **Step 3:** Implement the route, the shell, the page entry, `drawHistory`, the CSS and the card link.
- [ ] **Step 4:** `pnpm test`, `pnpm typecheck`, `pnpm build:page` pass, and `dist/page/history.js` exists.
- [ ] **Step 5:** Commit: `A history page for each piece of work, linked from its card`.

---

### Task 5: The closing comment's text

**Files:**
- Create: `src/worker/history-comment.ts`
- Test: `test/history-comment.test.ts`

**Interfaces:**
- Consumes: `RecordHistoryView` (Task 3), `historyPath` (Task 4), `OWNER_NAME`, `BOARD_URL`.
- Produces: `export function commentBody(h: RecordHistoryView, max = 65_000): string`.

Content, as GitHub markdown:
- First line: `**PR Board: the decisions on this work** (<N> rounds, <first date> to <last date>)`.
- Per round: `#### <Gate name> · <Mon D>` then a bullet list: each status's ask (`Asked: …` for paused, `Handed off: …` for handed-off, else `Status: …`), its reason if any (`Sent back: …`), each answer pick as `<question> → **<choice>**` plus ` (the default)` or ` (the default was <default>)` when known, else `Question <n> → **<choice>**`, the approval as `→ **<approval>**`, and `<OWNER_NAME>'s note: "<note>"`. Events are left out.
- Last line: `Full history: <BOARD_URL><historyPath(repo, number)>`.
- Every `@` in text that came from Claude or the owner becomes `@` followed by U+200B (zero-width space), so GitHub notifies no one.
- When the body would be longer than `max`, drop whole rounds from the oldest end until it fits, and put `_<K> earlier rounds are on the history page._` after the first line.

- [ ] **Step 1: Write the failing tests:**
  - `lists each pick against its question and says whether it was the default` (uses the Hebrew example; expects `Show the Hebrew? → **yes** (the default was no)` and `Sam's note: "No nikud"`).
  - `ends with the link to the history page` → ends with `Full history: https://board.example.test/history/o/r/5`.
  - `breaks every @ so no one is notified` → a note `'ask @alice'` appears as `'ask @​alice'` and the body contains no `@alice`.
  - `drops the oldest rounds to fit and says how many` → with `max` = 400 and five rounds, body length ≤ 400 and contains `earlier rounds are on the history page`.
- [ ] **Step 2:** fails. **Step 3:** implement. **Step 4:** `pnpm test`, `pnpm typecheck` pass.
- [ ] **Step 5:** Commit: `The text of the closing comment`.

---

### Task 6: Post or edit the closing comment when work ends

**Files:**
- Modify: `src/worker/github.ts` (two functions), `src/worker/store.ts` (three functions), `src/worker/api.ts` (`ApiDeps`, `board()`), `src/worker/index.ts` (wire the deps), `README.md` (the "never posts as anyone" sentence)
- Test: `test/github.test.ts`, `test/store.test.ts`, `test/api.test.ts`

**Interfaces:**
- `github.ts`:
  - `export async function postComment(token: string, repo: string, n: number, body: string, fetchFn?: typeof fetch): Promise<number>` — `POST /repos/{owner}/{repo}/issues/{n}/comments`, returns the comment's `id`; throws `GitHubRefused` on a non-OK reply.
  - `export async function editComment(token: string, repo: string, id: number, body: string, fetchFn?: typeof fetch): Promise<void>` — `PATCH /repos/{owner}/{repo}/issues/comments/{id}`.
- `store.ts`:
  - `export async function commentsDue(db: Db): Promise<{ id: number; repo: string; number: number; commentId: number | null; endedAt: string }[]>` — records with `ended_at >= (SELECT at FROM history_start)` and `(comment_ended_at IS NULL OR comment_ended_at <> ended_at)`; `number` is `pr ?? issue`.
  - `export async function claimComment(db: Db, workId: number, endedAt: string, now: string, staleBefore: string): Promise<boolean>` — one guarded `UPDATE … SET comment_claimed_at = ? WHERE id = ? AND ended_at = ? AND (comment_claimed_at IS NULL OR comment_claimed_at < ?) RETURNING id`; true when it took the claim.
  - `export async function commentDone(db: Db, workId: number, commentId: number | null, endedAt: string): Promise<void>` — with a number: sets `comment_id`, `comment_ended_at = endedAt`, clears the claim. With `null` (the post failed): only clears the claim.
- `api.ts`: `ApiDeps` gains `postComment: typeof postComment; editComment: typeof editComment`. A new `async function postClosingComments(env, deps): Promise<void>` that, for each `commentsDue` row, claims it (stale after 10 minutes), builds the body from `buildHistory` of the matching `historyFor(...)` record (by `record.id`), posts (or edits when `commentId !== null`), and calls `commentDone`; any error calls `commentDone(…, null, …)` and goes on to the next. Never throws. `board()` calls `deps.waitUntil(postClosingComments(env, deps))` after its `endWork` loop, on every load, so a missed post is retried on a later load.
- README: replace "it never posts as anyone" with a sentence saying it posts one comment on each piece of work when it ends, holding the questions and answers, as danyel-claude.

- [ ] **Step 1: Write the failing tests:**
  - `github.test.ts`: `postComment` sends a POST to `…/repos/o/r/issues/5/comments` with `{ body }` and returns the id from `{ id: 77 }`; `editComment` sends a PATCH to `…/issues/comments/77`; a 403 reply throws.
  - `store.test.ts`: `commentsDue` leaves out a record that ended before `history_start` (set `history_start.at` in the test with an UPDATE) and an open record; `claimComment` twice with the same `now` returns true then false; a claim older than `staleBefore` can be taken again; after `commentDone(…, 77, endedAt)` the record is no longer due; after reopening (status with `replaces`) and ending again, it is due again with `commentId: 77`.
  - `api.test.ts`: a merged item (`facts({ number: 5, merged: true })`) — two `GET /api/board` calls at once, then awaiting `h.waiting` → `postComment` called exactly once, with a body containing the history link; a `postComment` that throws the first time → a later board load posts it; a record already commented whose `ended_at` changes → `editComment` called with id 77, `postComment` not called.
- [ ] **Step 2:** fails. **Step 3:** implement and wire `postComment`/`editComment` into `makeHandler` deps (as `setLabels` is). **Step 4:** `pnpm test`, `pnpm typecheck` pass.
- [ ] **Step 5:** Commit: `Post the exchange as one GitHub comment when work ends`.

---

### Task 7: Test it as a person would

Follow CLAUDE.md's "Testing a change yourself".

- [ ] **Step 1:** Scratch board: `mktemp -d /tmp/pr-board-test.XXXX`; `.dev.vars` in the worktree with `GITHUB_TOKEN=dummy` and `ALLOW_LOCAL=1`; apply migrations; load `test/fixtures/seed.sql`; start `pnpm dev --persist-to <scratch>` in the background and read its port.
- [ ] **Step 2:** Give PR 573 a history: with `wrangler d1 execute … --command`, insert `status` log rows that hold questions (as Task 1 writes them) and an answer row with a note, plus one older status row without questions.
- [ ] **Step 3:** Headless Chrome screenshots of `/` (the card's History link) and `/history/<repo>/573` (both the matched question and the "Question N" fallback, and the notice). Check by eye; save the PNGs for the PR.
- [ ] **Step 4:** Print one `commentBody` for that record (a small script under the scratchpad that imports `src/worker/history-comment.ts`; run with `node`) and read it.
- [ ] **Step 5:** Write the **Tested** section in the PR description with the screenshots, and under "Not checked": posting the real comment (the dummy token can't, and a real post would write to GitHub).
