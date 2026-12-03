-- The last GitHub read, so the board can show at once from it while a fresh read runs behind. There is only ever one row.
CREATE TABLE github_read (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  read_at TEXT NOT NULL,
  -- JSON: the items ("owner/repo#N") and the backlog repos the read was asked for.
  asked TEXT NOT NULL,
  -- JSON: the facts, their error lines, and the backlog's open issues with their error lines.
  facts TEXT NOT NULL,
  errors TEXT NOT NULL,
  backlog TEXT NOT NULL,
  -- When a fresh read behind the board last started; null when none is running.
  refresh_started_at TEXT
);
