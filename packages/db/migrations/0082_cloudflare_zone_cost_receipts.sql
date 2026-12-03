ALTER TABLE cloudflare_daily_billing_receipts ADD COLUMN zone_charges TEXT CHECK (zone_charges IS NULL OR (
  length(CAST(zone_charges AS BLOB)) <= 16384 AND json_valid(zone_charges) AND json_type(zone_charges) = 'array'
));
