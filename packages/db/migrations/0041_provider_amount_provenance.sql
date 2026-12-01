-- Preserve API readings whose period, unit, or financial classification cannot be confirmed.
CREATE TABLE unverified_provider_observations_0041 (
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
CREATE INDEX unverified_provider_observations_0041_connection ON unverified_provider_observations_0041(connection_id,metric_id);

CREATE VIEW retired_provider_amounts_0041 AS
SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at,
  period_start,period_end,provider_updated_at,reset_at,reported_date
FROM (
  SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at,
    period_start,period_end,provider_updated_at,reset_at,reported_date FROM observations
  UNION
  SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at,
    period_start,period_end,provider_updated_at,reset_at,reported_date FROM metric_current
) o JOIN connections c ON c.id = o.connection_id
WHERE o.source = 'api' AND (
  (c.provider_id = 'elevenlabs' AND (o.metric_id IN ('elevenlabs.daily_base_usage_cost','elevenlabs.daily_billed_quantity',
    'elevenlabs.daily_credits_used','elevenlabs.current_overage_cost') OR
    o.metric_id GLOB 'elevenlabs.open_invoice_*' OR o.metric_id GLOB 'elevenlabs.next_invoice_*'))
  OR (c.provider_id = 'bunny' AND (
    (o.metric_id GLOB 'bunny.monthly_*' AND (o.period_start IS NOT NULL OR o.kind = 'cost'))
    OR o.metric_id IN ('bunny.daily_origin_response_ms','bunny.daily_cached_bandwidth_bytes','bunny.daily_origin_requests',
      'bunny.daily_origin_shield_bandwidth_bytes','bunny.daily_origin_shield_internal_bandwidth_bytes',
      'bunny.daily_3xx_responses','bunny.daily_4xx_responses','bunny.daily_5xx_responses')))
  OR (c.provider_id = 'gandi' AND o.metric_id IN ('gandi.annual_purchases','gandi.outstanding_orders'))
);

INSERT INTO unverified_provider_observations_0041 SELECT * FROM retired_provider_amounts_0041;
DROP VIEW retired_provider_amounts_0041;

DELETE FROM observations AS o WHERE o.source = 'api' AND EXISTS (
  SELECT 1 FROM unverified_provider_observations_0041 a WHERE a.connection_id = o.connection_id AND a.metric_id = o.metric_id
    AND a.resource_id = o.resource_id AND a.observed_at = o.observed_at AND a.currency = o.currency
);
DELETE FROM metric_current AS o WHERE o.source = 'api' AND EXISTS (
  SELECT 1 FROM unverified_provider_observations_0041 a WHERE a.connection_id = o.connection_id AND a.metric_id = o.metric_id
    AND a.resource_id = o.resource_id AND a.observed_at = o.observed_at AND a.currency = o.currency
);
