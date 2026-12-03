ALTER TABLE cost_anomaly_notification_settings ADD COLUMN openrouter_connection_id
  TEXT REFERENCES connections(id) ON DELETE SET NULL;

CREATE TRIGGER change_openrouter_cost_anomaly_selection
AFTER UPDATE OF openrouter_connection_id ON cost_anomaly_notification_settings
WHEN OLD.openrouter_connection_id IS NOT NEW.openrouter_connection_id
BEGIN
  UPDATE cost_anomaly_progress SET pending_day=NULL,pending_generation=NULL,pending_token=NULL,pending_at=NULL,
    pending_source_record_key=NULL,pending_source_revision=NULL,pending_reported_cost=NULL,pending_billing_account_key=NULL
    WHERE connection_id=OLD.openrouter_connection_id AND metric_id='openrouter.daily_inference_cost';

  DELETE FROM notification_outbox WHERE state='pending' AND anomaly_incident_id IN (
    SELECT id FROM cost_anomaly_incidents
    WHERE metric_id='openrouter.daily_inference_cost' AND connection_id=OLD.openrouter_connection_id
  );
END;

CREATE TRIGGER cancel_revised_openrouter_anomaly_candidate
AFTER UPDATE OF observed_at, credit_amount ON openrouter_activity_receipts
WHEN OLD.observed_at IS NOT NEW.observed_at OR OLD.credit_amount IS NOT NEW.credit_amount
BEGIN
  UPDATE cost_anomaly_progress SET pending_day=NULL,pending_generation=NULL,pending_token=NULL,pending_at=NULL,
    pending_source_record_key=NULL,pending_source_revision=NULL,pending_reported_cost=NULL,pending_billing_account_key=NULL
    WHERE connection_id=NEW.connection_id AND metric_id='openrouter.daily_inference_cost' AND currency='USD'
      AND pending_day=NEW.charge_date AND (pending_at IS NOT NEW.observed_at OR pending_reported_cost IS NOT NEW.credit_amount);
END;
