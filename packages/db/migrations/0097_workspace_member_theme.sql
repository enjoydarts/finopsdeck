-- Keep the bootstrap owner's browser theme until it is saved to the account.
ALTER TABLE workspace_members ADD COLUMN theme TEXT CHECK (theme IN ('system','light','dark'));
