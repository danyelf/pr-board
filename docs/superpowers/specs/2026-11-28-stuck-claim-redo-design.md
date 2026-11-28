# A card whose session went silent after claiming answers: show it as stuck, and offer a fresh start

Issue: danyelf/pr-board#31. Mockup: `docs/mockups/stuck-claim.png` (from `stuck-claim.html`, drawn with the board's own stylesheet).

![Today's card, the proposed stuck card, and the card right after pressing the button](../../mockups/stuck-claim.png)

## The problem

When a chat session's answer watcher (`cli/watch-answers.ts`) claims Danyel's answers, the board sets the record to working and nothing ever releases that claim. If the session then dies, as the torahmap#661 session did when its login ran out, the answers are never read. The Mac service won't help, because it skips every record in the working state (`unclaimedOlderThan` in `src/worker/store.ts`) so it never starts a second session beside a live one. A later note sits unclaimed for the same reason.

The Mac service already cleans up after its own dead sessions (`giveUpOrphans` in `cli/mac-service.ts`). It can't see chat sessions, so their claims need Danyel's judgment instead of a timer.

## What already exists

The board half-notices this today. `answerStateOf` in `src/shared/view.ts` gives a session claim the state "stalled" once it is an hour old (`WORKING_STALLS_MS`), tags the card "picked up, nothing since" and moves it to Waiting on you. But:

1. The hour counts from the claim alone. A session that is busy committing and commenting looks stalled after an hour all the same.
2. A note sent after the claim turns the card into "sent, not picked up", which hides the real cause: the dead claim.
3. Nothing on the card lets Danyel do anything about it.

## Goals

- The card says the session may be stuck, and for how long, only after a stretch with no sign of life.
- One button releases the claim, so the Mac service starts a fresh session on all the answers, including notes sent while it was stuck.

Non-goals: releasing claims on a timer (some sessions rightly run for hours); detecting whether a chat session is really dead (the board can't see chat sessions, on the Mac or in the cloud); the related case of a session that wrote "working" itself and went silent with no answer claimed (`sessionGone`): there are no answers to start again on.

Anti-goal: two sessions working in the same worktree at once. The button can cause that if the old session is in fact alive, so it shows only once the card looks stuck, and the decision is Danyel's.

## Approaches considered

**A. The button frees the answers, and the existing pickup path does the rest (chosen).** The board clears the claim on every answer a session claimed for the record's current version, puts the record in a state the Mac service will pick up, and notes when the answers were freed. On its next look the service finds unclaimed answers and starts a session exactly as it does for any answer nobody claimed. No new code in the service's main path; the only service change is one line in its prompt.

**B. Mark the claim as given up, the way `giveUpOrphans` does.** The card would come back to Danyel with the questions offered again, and he would answer a second time. Simple, but it throws away the answers he already gave, and the issue asks for a fresh session on them.

**C. A new "start again" request that the service polls for and acts on directly**, taking the answers over from the session's claim. It would let the service know it is a restart from the start, but it adds a second way for answers to reach a session, with its own list, claim rules and failure handling, for no gain over A.

## The design

**Sign of life.** The stretch is measured from the newest of: the session's claim, a confirmation of the record (`pr-status ok`), and the item's last activity on GitHub (`Facts.lastActivityAt`, which moves with a push, a comment or a review). A new status ends the stall by itself, since it moves the record to a new version. For an item that is only an issue, a push to its branch isn't seen; that's accepted.

**How long.** One hour from the last sign of life, keeping `WORKING_STALLS_MS` as it is. Now that activity resets it, a session that keeps working never trips it. (Danyel chose this on the board.)

**Precedence.** When a session claim is stuck, the card shows "may be stuck" even if a later note is waiting unclaimed, because the stuck claim is why that note waits.

**The card** (middle of the mockup): the gate box says **may be stuck**, the age in the corner counts from the last sign of life, and a line under the answer reads "A session picked up your answers at 20:18 and nothing has come from it for 3 h." followed by a small button, **Start again on the Mac**. The note box stays: a note sent now is included in the fresh start. Pressing the button first asks to confirm, warning that if the old session is still running the two will work in the same worktree at once (Danyel chose a confirm step on the board). As built: `docs/mockups/stuck-claim-built-1-stuck.png`, `-2-confirm.png`, `-3-after.png`.

**Pressing it** calls a new owner-only endpoint on the Worker, beside the answer endpoint. In one batch it:

- clears the claim on every live answer the record's sessions claimed (claimed by `session`, at the record's current version, not given up), as `unclaim` does, and stamps each with the time it was freed (a new `released_at` column on `answer`);
- sets the record to the state it had before the claim if that was paused or complete, otherwise paused (the same rule `giveUp` uses), with the ask "You asked to start again; waiting for a Mac session" and the turn time now;
- writes a log line.

If there is no such claim any more (the session wrote a status meanwhile), it refuses with the board's usual "This changed since you opened it. Reload the card".

**Afterwards.** The answers are unclaimed and the record isn't working, so the service's next look claims them all and starts a session, which sets its own ask. On the card, the grace period before "sent, not picked up" counts from `released_at` rather than from when the answer was sent, so for those ten minutes the card shows "sent" in On Claude (bottom of the mockup). If the Mac service isn't running, the card says "sent, not picked up" after ten minutes, as for any answer.

**The fresh session's prompt** gains one line when its answers were freed this way: that a chat session claimed them earlier and went silent, so it should look in the worktree for that session's unfinished changes before starting. The service reads this from `released_at` on the answers it claimed.

## Left to the builder

The endpoint's name; the exact constant names; how `released_at` reaches the service (it is already on the answer rows it gets back from a claim, once the column exists); tests in the existing files for the view, the store, the API, the page and the service.
