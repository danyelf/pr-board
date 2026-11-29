-- Renames the state 'complete' to 'handed-off'. The log keeps its history as written.
UPDATE work SET state = 'handed-off' WHERE state = 'complete';
UPDATE answer SET state_before = 'handed-off' WHERE state_before = 'complete';
