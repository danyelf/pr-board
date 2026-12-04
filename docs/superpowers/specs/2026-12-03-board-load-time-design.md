# Why the board is slow to show anything, and what to do about it

Issue: danyelf/pr-board#46 ("lag is increasing: when I load the page, it churns for a while before I see anything. What's the slow part?").

![Where a fresh board load waits](../../mockups/board-load-timeline.png)

## What I measured

The page itself is an empty shell that says "Loading…" and asks the Worker for `/api/board`. Nothing is drawn until that one answer comes back. So the question is what `/api/board` waits on.

`/api/board` (`board` in `src/worker/api.ts`) reads the board's own database (five small queries), then reads GitHub, then answers. I ran the Worker's own GitHub read code (`fetchFacts` and `fetchBacklogIssues` in `src/worker/github.ts`) from the Mac with a stopwatch around every request. The scripts are in `docs/timing/`. Four runs with today's items took **3.1 to 3.9 seconds**, every bit of it waiting on GitHub, in four steps that run one after another:

1. **The list of repos** (0.4 to 0.7 s). One GraphQL query for every repo pushed to in the last 60 days.
2. **Open PRs and the board's items** (1.5 to 2.1 s). One GraphQL query per five repos, and the batches run one after another. Each PR comes with its last 20 comments in full, its merge state and its checks. For torahmap's 4 open PRs this is 158 KB, of which about 140 KB is comment text, read only to find a preview link. The board's own items are then asked for a second time in the same query, even when they are open PRs already in the list, which is why the batch is 322 KB rather than 158 KB.
3. **"Is this PR behind main?"** (0.4 to 0.7 s). One REST request per open PR, up to 20, in parallel. Each one downloads the whole comparison, files and diffs included (up to 270 KB each), to read one number.
4. **The backlog's open issues** (0.5 to 0.7 s). Its own query, started only after the first three are done.

No single field is the problem. Leaving out the comments, the merge state or the checks each saves 0.2 to 0.4 s on torahmap's query; leaving out all three takes it from about 1.1 s to 0.45 s.

**Why it is getting worse.** The time grows with the number of repos (another batch of five for each five), with the number of open PRs (more comparisons, longer queries), and with the length of PR comment threads. The second run in the picture adds six busy DataRecce repos: 8.7 s, with two batches back to back and 20 comparisons.

**The cache rarely helps when you open the page.** The Worker keeps a GitHub read for 60 seconds, but the keep is tied to the clock minute, not to when the read was made. Opening the page after a minute or more of nobody looking always waits for a full read. The page refreshes every 30 seconds, so while it is open about every other refresh is a full read too (that part is invisible, since the old board stays on screen).

**What I couldn't measure.** I timed from the Mac with danyel-claude's token, not from Cloudflare with the Worker's token. The live `/api/board` only answers to you, and the permission check (rightly) wouldn't let me read your own GitHub token from the keychain to stand in for it. So I don't know which repos the live board actually reads; the DataRecce run shows what happens if it reads those. Cloudflare's own time to reach GitHub, the database queries and the Cloudflare Access sign-in are not in these numbers. The database part is five small queries and should be tens of milliseconds.

## Goals

- The board shows up within about a second of opening the page, however many repos and PRs there are.
- Nothing shown becomes wrong. GitHub facts may be a little old for a few seconds, and the page says so while they are.

Non-goals: the Mac service's own GitHub reads (#11, set aside for later); changing what the board shows.

Anti-goal: labels written from old facts. Today the Worker only sets labels after a fresh read, and that stays.

## Approaches

