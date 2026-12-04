ALTER TABLE openrouter_catalog_refresh ADD COLUMN next_monitor_at INTEGER NOT NULL DEFAULT 0;

ALTER TABLE openrouter_catalog_prices ADD COLUMN monitor_due_at INTEGER;
ALTER TABLE openrouter_catalog_prices ADD COLUMN monitor_error INTEGER NOT NULL DEFAULT 0 CHECK (monitor_error IN (0, 1));

CREATE INDEX idx_openrouter_catalog_monitor_due ON openrouter_catalog_prices(monitor_due_at, model)
WHERE monitor_due_at IS NOT NULL;
