CREATE TABLE workspace_members (
  id TEXT PRIMARY KEY,
  bootstrap_admin_id INTEGER UNIQUE REFERENCES admin(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner','admin','viewer')),
  status TEXT NOT NULL CHECK (status IN ('pending','active','suspended')),
  locale TEXT NOT NULL CHECK (locale IN ('en','ja','zh-CN','zh-TW','es','it','fr','de','ko','pt')),
  time_zone TEXT NOT NULL,
  display_currency TEXT NOT NULL CHECK (length(display_currency) = 3),
  created_at TEXT NOT NULL,
  CHECK ((id='bootstrap-owner') = (bootstrap_admin_id IS NOT NULL))
) WITHOUT ROWID;

INSERT INTO workspace_members(id,bootstrap_admin_id,role,status,locale,time_zone,display_currency,created_at)
SELECT 'bootstrap-owner',id,'owner','active',locale,time_zone,display_currency,created_at FROM admin WHERE id=1;

CREATE TRIGGER bootstrap_owner_setup AFTER INSERT ON admin BEGIN
  INSERT INTO workspace_members(id,bootstrap_admin_id,role,status,locale,time_zone,display_currency,created_at)
  VALUES ('bootstrap-owner',NEW.id,'owner','active',NEW.locale,NEW.time_zone,NEW.display_currency,NEW.created_at);
END;

-- A previous Worker can still create owner sessions and write its settings during rollout.
CREATE TRIGGER bootstrap_owner_preferences AFTER UPDATE OF locale,time_zone,display_currency ON admin BEGIN
  UPDATE workspace_members SET locale=NEW.locale,time_zone=NEW.time_zone,display_currency=NEW.display_currency
  WHERE bootstrap_admin_id=NEW.id;
END;
