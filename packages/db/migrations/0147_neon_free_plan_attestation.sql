-- A later uncertain plan scan must not revive a paid transfer forecast invalidated by a Free scan.
ALTER TABLE neon_free_compute_plans ADD COLUMN last_confirmed_free_at TEXT;
UPDATE neon_free_compute_plans SET last_confirmed_free_at=scan_started_at WHERE plan='free';
