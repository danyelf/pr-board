-- The state a session writes when it hands a gate to the owner is now called "handed-off".
-- Rewrite the records and the saved claims that still hold the old name. The log keeps its history as written.
UPDATE work SET state = 'handed-off' WHERE state = 'complete';
UPDATE answer SET state_before = 'handed-off' WHERE state_before = 'complete';
