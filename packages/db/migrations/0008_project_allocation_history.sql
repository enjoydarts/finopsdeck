-- Start legacy rules at migration time. Earlier observations have no known allocation.
CREATE TABLE project_allocation_history (
  id INTEGER PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  project_name TEXT NOT NULL,
  weight_bps INTEGER NOT NULL CHECK (typeof(weight_bps) = 'integer' AND weight_bps BETWEEN 1 AND 10000),
  effective_from TEXT NOT NULL,
  effective_until TEXT CHECK (effective_until IS NULL OR effective_until >= effective_from)
);
CREATE UNIQUE INDEX project_allocation_open
  ON project_allocation_history(connection_id, project_id) WHERE effective_until IS NULL;
CREATE INDEX project_allocation_at_cutoff
  ON project_allocation_history(connection_id, effective_from, effective_until);

INSERT INTO project_allocation_history(connection_id, project_id, project_name, weight_bps, effective_from)
SELECT a.connection_id, a.project_id, p.name, a.weight_bps, strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM project_allocations a JOIN projects p ON p.id = a.project_id;

CREATE TRIGGER project_history_insert AFTER INSERT ON project_allocations
BEGIN
  INSERT INTO project_allocation_history(connection_id, project_id, project_name, weight_bps, effective_from)
  VALUES (NEW.connection_id, NEW.project_id, (SELECT name FROM projects WHERE id = NEW.project_id),
          NEW.weight_bps, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;

-- SQLite uses the same 'now' throughout each statement (including its triggers).
-- With half-open intervals rapid edits leave zero-duration intermediate versions.
CREATE TRIGGER project_history_update AFTER UPDATE ON project_allocations
WHEN OLD.weight_bps <> NEW.weight_bps OR OLD.project_id <> NEW.project_id OR OLD.connection_id <> NEW.connection_id
BEGIN
  UPDATE project_allocation_history SET effective_until = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE connection_id = OLD.connection_id AND project_id = OLD.project_id AND effective_until IS NULL;
  INSERT INTO project_allocation_history(connection_id, project_id, project_name, weight_bps, effective_from)
  VALUES (NEW.connection_id, NEW.project_id, (SELECT name FROM projects WHERE id = NEW.project_id),
          NEW.weight_bps, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;

CREATE TRIGGER project_history_delete AFTER DELETE ON project_allocations
BEGIN
  UPDATE project_allocation_history SET effective_until = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE connection_id = OLD.connection_id AND project_id = OLD.project_id AND effective_until IS NULL;
END;

-- Support bounded range scans for both late billing reports and open-period snapshots.
CREATE INDEX project_cost_cutoff ON observations(
  CASE WHEN period_end <= observed_at THEN strftime('%Y-%m-%dT%H:%M:%fZ', period_end, '-0.001 seconds')
       ELSE observed_at END
) WHERE kind = 'cost' AND source = 'api' AND quality = 'actual' AND currency <> '';
