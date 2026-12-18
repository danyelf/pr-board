-- When the Mac service stopped a session that was working on the record: why, its transcript and the worktree's
-- uncommitted files. The card shows it, and the next session is told to read that transcript. A new status clears it.
ALTER TABLE work ADD COLUMN stop_hint TEXT;
