# The Stop hook stops asking about finished and not-started items

Issue: danyelf/pr-board#25. A small change, to `hooks/status-check.ts` and its tests.

## The problem

The Stop hook (`hooks/status-check.ts`) ends each turn by checking every PR or issue Claude touched (pushed to, commented on, edited, opened). If an item's board record wasn't written or confirmed during the turn, it stops the turn and asks for a status. Two cases make it stop for nothing:

1. **Items that need no status.** A merged or closed item has no open record (the board's lookup only returns records that haven't ended, so it answers "no record"). An issue filed or labelled for the backlog has no record because no work has started. In both cases `set` would make a record for work that is finished or not begun, and `ok` refuses because there is no record. The only way out is the hook's one free pass after it has blocked once.
2. **The same block, again and again.** The hook counts a turn from Danyel's last message. When a background notice wakes the session later (a finished subagent, a monitor event), the session stops again, and the hook re-reads every command since Danyel's message, finds the same item and blocks again. One message produced three blocks for this very issue.

Danyel wants the hook to keep doing its one job, catching an open piece of work whose status wasn't kept up, and stop costing a round-trip in every cleanup.

## Goals and non-goals

- Goal: no block for a closed or merged item, nor for an issue that has no record and no work started on it.
- Goal: each command is checked at one stop only, not again at every later wake-up in the same turn.
- Keep: an open PR with no record still blocks. An open item with an out-of-date record still blocks.
- Non-goal: changing the board, the `ok` command, or what counts as touching an item.

## Approaches

### For items that need no status

- **A.** Before blocking for an item, ask GitHub whether it is still open. Closed or merged: skip it. And an *issue* with no record is never asked about; only a PR with no record is.
- **B. (Chosen by Danyel)** As A for closed items, but still block on an issue with no record when work looks started: an open PR names it, or a branch like `issue-25` exists. This catches a design session that comments on its issue before writing its first status. It rests on reading branch names and PR text, so it can miss work on a branch named some other way; a miss only means no block, as under A.

### For the repeated blocks

- **A. (Chosen by Danyel)** Check only the commands run since the session last stopped. Claude Code writes an entry to the transcript each time the Stop hooks run (`"subtype": "stop_hook_summary"`, with a timestamp). The hook looks for commands after the later of Danyel's last message and the last such entry. Whether a status is fresh is still judged from Danyel's last message, as today, so a `set` written earlier in the turn still counts.
- **B.** Keep a file per session of items already blocked on, and skip them. Works, but it is state to keep, clean up and get wrong.
- **C.** Treat a background notice as the start of a new turn. Ruled out: notices are not reliably in the transcript as messages; they are queued and are often taken in during a running turn.

## The design

In `main`:

1. Find Danyel's last message (as today) and the last Stop-hook entry after it. Commands are gathered from after whichever is later.
2. For each touched item, ask the board as today. For any item that would block (no record, or an out-of-date record), ask GitHub its state with one `gh api repos/<owner>/<repo>/issues/<n>` call, which answers for PRs too and says which it is. Drop it if it is closed or merged.
3. An open *issue* with no record is kept only when work on it looks started:
   - an open PR in the repo names it, by `Closes`, `Fixes` or `Refs #<n>` in its description, or by a head branch named like `issue-<n>`; or
   - a branch named like `issue-<n>` exists, in the local repo or on its GitHub remote.
   Otherwise it is dropped. An open PR with no record is always kept.
4. If GitHub can't be asked, the item is kept, so the hook blocks as it does today rather than letting something through silently.

Tests in `test/status-check.test.ts`: a closed PR and a merged PR with no record pass; an open PR with no record still blocks; an open issue with no record passes when nothing names it, and blocks when an open PR says `Closes #<n>`, when an open PR's branch is `issue-<n>`, or when a branch `issue-<n>` exists; a command before an earlier Stop-hook entry is not checked again, while one after it is.

## Left to the builder

The exact wording of the block message is unchanged. Whether the state lookup is batched or one call per item is the builder's call (items per turn are few).
