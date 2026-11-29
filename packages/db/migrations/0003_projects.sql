-- Project rules apply to current observations. Historical observations retain their original source records.
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) BETWEEN 1 AND 80)
);

CREATE TABLE project_allocations (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  weight_bps INTEGER NOT NULL CHECK (typeof(weight_bps) = 'integer' AND weight_bps BETWEEN 1 AND 10000),
  PRIMARY KEY (connection_id, project_id)
);

CREATE TRIGGER project_allocation_insert_total
AFTER INSERT ON project_allocations
WHEN (SELECT SUM(weight_bps) FROM project_allocations WHERE connection_id = NEW.connection_id) > 10000
BEGIN
  SELECT RAISE(ABORT, 'allocation_total_exceeded');
END;

CREATE TRIGGER project_allocation_update_total
AFTER UPDATE OF connection_id, weight_bps ON project_allocations
WHEN (SELECT SUM(weight_bps) FROM project_allocations WHERE connection_id = NEW.connection_id) > 10000
BEGIN
  SELECT RAISE(ABORT, 'allocation_total_exceeded');
END;
