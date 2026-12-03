CREATE INDEX cloudflare_billing_receipt_peers
  ON cloudflare_daily_billing_receipts(billing_account_key,charge_date,observed_at)
  WHERE billing_account_key IS NOT NULL;

CREATE INDEX connections_cloudflare_report_scope ON connections(id) WHERE provider_id='cloudflare';
