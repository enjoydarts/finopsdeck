-- Keep original email snapshots whose exact reporting date or window was not established.
CREATE TABLE unverified_email_windows_0046 (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  resource_id TEXT NOT NULL,
  metric_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  unit TEXT NOT NULL,
  currency TEXT NOT NULL,
  source TEXT NOT NULL,
  quality TEXT NOT NULL,
  coverage TEXT NOT NULL,
  completeness TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  period_start TEXT,
  period_end TEXT,
  provider_updated_at TEXT,
  reset_at TEXT,
  reported_date TEXT
);
CREATE INDEX unverified_email_windows_0046_connection ON unverified_email_windows_0046(connection_id);

INSERT INTO unverified_email_windows_0046
SELECT DISTINCT m.*
FROM (
  SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,
    observed_at,period_start,period_end,provider_updated_at,reset_at,reported_date FROM observations
  UNION ALL
  SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,
    observed_at,period_start,period_end,provider_updated_at,reset_at,reported_date FROM metric_current
) m JOIN connections c ON c.id = m.connection_id
WHERE m.source = 'api' AND (
  (c.provider_id='brevo' AND m.metric_id IN ('brevo.today_requests','brevo.today_delivered') AND m.reported_date IS NULL)
  OR (c.provider_id='resend' AND m.metric_id IN ('resend.monthly_emails','resend.monthly_limit','resend.monthly_remaining')
    AND (m.period_start IS NOT NULL OR m.period_end IS NOT NULL OR m.kind='period_total'))
);

-- A Resend monthly value remains a valid sample at its original receipt.
UPDATE OR IGNORE observations
SET kind = CASE WHEN metric_id='resend.monthly_emails' THEN 'gauge' ELSE kind END,
  period_start = NULL, period_end = NULL
WHERE source='api' AND connection_id IN (SELECT id FROM connections WHERE provider_id='resend')
  AND metric_id IN ('resend.monthly_emails','resend.monthly_limit','resend.monthly_remaining');
UPDATE metric_current
SET kind = CASE WHEN metric_id='resend.monthly_emails' THEN 'gauge' ELSE kind END,
  period_start = NULL, period_end = NULL
WHERE source='api' AND connection_id IN (SELECT id FROM connections WHERE provider_id='resend')
  AND metric_id IN ('resend.monthly_emails','resend.monthly_limit','resend.monthly_remaining');

-- A collision can arise if a corrected same-timestamp sample already exists.
-- Its earlier window remains available in the archive above.
DELETE FROM observations
WHERE source='api' AND connection_id IN (SELECT id FROM connections WHERE provider_id='resend')
  AND metric_id IN ('resend.monthly_emails','resend.monthly_limit','resend.monthly_remaining')
  AND (period_start IS NOT NULL OR period_end IS NOT NULL);

DELETE FROM observations
WHERE source='api' AND connection_id IN (SELECT id FROM connections WHERE provider_id='brevo')
  AND metric_id IN ('brevo.today_requests','brevo.today_delivered') AND reported_date IS NULL;
DELETE FROM metric_current
WHERE source='api' AND connection_id IN (SELECT id FROM connections WHERE provider_id='brevo')
  AND metric_id IN ('brevo.today_requests','brevo.today_delivered') AND reported_date IS NULL;
