CREATE TABLE fx_rates (
  base_currency TEXT NOT NULL CHECK (length(base_currency) = 3),
  quote_currency TEXT NOT NULL CHECK (length(quote_currency) = 3 AND quote_currency <> base_currency),
  rate_date TEXT NOT NULL CHECK (length(rate_date) = 10),
  rate TEXT NOT NULL,
  source TEXT NOT NULL CHECK (length(trim(source)) BETWEEN 1 AND 120),
  PRIMARY KEY (base_currency, quote_currency, rate_date)
);
CREATE INDEX fx_recent ON fx_rates(rate_date DESC, base_currency, quote_currency);
