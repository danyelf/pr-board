-- The board and the Mac service also list the open pick-ups and proposals and the closing comments still to post.
-- These let each list skip the finished rows, since D1 counts each row a query reads.
CREATE INDEX pickup_not_done ON pickup (id) WHERE done_at IS NULL;
CREATE INDEX proposal_done ON proposal (done_at);
-- A record leaves this index once its closing comment is posted.
CREATE INDEX work_comment_due ON work (id) WHERE ended_at IS NOT NULL AND (comment_ended_at IS NULL OR comment_ended_at <> ended_at);
