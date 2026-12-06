ALTER TABLE aws_cost_explorer_reports
  ADD COLUMN usage_only INTEGER NOT NULL DEFAULT 0 CHECK (usage_only IN (0, 1));

-- A worker rolled back to the original quote format omits usage_only on conflict.
-- Replacing the quote with that worker's budget must restore ordinary service/total scope.
CREATE TRIGGER aws_cost_explorer_legacy_quote_scope
AFTER UPDATE OF quote_id ON aws_cost_explorer_reports
WHEN NEW.quote_id <> OLD.quote_id AND NEW.usage_only = 1 AND NEW.quote_budget = 'primary:USD:0.01:3'
BEGIN
  UPDATE aws_cost_explorer_reports SET usage_only = 0 WHERE connection_id = NEW.connection_id;
END;
