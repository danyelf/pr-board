-- The board and the Mac service list the open work and its answers every minute or so, and D1 counts each row a query
-- reads. These let the lists skip the ended records, and find a record's newest given-up answer without reading the rest.
CREATE INDEX work_open ON work (id) WHERE ended_at IS NULL;
CREATE INDEX answer_gave_up ON answer (work_id, gave_up_at) WHERE gave_up_at IS NOT NULL;
