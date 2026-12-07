# Seeing the whole conversation on a piece of work

Issue: danyelf/pr-board#30.

## Why

Answers and statuses reach Danyel without their context. A card says "I did #2, but without the vowels", and nothing on the board says what question 2 was. He also finds himself going back and forth on a decision because he can't see what he already decided. He wants to see, for each piece of work, what Claude asked and what he answered, in order.

He also expects the board might go away one day; only GitHub is archival. So the record has to end up on GitHub too.

## What is saved today

- The `log` table gets a row for every status Claude writes, but each row holds only the gate, the state, the version and the one-line ask. The questions, the testing notes (`to_test`) and the reason for a move back (`back_reason`) are not saved: each new status overwrites them in the `work` row.
- The `answer` table holds every answer in full: the choices, the approval and the note. Choices are saved by question number (`{"2": "yes"}`), so once the questions are replaced, an old answer no longer says what it answered.
- Nothing on the page reads the log.

## Goals

1. Every status keeps, from now on, everything Claude said in it: gate, state, ask, questions (with their choices and default), testing notes and the reason for a move back.
2. Each piece of work has a **history page** with its own web address, showing the exchange round by round, oldest first: what Claude said, and what Danyel answered (choices shown against the question's text, the approval, the note).
3. Each card on the board has a link to its history page.
4. When a piece of work ends (merged or closed), the board posts **one comment** on GitHub holding the whole exchange, with a link to the history page.

## Non-goals

- Rebuilding history from before this change. Danyel is fine without it. Older rounds show what the log has (gate, state, ask, and the answers) and the page says the wording of older questions wasn't saved.
- The GitHub comment thread of the issue or PR. The history page links to it, but doesn't show it.
- The Claude chat sessions themselves.
- Showing the history inside the card on the board (considered and not chosen; see Approaches).

## Anti-goals

- Noise on the PR while work is in progress. Nothing is posted to GitHub until the work ends.
- A history that can disagree with what the board did. The page and the comment are both built from the same saved rows.

## Approaches considered

- **A. History inside the card.** A link expands the rounds on the board. Context sits right beside the ask, but it makes long cards longer, and it vanishes when the card leaves the board.
- **B. History on its own page (chosen).** It keeps the board compact, has its own address so it still works after the card leaves the board, and a PR or comment can link to it. It costs one more click.
- **C. A GitHub comment for every round.** Archival from the start, but it adds noise to every PR while the work is going on, and it publishes notes as they are written.

Danyel chose B, with one GitHub comment at the end for the archive (a narrow form of C).

![The two layouts Danyel compared, and the closing comment. He picked B, the history on its own page.](2026-12-06-conversation-history-mockup.png)

## Design

### Saving what Claude said

Each `status` log row gains the fields the `work` row would otherwise overwrite: `questions` (as parsed: number, text, choices, default), `toTest` and `backReason`. These are added to the JSON in `log.change`; no new table is needed. `ok` (confirm) rows stay as they are.

### Rounds

The history page is a list of entries in time order, built from the log and the answer table of the record:

- **Claude said:** each `status` row: when, gate and state, ask, questions with choices (the default marked), testing notes, reason for a move back, and "replaces PR #N" when set.
- **Danyel answered:** each answer: when, the approval if any, each choice shown as "question text → choice", and the note. The question text comes from the `status` row whose new version equals the answer's version. Every status raises the version by one, and an answer carries the version it answered, so the match is exact.
- **Other events**, shown smaller: claims by a session or the Mac service, give-ups, "started again", and the end (merged or closed).

A "round" heading groups a status with the answers that followed it, labelled by gate and date.

An answer whose question text wasn't saved (older than this change) shows "question 2 → yes" and the page shows once, at the top: "Questions before Dec 6, 2026 weren't saved; only the answers to them."

### The history page

- Its address is built from the item, for example `/history/danyelf/torahmap/612`, where the number is the PR, or the issue when there is no PR. Both the PR's number and its issue's number lead to the same record.
- It works for open and ended records. If an item has had several records (closed, then started again), the page shows each one, newest first.
- The top line shows the repo and number, the title (from GitHub, when available), whether the work is open, merged or closed, a link to the item on GitHub and a link back to the board.
- The same access rules as the board apply.
- Look: as in the mockup Danyel picked (B). Blue for what Claude said, amber for what Danyel answered, matching the board's colours.

### The link on the card

Each card with a record gets a "History" link, beside its PR and Issue links, that opens the history page. (Claude's call: no round count on the link, since the card doesn't hold one and counting would mean reading the log for every card.)

### The comment on GitHub at the end

- When the board marks a record ended (today in `api.ts` when it sees the PR merged or the item closed), it posts one comment, as danyel-claude, on the PR, or on the issue when there is no PR.
- The comment holds every round as headed lists: what Claude asked, what Danyel picked (with "(the default)" when he took it), his note, and the approvals. It ends with a link to the history page.
- **One comment per record** (Claude's call). A record that is closed and then reopened is the same `work` row, so it keeps its comment: when it ends again, the board edits that comment to hold the whole exchange. Work that starts as a new record on the same item gets its own comment.
- The `work` row gets a new column for the comment's id (new migration), so a reload doesn't post twice.
- **Only records that end after this ships get a comment** (Claude's call): older records would be mostly gaps, since their questions weren't saved. The cutoff is the date the migration runs.
- **Posting and retrying** (Claude's call): before posting, the board marks the record in one guarded update, so two page loads at once can't both post. If the post fails, the mark is cleared. Each board load also looks for ended records after the cutoff that have no comment yet and posts for them, so a missed post is picked up later.
- On public repos the comment makes Danyel's notes public. That's accepted.
- The README's line that the Worker "never posts as anyone" changes to say it posts this one comment.

## Constraints

- Cloudflare Worker with D1, as now. Changes to the database go in a new migration.
- The Worker's GitHub token is danyel-claude's; it can write issue and PR comments already (it sets labels with it).
- Testing follows the project's CLAUDE.md: scratch database, dummy token, seed data. With the dummy token the comment can't be posted, so the comment's text is tested as a function and posting is under "Not checked".

## Left to the builder

- The exact address scheme and how the page is served (a new route in the Worker beside the board's page).
- How rounds are grouped when Claude writes several statuses in a row with no answer between them.
- The comment's exact wording and formatting, within the content above.
