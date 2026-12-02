CREATE TABLE fixed_contracts (
  id TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  billing_mode TEXT NOT NULL CHECK (billing_mode IN ('manual','connection')),
  connection_id TEXT REFERENCES connections(id) ON DELETE SET NULL,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  url TEXT,
  cadence TEXT NOT NULL CHECK (cadence IN ('monthly','yearly')),
  starts_on TEXT NOT NULL,
  ends_on TEXT,
  first_renewal_on TEXT NOT NULL,
  amount TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  tax_treatment TEXT NOT NULL CHECK (tax_treatment IN ('included','excluded','exempt','unknown')),
  tax_amount TEXT,
  archived_at TEXT,
  CHECK (billing_mode = 'connection' OR connection_id IS NULL),
  CHECK (first_renewal_on >= starts_on AND (ends_on IS NULL OR ends_on > starts_on))
);
CREATE INDEX fixed_contracts_active ON fixed_contracts(archived_at, name, id);

-- Keep an immutable snapshot and original source identity after ledger corrections or connection deletion.
CREATE TABLE contract_charge_links (
  id TEXT PRIMARY KEY NOT NULL,
  contract_id TEXT NOT NULL REFERENCES fixed_contracts(id),
  renewal_on TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  source_record_key TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  payer_key TEXT,
  charge_key TEXT NOT NULL,
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  observed_at TEXT NOT NULL,
  linked_at TEXT NOT NULL,
  unlinked_at TEXT
);
CREATE UNIQUE INDEX contract_charge_occurrence ON contract_charge_links(contract_id, renewal_on) WHERE unlinked_at IS NULL;
CREATE UNIQUE INDEX contract_charge_source ON contract_charge_links(connection_id, source_record_key) WHERE unlinked_at IS NULL;
-- Known billing accounts can appear under several credentials and source-key mappings.
CREATE UNIQUE INDEX contract_charge_account_line ON contract_charge_links(provider_id, charge_key, payer_key) WHERE unlinked_at IS NULL;
CREATE UNIQUE INDEX contract_charge_account_source ON contract_charge_links(provider_id, source_record_key, payer_key) WHERE unlinked_at IS NULL;
CREATE INDEX contract_link_history ON contract_charge_links(contract_id, renewal_on DESC, linked_at DESC);
CREATE INDEX contract_period_links ON contract_charge_links(renewal_on, contract_id) WHERE unlinked_at IS NULL;

CREATE TRIGGER contract_link_revision AFTER INSERT ON contract_charge_links BEGIN
  UPDATE fixed_contracts SET revision = revision + 1 WHERE id = NEW.contract_id;
END;
CREATE TRIGGER contract_unlink_revision AFTER UPDATE OF unlinked_at ON contract_charge_links BEGIN
  UPDATE fixed_contracts SET revision = revision + 1 WHERE id = NEW.contract_id;
END;

-- SET NULL from a parent deletion invalidates forms opened before that change.
CREATE TRIGGER contract_scope_revision AFTER UPDATE OF connection_id, project_id ON fixed_contracts
WHEN NEW.revision = OLD.revision AND (NEW.connection_id IS NOT OLD.connection_id OR NEW.project_id IS NOT OLD.project_id)
BEGIN
  UPDATE fixed_contracts SET revision = revision + 1 WHERE id = NEW.id;
END;

-- A complete billed charge can be selected without scanning the payer's unrelated cost history.
-- Normalize decimal text exactly (including legacy zero padding), with no REAL/NUMERIC conversion.
CREATE INDEX contract_billed_candidates ON cost_records (
  connection_id, billing_currency,
  (COALESCE(NULLIF(ltrim(substr(billed_cost || '.', 1, instr(billed_cost || '.', '.') - 1), '0'), ''), '0') ||
    rtrim('.' || (CASE WHEN instr(billed_cost, '.') > 0 THEN rtrim(substr(billed_cost, instr(billed_cost, '.') + 1), '0') ELSE '' END), '.')),
  observed_at DESC, source_record_key
) WHERE billed_cost IS NOT NULL AND completeness = 'complete' AND grain <> 'month_to_date'
  AND source_type IN ('provider_api','native_focus');

-- Correlate same-looking report lines on other credentials, including rows with no known payer.
CREATE INDEX contract_billed_peer_line ON cost_records(connection_id, metric_id, resource_id, charge_period_start)
  WHERE billed_cost IS NOT NULL;
