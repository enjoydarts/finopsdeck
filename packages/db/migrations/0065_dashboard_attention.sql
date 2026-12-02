-- Seek only actionable records when building the dashboard, independently for each connection.
CREATE INDEX dashboard_open_budget ON threshold_alerts(connection_id, created_at DESC, id)
  WHERE kind = 'budget_threshold' AND resolved_at IS NULL;

CREATE INDEX dashboard_open_account_anomaly ON cost_anomaly_incidents(connection_id, metric_id, opened_at DESC, id)
  WHERE resolved_at IS NULL AND acknowledged_at IS NULL;

CREATE INDEX dashboard_open_oci_dimension ON oci_cost_dimension_incidents(connection_id, opened_at DESC, id)
  WHERE resolved_at IS NULL AND acknowledged_at IS NULL;
