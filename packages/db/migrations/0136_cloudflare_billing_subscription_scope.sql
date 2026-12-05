-- A subscription scope is a digest of the complete Cloudflare subscription set for a closed UTC day.
ALTER TABLE cloudflare_daily_billing_receipts ADD COLUMN subscription_scope TEXT CHECK (
  subscription_scope IS NULL OR (length(subscription_scope) = 64 AND subscription_scope NOT GLOB '*[^a-f0-9]*')
);
ALTER TABLE utc_forecast_samples ADD COLUMN cloudflare_subscription_scope TEXT CHECK (
  cloudflare_subscription_scope IS NULL OR (source = 'cloudflare_metered'
    AND length(cloudflare_subscription_scope) = 64 AND cloudflare_subscription_scope NOT GLOB '*[^a-f0-9]*')
);
