-- Track whether earlier project batches from the same Neon backfill date contained exact-day evidence.
ALTER TABLE connection_backfills ADD COLUMN neon_day_coverage TEXT CHECK (neon_day_coverage IN ('covered','empty'));
