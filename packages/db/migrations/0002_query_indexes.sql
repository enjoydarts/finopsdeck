CREATE INDEX observations_by_connection_time ON observations(connection_id, observed_at DESC);
CREATE INDEX observations_by_kind_time ON observations(kind, observed_at DESC);
CREATE INDEX alerts_history ON alerts(resolved_at, created_at DESC, id);
