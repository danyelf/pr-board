-- The board and the Mac service list the open work every minute or so, and D1 bills each row a query reads. This index
-- lets those lists skip the ended records.
CREATE INDEX work_open ON work (id) WHERE ended_at IS NULL;
