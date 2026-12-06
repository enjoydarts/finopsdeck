-- NULL denotes an unassessed day. An empty array records a complete assessment with no eligible SKUs.
ALTER TABLE vercel_daily_cost_breakdowns ADD COLUMN product_usage TEXT
  CHECK (product_usage IS NULL OR (length(CAST(product_usage AS BLOB)) <= 16384
    AND json_valid(product_usage) AND json_type(product_usage)='array' AND json_array_length(product_usage) <= 128));
