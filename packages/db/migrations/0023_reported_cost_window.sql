CREATE INDEX cost_records_reported_window
  ON cost_records(CASE grain WHEN 'daily' THEN charge_period_start WHEN 'month_to_date' THEN billing_period_start END)
  WHERE reported_cost IS NOT NULL;
