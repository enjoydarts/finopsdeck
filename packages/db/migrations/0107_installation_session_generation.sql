ALTER TABLE sessions ADD COLUMN installation_generation INTEGER CHECK (installation_generation>=0);

-- Before the first handoff, an older Worker can still serve setup and sign-in. After
-- handoff, only a Worker that binds new legacy sessions to the current generation may write.
CREATE TRIGGER sessions_require_installation_generation BEFORE INSERT ON sessions
WHEN EXISTS (SELECT 1 FROM workspace_installation_authority a WHERE a.id=1 AND a.generation>0
  AND NEW.installation_generation IS NOT a.generation) BEGIN
  SELECT RAISE(IGNORE);
END;
