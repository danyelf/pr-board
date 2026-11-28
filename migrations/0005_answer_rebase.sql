-- 1 when the answer is the owner pressing "Rebase on the Mac" on a prepped card that has fallen behind its base branch.
ALTER TABLE answer ADD COLUMN rebase INTEGER NOT NULL DEFAULT 0;
