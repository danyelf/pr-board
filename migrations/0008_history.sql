-- The closing comment each ended record gets on GitHub. `history_start` is when the board began posting them.
ALTER TABLE work ADD COLUMN comment_id INTEGER;
-- The ended_at the posted comment covers; a reopened record that ends again differs, and its comment is edited.
ALTER TABLE work ADD COLUMN comment_ended_at TEXT;
-- Set while a board load is posting, so two loads at once can't both post. A failed post leaves it set, so the post
-- is tried again only once the claim is stale.
ALTER TABLE work ADD COLUMN comment_claimed_at TEXT;
-- The item the comment is on. A record reopened by a PR that replaces this one ends on the new PR, which gets a comment of its own.
ALTER TABLE work ADD COLUMN comment_number INTEGER;
-- Why the last try to post or edit the comment failed, shown on the board; cleared when one succeeds.
ALTER TABLE work ADD COLUMN comment_error TEXT;
CREATE TABLE history_start (at TEXT NOT NULL);
INSERT INTO history_start (at) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
