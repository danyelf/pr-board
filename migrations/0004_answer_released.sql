-- When the owner freed an answer a silent session had claimed, so a fresh session could start on it.
ALTER TABLE answer ADD COLUMN released_at TEXT;
