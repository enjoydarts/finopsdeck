export const moonshotAdminWalletMetric = 'moonshot.admin_available_balance';

function matchesPayer(wallet: string) {
  return `${wallet}.billing_account_key = wallet_payer.billing_account_key
    AND ${wallet}.currency = wallet_payer.currency AND ${wallet}.observed_at >= wallet_payer.observed_at`;
}

// The checkpoint changes only when the payer or native currency changes. Its stamp also
// rejects a pre-switch wallet when the connection returns to a previously used payer.
// The single stored row cannot reconstruct an earlier identity if the read clock precedes it.
function acceptsPayerCheckpoint(connectionId: string, proof: string) {
  return `NOT EXISTS (SELECT 1 FROM moonshot_forecast_payers wallet_payer
    WHERE wallet_payer.connection_id = ${connectionId}
      AND NOT (${proof}))`;
}

/** Applies to a same-generation wallet receipt already selected for this Moonshot connection. */
export function activeMoonshotWalletReceipt(walletAlias: string, connectionAlias: string) {
  return acceptsPayerCheckpoint(`${connectionAlias}.id`,matchesPayer(walletAlias));
}

function activeWalletPoint(metricAlias: string, proof: string) {
  const connectionId = `${metricAlias}.connection_id`;
  return `(${metricAlias}.metric_id <> '${moonshotAdminWalletMetric}' OR ${metricAlias}.resource_id <> 'account'
    OR NOT EXISTS (SELECT 1 FROM connections wallet_connection
      WHERE wallet_connection.id = ${connectionId} AND wallet_connection.provider_id = 'moonshot')
    OR ${acceptsPayerCheckpoint(connectionId,proof)})`;
}

function receiptForWalletPoint(metricAlias: string, currentSlot = '') {
  return `EXISTS (SELECT 1 FROM moonshot_wallet_receipts wallet_receipt
    JOIN connections wallet_owner ON wallet_owner.id = wallet_receipt.connection_id
      AND wallet_owner.generation = wallet_receipt.generation
    ${currentSlot}
    WHERE wallet_receipt.connection_id = ${metricAlias}.connection_id
      AND wallet_receipt.currency = ${metricAlias}.currency AND wallet_receipt.observed_at = ${metricAlias}.observed_at
      AND ${matchesPayer('wallet_receipt')})`;
}

/** Gate current wallet readings against the exact receipt once the payer is known. */
export function activeMoonshotWalletObservation(metricAlias = 'm') {
  return activeWalletPoint(metricAlias,receiptForWalletPoint(metricAlias));
}

/** The mutable receipt can verify only the current wallet sample in the default trend. */
export function activeMoonshotWalletChartPoint(metricAlias = 'm') {
  const currentSlot = `JOIN metric_current wallet_current ON wallet_current.connection_id = wallet_receipt.connection_id
      AND wallet_current.resource_id = ${metricAlias}.resource_id AND wallet_current.metric_id = '${moonshotAdminWalletMetric}'
      AND wallet_current.currency = wallet_receipt.currency AND wallet_current.observed_at = wallet_receipt.observed_at`;
  return activeWalletPoint(metricAlias,receiptForWalletPoint(metricAlias,currentSlot));
}
