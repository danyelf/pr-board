# Stop Mac sessions on silence, and say so when one is stopped

Issue: danyelf/pr-board#49.

## The problem

The Mac service stops every session it started once it has run for 60 minutes (`SESSION_LIMIT_MS`, `stopLongRunning` in `cli/mac-service.ts`), busy or not. On 2026-12-16 that killed two torahmap sessions (#749, #752) that were each waiting on a long job. Both had already written a new `working` status, so when they died the service's own log said "the session ended after a new status was written, or the item closed; nothing to do", and the board went on showing them as working. Danyel found out only by asking another session to look.

So there are two faults:

1. **The wrong sessions are stopped.** Age says nothing about whether a session is stuck.
2. **A stop is never reported.** When the stopped session had already written a status of its own, nothing hands the card back. That breaks the board's rule that it never shows something as fine when it is waiting on Danyel.

## What the transcripts show

Each session writes a transcript, `~/.claude/projects/<folder named after the worktree>/<session id>.jsonl`, one line per message and tool call. I measured the longest silences in the two killed sessions' transcripts (gaps between consecutive entries' timestamps, with `jq`; the files' modified times agree with the last entry):

| Session | Ran | Entries | Longest silences |
|---|---|---|---|
| #749 (`1e5a7ed1…`) | 01:21 to 02:21 UTC | 275 | 9 m 55 s, 9 m 51 s, 6 m 24 s |
| #752 (`7e5489f2…`) | 01:48 to 02:49 UTC | 356 | 9 m 55 s, 9 m 55 s, 9 m 1 s |

The ten-minute ceiling is the Bash tool's own timeout: a session waiting on a job runs `sleep`/checks of up to ten minutes and writes an entry each time it comes back. A session that is still working is never silent for much more than ten minutes; one that goes half an hour without a line is stuck or waiting on something that will not come.

The #752 worktree's transcript folder also holds about 50 other transcripts, written by `claude -p` runs that the session's own data job started. So "the newest transcript in the folder" is not a safe way to find the session's transcript; the service has to know its session id.

## Goals

- A session that is still working keeps running, however long, up to a high hard cap.
- A session that goes quiet is stopped, as now, but sooner than 60 minutes would have caught it if it is idle from the start.
- Whenever the service stops a session, the card goes back to Danyel saying so, with where to look.
- The session after a stopped one knows about it and reads what it did.

Non-goals: changing how chat sessions (ones Danyel runs himself) are judged stuck; that is the board's `WORKING_STALLS_MS` and `WORKING_GOES_SILENT_MS`, which stay as they are. Keeping a stopped session's background jobs alive.

Anti-goal: a card that says working while no session is working on it.

## Approaches for telling silence from work

1. **Watch the session's own transcript, named at launch (recommended).** The service starts each session with `--session-id <uuid>` (a flag `claude` has) and finds the transcript as `~/.claude/projects/*/<uuid>.jsonl`. Its modified time is the last sign of life. Exact, needs nothing from the session, and the same id is what the hand-back and the next session's prompt name.
2. **Watch the session's log file, with `--output-format stream-json`.** Every event would go to `~/.pr-board/logs/…log`, so its modified time is a sign of life, and the logs become readable (item 5 of the issue). But it doubles what the transcript already records, a `claudeArgs` setting can override the output format, and it does not give the transcript's path for the hand-back.
3. **Watch CPU time of the session's process group.** No file needed, but a session waiting on a remote API job uses no CPU and looks dead, and a spinning runaway looks alive. Rejected.

## The design

### 1. Stop for silence, with a hard cap

- The service makes a fresh UUID for each session it starts (answers, pick-up, backlog reading, note) and passes `--session-id <uuid>` right after `--name <label>`, so the process list shows it before the long prompt. `runningSessions` reads it back from `ps`, so nothing has to be remembered across a restart.
- At each look, a session is stopped (SIGTERM, then SIGKILL a minute later, as now) when either:
  - its transcript has not changed for **30 minutes** (`silenceMinutes` in `service.json`, default from a new `SESSION_SILENCE_MS`), or
  - it has run for **4 hours** (`sessionMinutes`, which keeps its name and now means the hard cap; `SESSION_LIMIT_MS` becomes 4 h).
- Silence counts from the newest modified time of the transcript and of its subagents' transcripts (`<session id>/subagents/*.jsonl` beside it, which a subagent the session waits on writes to instead), or from the session's start while no transcript exists yet.
- When the transcript can't be found (no `--session-id` in its arguments, as for a session an older service started, or `claude` stopped writing transcripts where expected), only the hard cap applies, and the service logs once per session: "⚠️ Expected the transcript of <item>'s session at ~/.claude/projects/*/<uuid>.jsonl, found none. Only the 4 h cap applies to it."
- `WORKING_STALLS_MS` no longer derives from `SESSION_LIMIT_MS`; it keeps its value of 60 minutes as a constant of its own, since it is about chat sessions.

### 2. Hand the card back when a session is stopped

![The card today and as proposed](../../mockups/session-stopped.png)

*Today the card says working after the stop. Proposed: paused, in Waiting on you, with the reason, the transcript and the worktree's uncommitted changes under the ask.*

- When the service stops a session, it remembers why (in memory, by item): silent for N min or at the hard cap, how long it ran, the transcript's path, and the worktree with a count of its uncommitted files (`git -C <worktree> status --porcelain`).
- At the next look, once the process is gone, it reports the stop to the board through a new endpoint, `POST /api/session-stopped` `{owner, repo, n, hint}`, before `giveUpOrphans` runs. The board:
  - if the record's state is `working`, hands it back as `paused` with no questions, the ask `STOPPED_ASK` ("The Mac service stopped the session before it finished", a new constant beside `GAVE_UP_ASK`), and the hint kept on the record;
  - if the service's own claim on its answers is still live (the session never wrote a status), marks those answers given up with the same hint, as `giveUp` does now, so `giveUpOrphans` does not hand it back a second time with the generic hint;
  - if the record is not `working` (the session had handed it on before it was stopped), does nothing.
- The card shows the hint under the ask, in the gave-up hint's style, with the tag "stopped". The hint stays until the next status is written.
- Moving the record to `paused` makes it Danyel's turn, so the Worker adds the `on danyel` label at its next read, as for any hand-back. `in-progress` stays: it is set at pick-up and means the issue was picked up, not that a session is running (only dropping a pick-up removes it).
- For a pick-up session stopped before its first status, and for the backlog sessions, the existing hand-backs (`backlogOrphans`) carry the same reason line in their failure text.

### 3. The next session reads the stopped one's transcript

When Danyel answers a stopped card, the service starts a fresh session as for any answer. If the record carries a stop hint, `promptFor` adds one line, as it already does for freed answers: "The last session on this item was stopped (<why>). Read its transcript, <path>, and the worktree's uncommitted changes before you start, and carry on from where it got to."

Not `claude --resume`: a fresh session with a fresh prompt is how every other service session starts, resuming a session killed mid tool call can leave it confused, and the new answers have to be in the prompt anyway.

### 4. Tell each session its budget

Each prompt the service writes (`promptFor`, `pickupPrompt`, and the two backlog prompts) gets one line:

"The PR Board service stops this session if its transcript goes 30 min without a new entry, or after 4 h in all, and takes every process it started with it. While a long job runs, check on it at least every 10 min. Before 4 h are up, write a status saying where things stand and how to resume."

The numbers come from the config, not written in twice.

### 5. Session logs

Not changed. The hand-back names the transcript, which holds everything `--output-format stream-json` would put in the log. The "started a session" line in the service's own log also gains the transcript's path.

## Known interaction, left as is

The board marks a `working` card "working, nothing since" after `WORKING_GOES_SILENT_MS` (2 h) with no status, confirmation or push. A service session that now runs past 2 h without writing any of those will show that tag while it still runs. That is honest (nothing has reached the board) and the session is told to write a status, so I left it.

## Left to the builder

- Where the stop hint lives on the record (a nullable column on `work`, cleared when `/api/status` writes a new status, is the obvious place), and the migration.
- The wording of the log lines, inside the project's style.
- Tests: `runningSessions` reading the session id; the stop rule at the silence limit, at the cap, and with no transcript; the stop report for a working record, for a live claim and for a record already handed on; the prompt lines.

## Choices Danyel made on the board

1. Silence limit **30 min** (rather than the issue's 20) and hard cap 4 h; the measured longest silence was 10 min.
2. The next session is told to read the old transcript rather than resuming it.
3. Sessions are told to check on long jobs, not to detach them: macOS has no `setsid`, and a detached job would outlive the stop the service just reported.
4. No `stream-json` logs, since the transcript already records the same.
