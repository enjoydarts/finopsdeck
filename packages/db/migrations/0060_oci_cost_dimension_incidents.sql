CREATE TABLE oci_cost_dimension_incidents (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  billing_account_key TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('service','resource')),
  -- The OCI adapter accepts one label of up to 1,024 UTF-16 units before percent encoding.
  resource_id TEXT NOT NULL CHECK (length(resource_id) BETWEEN 9 AND 9225 AND resource_id GLOB (scope_kind || '/?*')),
  resource_label TEXT NOT NULL,
  source_record_key TEXT NOT NULL,
  receipt_observed_at TEXT NOT NULL,
  opened_day TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  opening_assessment TEXT NOT NULL CHECK (
    json_type(opening_assessment) = 'object'
    AND json_type(opening_assessment,'$.kind') IS 'text'
    AND (opening_assessment ->> '$.kind') IN ('new_spend','spike','sustained_increase')
    AND json_type(opening_assessment,'$.expected') IS 'text'
    AND json_type(opening_assessment,'$.observed') IS 'text'
  ),
  recovery_threshold TEXT NOT NULL CHECK (recovery_threshold = (opening_assessment ->> '$.expected')),
  last_anomaly_day TEXT NOT NULL CHECK (last_anomaly_day >= opened_day),
  last_assessed_day TEXT NOT NULL CHECK (last_assessed_day >= last_anomaly_day),
  last_assessed_connection_id TEXT NOT NULL,
  last_assessed_generation INTEGER NOT NULL,
  healthy_days INTEGER NOT NULL DEFAULT 0 CHECK (healthy_days IN (0,1,2)),
  acknowledged_at TEXT CHECK (acknowledged_at >= opened_at),
  resolved_day TEXT,
  resolved_at TEXT,
  UNIQUE (billing_account_key,currency,opened_day,resource_id),
  CHECK (
    (resolved_day IS NULL AND resolved_at IS NULL AND healthy_days < 2)
    OR (resolved_day IS NOT NULL AND resolved_at IS NOT NULL AND healthy_days = 2
      AND resolved_day = last_assessed_day AND resolved_day > last_anomaly_day AND resolved_at >= opened_at)
  )
);

CREATE UNIQUE INDEX oci_cost_dimension_active ON oci_cost_dimension_incidents(billing_account_key,currency,resource_id)
  WHERE resolved_at IS NULL;
CREATE INDEX oci_cost_dimension_connection ON oci_cost_dimension_incidents(connection_id);
CREATE INDEX cost_anomaly_page_key ON cost_anomaly_incidents(((resolved_at IS NULL) || '|' || opened_at || '|' || id));
CREATE INDEX oci_cost_dimension_page_key ON oci_cost_dimension_incidents(((resolved_at IS NULL) || '|' || opened_at || '|' || id));

CREATE TRIGGER immutable_oci_cost_dimension_opening BEFORE UPDATE OF
  id,connection_id,billing_account_key,currency,scope_kind,resource_id,resource_label,source_record_key,
  receipt_observed_at,opened_day,opened_at,opening_assessment,recovery_threshold ON oci_cost_dimension_incidents
BEGIN
  SELECT RAISE(ABORT,'cost_anomaly_opening_immutable');
END;

CREATE VIEW account_cost_anomaly_incident_items AS
  SELECT id,connection_id,metric_id,currency,'account' AS scope_kind,NULL AS resource_id,NULL AS resource_label,
    opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,healthy_days,acknowledged_at,resolved_day,resolved_at,
    (resolved_at IS NULL) || '|' || opened_at || '|' || id AS page_key
  FROM cost_anomaly_incidents;

CREATE VIEW oci_dimension_incident_items AS
  SELECT id,connection_id,CASE scope_kind WHEN 'service' THEN 'oci.daily_service_cost' ELSE 'oci.daily_resource_cost' END AS metric_id,
    currency,scope_kind,resource_id,resource_label,
    opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,healthy_days,acknowledged_at,resolved_day,resolved_at,
    (resolved_at IS NULL) || '|' || opened_at || '|' || id AS page_key
  FROM oci_cost_dimension_incidents;

CREATE VIEW cost_anomaly_incident_items AS
  SELECT * FROM account_cost_anomaly_incident_items
  UNION ALL SELECT * FROM oci_dimension_incident_items;
