CREATE TABLE expanded_cloudflare_workers_allowance_forecasts (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  metric_key TEXT NOT NULL CHECK (metric_key IN (
    'cloudflare.d1_metered_rows_read','cloudflare.d1_metered_rows_written','cloudflare.kv_metered_keys_deleted','cloudflare.kv_metered_keys_read','cloudflare.kv_metered_keys_written','cloudflare.kv_metered_list_requests','cloudflare.workers_standard_metered_cpu_ms','cloudflare.workers_standard_metered_requests')),
  generation INTEGER NOT NULL,
  window_start TEXT NOT NULL,
  window_end TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  usage_through TEXT NOT NULL,
  used TEXT NOT NULL,
  quota_limit TEXT NOT NULL,
  history TEXT NOT NULL CHECK (length(history) <= 2200 AND json_valid(history)
    AND json_type(history) = 'array' AND json_array_length(history) BETWEEN 1 AND 8),
  usd_prices INTEGER NOT NULL CHECK (usd_prices IN (0,1)),
  CHECK (window_start <= usage_through AND usage_through <= observed_at AND observed_at < window_end),
  PRIMARY KEY (connection_id,metric_key)
) WITHOUT ROWID;

INSERT INTO expanded_cloudflare_workers_allowance_forecasts(connection_id,metric_key,generation,window_start,window_end,
  observed_at,usage_through,used,quota_limit,history,usd_prices)
SELECT connection_id,metric_key,generation,window_start,window_end,observed_at,usage_through,used,quota_limit,history,usd_prices
FROM cloudflare_workers_allowance_forecasts;

DROP TABLE cloudflare_workers_allowance_forecasts;
ALTER TABLE expanded_cloudflare_workers_allowance_forecasts RENAME TO cloudflare_workers_allowance_forecasts;

-- Keep the Workers-only seek usable while the previous Worker is still deployed.
DROP INDEX cloudflare_workers_forecast_quota_latest;
CREATE INDEX cloudflare_workers_forecast_quota_latest
  ON quota_windows(connection_id,metric_key,unit,observed_at DESC,window_id DESC)
  WHERE scope='account' AND scope_id='account' AND kind='included' AND currency=''
    AND window_type='billing' AND window_cadence='month' AND origin='provider'
    AND (metric_key IN ('cloudflare.workers_standard_metered_cpu_ms','cloudflare.workers_standard_metered_requests')
      OR metric_key IN ('cloudflare.d1_metered_rows_read','cloudflare.d1_metered_rows_written','cloudflare.kv_metered_keys_deleted','cloudflare.kv_metered_keys_read','cloudflare.kv_metered_keys_written','cloudflare.kv_metered_list_requests','cloudflare.workers_standard_metered_cpu_ms','cloudflare.workers_standard_metered_requests'));