**A. Show the last GitHub read at once, and fetch a fresh one behind it (recommended).** The Worker keeps the most recent GitHub read with the time it was made, and `/api/board` answers straight away from that, with no time limit. If it is older than 60 seconds, the Worker starts a fresh read in the background (Cloudflare's `waitUntil`, which the Worker already uses for labels) and the answer says "these facts are from 3 minutes ago, a fresh read is on its way". The page draws the board, shows that line, and asks again a few seconds later, by which time the fresh read is in. The first sight of the board then costs the database queries and nothing from GitHub. It also stops growing with the number of repos. Cost: for a few seconds after you open the page, the GitHub facts (titles, checks, merge state) may be minutes or hours old; the board's own statuses and answers are always current, since they come from the database. A card whose item was added since the last read shows without its title until the fresh read lands.

**B. Make the GitHub read itself faster.** Run the batches of five repos at the same time instead of one after another, and the backlog query alongside them; stop asking for board items that are already in the open-PR list; ask for the "behind main?" numbers in one GraphQL query (GitHub's GraphQL API can compare two branches and give just the count) instead of up to 20 full downloads; ask for fewer comments. From the measurements, roughly 3.5 s becomes about 1.5 to 2 s today, and the 10-repo case drops from 8.7 s to about 3 s. It still grows with repos and PRs, just more slowly, and you still look at "Loading…" for those seconds.

**C. Both.** A makes opening the page fast; B makes the fresh read behind it land sooner and cost GitHub less.

Dropped: **a timer on the Worker that reads GitHub every minute whether anyone looks or not.** It gives the same first sight as A, but reads GitHub all day for a page you look at a few times, and it still needs A's "show what's kept" part.

My recommendation is A, with the two cheapest pieces of B: running the batches and the backlog at the same time (a few lines in `fetchFacts` and `board`), and the single "behind main?" query. The rest of B (fewer comments, not asking twice) can wait until it's needed. This is question 1 on the board.

## The design (A, with parallel reads and the single comparison query)

**Keeping the last read.** A new one-row table in the board's database holds the last GitHub read as JSON (the facts and the error lines) and when it was made. I'd keep it in the database rather than in Cloudflare's cache as today: the cache is kept separately in each Cloudflare data centre and can be thrown away at any time, and then the first load would be slow again (question 2). The cache-by-clock-minute in `makeFactsLoader` (`src/worker/index.ts`) goes away.

**Answering `/api/board`.**
- A kept read younger than 60 seconds: answer from it, as today.
- An older kept read: answer from it at once, mark the answer with the read's time and "refreshing", and start a fresh read in the background. Only one background read at a time: the row records when one started, and another isn't started within 30 seconds of it.
- No kept read at all (the first load ever, or after the kept items changed in a way the read can't cover): read GitHub and wait, as today.
- A fresh read that finishes replaces the row and queues the label changes, as a fresh read does today.
- Items the kept read doesn't cover (a card created since): shown as they are today when GitHub didn't send their facts, and counted as a reason to read fresh.

**What the page shows.** While the answer is marked "refreshing", the status line under the title reads "GitHub facts from 3 minutes ago; refreshing…" instead of "Updated 10:41", and the page asks again after 5 seconds rather than waiting the usual 30 (question 3). Nothing else changes.

**Closing finished records.** Today `board` closes a record when the facts say its PR merged or its issue closed. Old facts can only say that about things that really did merge or close, so this stays as it is.

**Faster fresh reads.** In `fetchFacts`, the batches of five repos run at the same time; in `board`, the backlog query starts alongside the facts read rather than after it. The up-to-20 comparison downloads become one GraphQL query asking each repo's base branch how far behind each PR branch is, with the same limit of 20.

**Timing you can see.** `/api/board` answers carry a `Server-Timing` header with the time spent on the database, on GitHub, and whether the answer came from the kept read. Your browser's developer tools show it under Network → Timing, which gives the live numbers I couldn't get from the Mac (question 4).

**Testing.** Unit tests for the kept-read rules (fresh, old, none, one background read at a time) with a fake clock and a fake GitHub, as the existing loader tests do. Then a local board with the dummy token: the page shows the board at once from a kept read loaded into the scratch database, with the "refreshing" line.

## Left to the builder

The exact wording of the status line, the table and column names, and how the page's early second request fits with its 30-second timer.
