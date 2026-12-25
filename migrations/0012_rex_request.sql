-- The owner pressed "Open in Rex" on a card. The Mac service deletes the row as it takes the request; when it then
-- couldn't open the session, it puts a row back with the reason, which the card shows.
CREATE TABLE rex_request (
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  asked_at TEXT NOT NULL,
  failure TEXT,
  PRIMARY KEY (repo, number)
);
