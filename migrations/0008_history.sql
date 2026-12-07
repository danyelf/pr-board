-- The closing comment each record gets on GitHub once it ends, and since when records get one.
ALTER TABLE work ADD COLUMN comment_id INTEGER;
-- The ended_at the posted comment covers; a reopened record that ends again differs, and its comment is edited.
ALTER TABLE work ADD COLUMN comment_ended_at TEXT;
-- Set while a board load is posting, so two loads at once can't both post.
ALTER TABLE work ADD COLUMN comment_claimed_at TEXT;
CREATE TABLE history_start (at TEXT NOT NULL);
INSERT INTO history_start (at) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
