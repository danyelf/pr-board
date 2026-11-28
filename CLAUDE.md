# PR Board

A dashboard of Danyel's PRs and the decisions waiting on him. Design: `docs/superpowers/specs/2026-11-05-pr-board-design.md`. Plans: `docs/superpowers/plans/`.

## Running commands without permission prompts

Danyel works in auto mode with an allowlist of simple commands (`git …`, `pnpm …`, `gh …`, `sed`, `cat`, …). Compound commands don't match it and stop to ask him, so:

- Never start a command with `cd <dir> && …` or `cd <dir>; …`. Name the directory instead: `git -C /abs/path …`, `pnpm -C /abs/path test`, absolute file paths. If a subshell is unavoidable, `(cd /abs/path && pnpm test)`.
- Edit files with the Edit/Write tools, not `sed -i`, heredocs, or inline `python3 - <<EOF` scripts (Danyel's rules forbid Python heredocs anyway).
- Append to a report with the Edit tool, not `cat >> file <<EOF`.
- One simple command per call beats a long `&&` chain.
- Keep every command on one line. A commit message with line breaks inside `-m "…"` prompts; put the attribution lines in `--trailer` flags instead: `git -C /abs/path commit -m "Subject" --trailer "Co-Authored-By: <the current model's name> <noreply@anthropic.com>" --trailer "Claude-Session: <session url>"`.

## Testing a change yourself

The `pr-status` skill asks you to test a change yourself before implementation complete, without anyone else seeing it. These ways of doing that work in this project:

- **A fresh local board.** Make a scratch folder (`mktemp -d /tmp/pr-board-test.XXXX`), then `pnpm exec wrangler d1 migrations apply pr-board --local --persist-to <scratch>` and `pnpm dev --persist-to <scratch>` (run it in the background; Wrangler prints the port). The board in the primary checkout's `.wrangler` is left alone.
- **The GitHub token.** Put `GITHUB_TOKEN=dummy` and `ALLOW_LOCAL=1` in the worktree's `.dev.vars` (git-ignored). With the dummy token the page still draws every card, under a "GitHub said 401" banner, but without titles or GitHub facts, and the Worker can set no labels.
- **Cards to look at.** With the dummy token, `/api/status` refuses every card, because it reads the item from GitHub before saving it. So load `test/fixtures/seed.sql` (`pnpm exec wrangler d1 execute pr-board --local --persist-to <scratch> --file test/fixtures/seed.sql`) and change what the test needs with `--command "UPDATE work SET … WHERE pr = 573"`. Creating cards through `/api/status` (with the header `X-Local-Caller: claude`) needs the real token, and then the Worker sets the board's labels on the real item you name; only do that on an item whose labels the change won't touch, and otherwise say under "Not checked" that it was skipped.
- **Screenshots.** Headless Chrome: `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --user-data-dir=<scratch>/chrome --window-size=1100,1400 --virtual-time-budget=5000 --screenshot=<scratch>/page.png http://localhost:<port>/`.
- **The Stop hook.** Write a made-up transcript (one JSON object per line: a `user` entry with text content, then an `assistant` entry with a `Bash` `tool_use` running, say, `gh issue comment …`, then its `tool_result`) and a hook input `{"transcript_path": "…", "cwd": "…"}`, and run `node hooks/status-check.ts < input.json`. The command in the transcript is never run; the hook only reads the live board and GitHub to decide.
- **Never, to test:** the live board's API with a write (`pr-status set`, `ok`, answers), `wrangler deploy`, `--remote` database commands, or the Mac service starting a real session.

## Conventions

- pnpm, Node 24 (TypeScript runs directly). `pnpm test`, `pnpm typecheck`.
- No ticket or stage references in code comments.
