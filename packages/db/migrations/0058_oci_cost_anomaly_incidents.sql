ALTER TABLE cost_anomaly_notification_settings ADD COLUMN oci_connection_id TEXT REFERENCES connections(id) ON DELETE SET NULL;
ALTER TABLE cost_anomaly_progress ADD COLUMN pending_source_record_key TEXT;
ALTER TABLE cost_anomaly_progress ADD COLUMN pending_source_revision TEXT;
ALTER TABLE cost_anomaly_progress ADD COLUMN pending_reported_cost TEXT;
ALTER TABLE cost_anomaly_progress ADD COLUMN pending_billing_account_key TEXT;
ALTER TABLE cost_anomaly_progress ADD COLUMN last_assessed_billing_account_key TEXT;
ALTER TABLE cost_anomaly_incidents ADD COLUMN billing_account_key TEXT;

DROP INDEX cost_anomaly_active_series;
CREATE UNIQUE INDEX cost_anomaly_active_series ON cost_anomaly_incidents(connection_id,metric_id,currency)
  WHERE resolved_at IS NULL AND metric_id <> 'oci.daily_cost';
CREATE UNIQUE INDEX oci_cost_anomaly_active_tenancy ON cost_anomaly_incidents(billing_account_key,currency)
  WHERE resolved_at IS NULL AND metric_id = 'oci.daily_cost';
CREATE TRIGGER immutable_cost_anomaly_billing_account BEFORE UPDATE OF billing_account_key ON cost_anomaly_incidents
WHEN OLD.billing_account_key IS NOT NEW.billing_account_key
BEGIN
  SELECT RAISE(ABORT,'cost_anomaly_opening_immutable');
END;

-- An assessed day remains consumed when credentials change or their connection is removed.
CREATE TABLE oci_cost_anomaly_assessed_days (
  billing_account_key TEXT NOT NULL,
  currency TEXT NOT NULL,
  last_assessed_day TEXT NOT NULL,
  PRIMARY KEY (billing_account_key,currency)
);
CREATE TRIGGER record_oci_cost_anomaly_assessed_day AFTER UPDATE OF last_assessed_day ON cost_anomaly_progress
WHEN NEW.metric_id = 'oci.daily_cost' AND NEW.last_assessed_billing_account_key IS NOT NULL
BEGIN
  INSERT INTO oci_cost_anomaly_assessed_days(billing_account_key,currency,last_assessed_day)
  VALUES(NEW.last_assessed_billing_account_key,NEW.currency,NEW.last_assessed_day)
  ON CONFLICT(billing_account_key,currency) DO UPDATE SET last_assessed_day=excluded.last_assessed_day
    WHERE last_assessed_day < excluded.last_assessed_day;
END;
CREATE TRIGGER change_oci_cost_anomaly_selection AFTER UPDATE OF oci_connection_id ON cost_anomaly_notification_settings
WHEN OLD.oci_connection_id IS NOT NEW.oci_connection_id
BEGIN
  UPDATE cost_anomaly_progress SET pending_day=NULL,pending_generation=NULL,pending_token=NULL,pending_at=NULL,
    pending_source_record_key=NULL,pending_source_revision=NULL,pending_reported_cost=NULL,pending_billing_account_key=NULL,last_assessed_billing_account_key=NULL
    WHERE connection_id=OLD.oci_connection_id AND metric_id='oci.daily_cost';
  DELETE FROM notification_outbox WHERE state='pending' AND anomaly_incident_id IN (
    SELECT id FROM cost_anomaly_incidents WHERE metric_id='oci.daily_cost' AND connection_id=OLD.oci_connection_id
  );
END;

CREATE INDEX oci_cost_anomaly_scope_by_day ON cost_records(connection_id,charge_period_start,observed_at)
  WHERE metric_id='oci.daily_cost' AND resource_id IS NULL AND source_type='provider_api' AND scope='account' AND grain='daily';

-- A successful empty report supersedes every currency on the charge day.
CREATE TABLE oci_cost_empty_receipts (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  charge_day TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  PRIMARY KEY(connection_id,charge_day)
);

CREATE TRIGGER clear_pending_on_oci_empty_insert AFTER INSERT ON oci_cost_empty_receipts
BEGIN
  UPDATE cost_anomaly_progress SET pending_day=NULL,pending_generation=NULL,pending_token=NULL,pending_at=NULL,
    pending_source_record_key=NULL,pending_source_revision=NULL,pending_reported_cost=NULL,pending_billing_account_key=NULL
    WHERE connection_id=NEW.connection_id AND metric_id='oci.daily_cost' AND pending_day=NEW.charge_day AND pending_at<=NEW.observed_at;
END;

CREATE TRIGGER clear_pending_on_oci_empty_update AFTER UPDATE OF observed_at ON oci_cost_empty_receipts
BEGIN
  UPDATE cost_anomaly_progress SET pending_day=NULL,pending_generation=NULL,pending_token=NULL,pending_at=NULL,
    pending_source_record_key=NULL,pending_source_revision=NULL,pending_reported_cost=NULL,pending_billing_account_key=NULL
    WHERE connection_id=NEW.connection_id AND metric_id='oci.daily_cost' AND pending_day=NEW.charge_day AND pending_at<=NEW.observed_at;
END;
