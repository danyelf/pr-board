# A button to rebase a prepped PR that has fallen behind main

Issue: danyelf/pr-board#38. Mockup: `docs/mockups/rebase-button.png` (from `rebase-button.html`, drawn with the board's own stylesheet).

![Today's card, the card with the button, right after pressing it, and once the session is done](../../mockups/rebase-button.png)

## The problem

Once prep is complete, the card turns green ("ready to merge") or red with a reason. The most common red reason is **rebase first**: someone merged something else into main, so this branch is behind. The board works this out itself (`readyToMerge` in `src/shared/view.ts`, from GitHub's merge state and a compare against the base branch in `src/worker/github.ts`). Note that the compare makes *any* commit on main count, so every merge turns every other prepped PR in that repo red.

Today the only fix from the board is to type a note such as "rebase please" and send it. The Mac service then waits five minutes in case a chat session claims it, starts a session, and that session has to work out from a free-text note what to do. It works, but it is slow and the instructions are left to chance.

The issue also asks to evaluate rebasing automatically after "prep for merge", so the PR stays ready to merge without Danyel pressing anything.

## Goals

- One press on a red "rebase first" card gets the PR rebased, tested, pushed and checked again, ending green or with a clear reason why not.
- It starts within about a minute, not after the five-minute wait.
- The session that does it gets exact instructions, not a guess from a note.

Non-goals: rebasing cards that aren't at prep complete (earlier gates don't show "rebase first", and prep itself rebases); merging (Claude never merges).

Anti-goal: a rebase that silently changes what the PR does. A clean rebase changes only the base, so tests are enough. Conflicts change code, so the session must say which files it resolved, or stop and ask when the resolution isn't mechanical.

## Approaches considered

**A. The button sends a ready-made answer, and the existing start-a-session path does the rest (recommended).** The button sends an answer marked as a rebase request, with the fixed text "Rebase onto main". The Mac service picks it up the way it picks up any answer, except that it doesn't wait the five minutes, and its prompt gains exact rebase instructions. Conflicts are handled, since a Claude session can resolve them. Cost: a Claude session per rebase, and a few minutes before it's green. Almost all of the machinery exists already (#33 built the same shape for "Start again on the Mac").

**B. The board asks GitHub to rebase the branch itself, with no Claude session.** GitHub can update a PR's branch by rebase (`updatePullRequestBranch` with the rebase method), and the Worker already holds danyel-claude's token. It takes seconds and costs no tokens. But: it can't resolve conflicts (it would still need A as the fallback); GitHub does it in the background, so the board doesn't learn the new head commit straight away, and the card would then say "commits since prep" unless the board also learns to trust that new commit as prepped, which is new bookkeeping that is easy to get wrong; tests run only in CI, not locally; the PR's worktree on the Mac is left behind the remote; and the Worker, which today only reads GitHub and sets labels, would start rewriting branches.

**C. A, but with the session also running the full prep review again.** Safer after conflicts, but a clean rebase changes no code of the PR's own, and two fresh reviews cost much more than a rebase. Folded into A as: no new review after a clean rebase.

## The design (approach A)

**Where the button shows.** On a card at prep complete whose red reason is "rebase first" or "conflicts" (see question 2 on the board), a line under the ask: "main has moved on since prep." with a small button **Rebase on the Mac** (the PR's own base branch name in place of "main" when it isn't main). No confirm step: at prep complete nothing is working on the PR, so a fresh session can't collide with one. The note box stays as it is.

**Pressing it** sends an answer to the record's current version, through the existing answer endpoint, with a new field saying it is a rebase request and the note "Rebase onto main". The board accepts that field only when the record is at prep complete. Because it is an ordinary answer, everything already built for answers applies: the card shows "sent" and moves to On Claude, then "working" once claimed, "sent, not picked up" if nothing takes it, "Claude gave up" if the session dies, and a chat session's watcher prints it in words it understands.

**The Mac service** takes a rebase request at its next look, without the five-minute wait. That wait exists so a chat session watching the item can claim the answer first; at prep complete there normally is none, and claims are already all-or-nothing on the board, so the worst case is that one of the two finds nothing to claim. The prompt for a session whose answers include a rebase request gains these instructions:

1. Fetch and rebase the PR's branch onto its base branch, in its worktree.
2. If there are conflicts: resolve them when the resolution is mechanical (both sides kept, nothing to choose between); otherwise abort the rebase and end paused with a question saying which files conflict and what the choice is.
3. Typecheck and run the tests.
4. Push with `--force-with-lease`.
5. Write `--gate prep --state complete` again, so the record takes the new head commit and the board checks the PR afresh. The ask says what happened: "Rebased onto main, no conflicts; tests pass", or names the files whose conflicts it resolved.

No new review after a clean rebase. After resolved conflicts, the session posts a short PR comment listing them, so Danyel can look before merging.

**The pr-status skill** (`skill/pr-status/SKILL.md`, and Danyel's copy) gains one row in the answers table: a rebase request means the steps above.

## Rebasing automatically: evaluation

Danyel asked whether the board should rebase prepped PRs by itself, so they are always ready to merge.

What it would take, on top of A: something that notices a prepped PR going behind and presses the button itself. The Worker already sees "rebase first" each time it builds the board, so it could create the rebase request; the Mac service does the rest unchanged.

What it costs: because any merge to main makes every other prepped PR behind, each merge would start a session for every other prepped PR in that repo, and again after the next merge. PRs that sit prepped for days would be rebased again and again for nothing. Conflicts would be resolved with nobody having asked. And it only saves the minute or two between Danyel pressing the button and the card going green.

Recommendation: build the button now and don't rebase automatically yet. Because the automatic version is the same request made by the board instead of by Danyel, it can be added later as a small change, once the button has shown how often rebases are needed and how reliable the sessions are. This is question 1 on the board.

## Left to the builder

The name of the new answer field and its column; how `/api/unclaimed` returns rebase requests without the wait (a second list, or the age check skipping them); the exact prompt wording; where the base branch name comes from for the button's text (the facts already read it for the compare); tests in the existing files for the view, the store, the API, the page and the service.
