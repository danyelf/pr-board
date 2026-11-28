# Sessions run a PR's test themselves and report what they saw

Issue: danyelf/pr-board#37. A small change: the wording of one skill, plus a short section in this project's CLAUDE.md. No code.

## The problem

At implementation complete, the `pr-status` skill (`skill/pr-status/SKILL.md`) requires `--to-test` and asks for "what to open, what to try, what should happen". Sessions read that as instructions for a person, so they hand Danyel steps to carry out by hand. On #33 those steps were a database migration, a local Worker, hand-written seed data and clicking through the page; on #36, driving a live Claude session and waiting for the hook. In both cases a later session ran every step itself without him. The testing should happen before the hand-over, by the session that built the change.

## What exists today

- `--to-test` is one line (the board refuses line breaks, `noLineBreak` in `src/shared/work.ts`) and the card shows it as **To test:** followed by the text (`src/page/draw.ts`).
- The card already shows every image in the PR description as a thumbnail (`screenshotsIn` in `src/worker/github.ts`, drawn by `screenshots` in `src/page/draw.ts`). So screenshots put in the PR description already reach the card.
- PR descriptions in this repo already carry a "Checked" or "Testing" part (#33, #36), but it mixes the automated tests with the one hand run, and the hand steps still went into `--to-test`.
- The skill is shared by every repo (it is symlinked from `~/.claude/skills/pr-status` to this repo's primary checkout), so torahmap sessions read it too. Anything specific to running this project's Worker can't go in it.

## Goals

- Before implementation complete, the session runs the test itself, as far as it can without side effects anyone else would see, and reports what it saw.
- What reaches Danyel is in three parts: what was checked and the result; what only he can judge (does it look right, does the wording read well, is it the behaviour he wanted), as things to look at rather than steps; and what wasn't checked, and why.

Non-goals: changing the board's code or the card; making the command check what `--to-test` says.

Anti-goal: a session that, to test, posts to GitHub, writes to the live board, sets labels on real items, starts a real Claude session or deploys. Those count as "not checked", named as such.

## Approaches considered

**A. Results in the PR description, `--to-test` stays one line and points there (chosen).** The PR description gets a **Tested** section: each step, what happened, before and after where it helps, and screenshots, which the card already shows. `--to-test` holds the short version of the three parts on one line, such as: "Tested: 6 steps, all as expected (PR, Tested). To judge: whether the stuck line reads well. Not checked: the Mac service picking up freed answers, since it would start a real session." Only the skill's wording changes, so it takes effect on the next PR in every repo.

**B. Let `--to-test` hold several lines of formatted text and draw it on the card.** The results would sit on the card itself. But it means changes to the command, the board's line-break rule and the card's drawing, and it puts a second copy of the report beside the PR description, which GitHub already formats, with screenshots.

**C. Three one-line flags, `--checked`, `--to-judge`, `--not-checked`, each its own line on the card.** Tidy, but a list of checked steps doesn't fit one line anyway, so the detail still lives in the PR; and it needs a database column or two, the command and the card.

A was chosen because the issue is about what sessions do, not about what the board can hold, and the card already shows the screenshots.

## The design

**In `skill/pr-status/SKILL.md`:**

1. The rule for `--to-test` (under "The rules the command enforces") and the example in "Writing a status" change from steps for Danyel to the three-part summary above.
2. The "Built and ready for his look" item gains a paragraph, "Test it yourself first":
   - Run the change the way a person would, not only the automated tests: start it, drive it, look at the result. Take screenshots of anything on a page.
   - Stay within what nobody else would see: local servers, scratch databases, made-up inputs, headless browsers, and reading (not writing) GitHub and the board. Create test data through the program's own interface rather than writing to its database directly, where you can, so the test goes the same way real use does.
   - Never post, comment, set labels, write to the live board, deploy or start a real Claude session to test. Name what that leaves out under "Not checked".
   - The project's CLAUDE.md may say how to do this for that project; follow it.
   - Write the results in a **Tested** section of the PR description, with the screenshots, and put the one-line summary in `--to-test`. "Danyel, try X" is never the content of `--to-test`.

**In this repo's `CLAUDE.md`,** a short "Testing a change yourself" section with what works here: a fresh local database in a scratch folder (`wrangler dev --persist-to <scratch>` and `wrangler d1 migrations apply pr-board --local --persist-to <scratch>`); creating cards through the local Worker's `/api/status` rather than raw SQL, backdating with SQL only where the test needs old times; made-up transcripts fed to `hooks/status-check.ts` for the hook; and what to do about the Worker's GitHub token (below).

**The GitHub token on a local Worker.** The local Worker reads cards' facts from GitHub and also sets the board's labels on the real items. A dummy `GITHUB_TOKEN` in `.dev.vars` makes it safe but leaves cards without their GitHub facts; the real token gives real facts but sets real labels. The CLAUDE.md section says to use the dummy token unless the test needs facts from GitHub, and in that case to say in "Not checked" that it was skipped, or to use items whose labels the test won't change. The builder checks which of these actually works by running it.

## Calls I made that Danyel should check

These are on the board as questions with my pick as the default:

1. Results go in the PR description and `--to-test` points there (A), rather than a bigger card.
2. The card keeps its **To test:** label. It now introduces a summary of what was tested, which still reads correctly; renaming it would be the only code change.
3. The project recipes go in this repo's `CLAUDE.md`, not in the shared skill.

## Left to the builder

The exact wording of the skill paragraph; checking each recipe in the CLAUDE.md section by running it once (the commands above are from the README and the earlier sessions, not yet run together).
