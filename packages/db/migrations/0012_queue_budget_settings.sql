CREATE TABLE queue_budget_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  daily_limit INTEGER NOT NULL CHECK (typeof(daily_limit) = 'integer' AND daily_limit BETWEEN 0 AND 6000),
  revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision >= 0)
);

INSERT INTO queue_budget_settings (id, daily_limit, revision) VALUES (1, 6000, 0);
