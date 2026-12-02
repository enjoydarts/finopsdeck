CREATE TABLE cost_anomaly_thresholds (
  currency TEXT PRIMARY KEY NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  minimum_absolute_increase TEXT NOT NULL CHECK (
    minimum_absolute_increase GLOB '[0-9]*' AND minimum_absolute_increase NOT GLOB '*[^0-9.]*'
    AND (
      (instr(minimum_absolute_increase,'.')=0 AND length(minimum_absolute_increase) BETWEEN 1 AND 9)
      OR (instr(minimum_absolute_increase,'.') BETWEEN 2 AND 10
        AND length(minimum_absolute_increase)-instr(minimum_absolute_increase,'.') BETWEEN 1 AND 6
        AND minimum_absolute_increase NOT GLOB '*.*.*' AND substr(minimum_absolute_increase,-1)<>'0')
    )
    AND (minimum_absolute_increase='0' OR substr(minimum_absolute_increase,1,1)<>'0'
      OR substr(minimum_absolute_increase,1,2)='0.')
  ),
  minimum_relative_increase_bps INTEGER NOT NULL CHECK (
    typeof(minimum_relative_increase_bps)='integer' AND minimum_relative_increase_bps BETWEEN 0 AND 100000
  ),
  revision TEXT NOT NULL
);
