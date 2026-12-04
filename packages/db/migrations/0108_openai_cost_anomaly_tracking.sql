ALTER TABLE cost_anomaly_notification_settings ADD COLUMN openai_connection_id
  TEXT REFERENCES connections(id) ON DELETE SET NULL;

CREATE TRIGGER change_openai_cost_anomaly_selection
AFTER UPDATE OF openai_connection_id ON cost_anomaly_notification_settings
WHEN OLD.openai_connection_id IS NOT NEW.openai_connection_id
BEGIN
  UPDATE cost_anomaly_progress SET pending_day=NULL,pending_generation=NULL,pending_token=NULL,pending_at=NULL,
    pending_source_record_key=NULL,pending_source_revision=NULL,pending_reported_cost=NULL,pending_billing_account_key=NULL
    WHERE connection_id=OLD.openai_connection_id AND metric_id='openai.daily_cost';

  DELETE FROM notification_outbox WHERE state='pending' AND anomaly_incident_id IN (
    SELECT id FROM cost_anomaly_incidents
    WHERE connection_id=OLD.openai_connection_id AND metric_id='openai.daily_cost'
  );
END;
