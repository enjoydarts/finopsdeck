import { moonshotAdminWalletMetric } from './moonshot-wallet-visibility.ts';

/** A notified wallet episode belongs to the current payer association, independently of refresh failures. */
export function activeMoonshotBalanceEpisode(connectionAlias = 'c', alertAlias = 'a', detailAlias = 'd') {
  return `(${connectionAlias}.provider_id IS NOT 'moonshot' OR ${alertAlias}.kind IS NOT 'low_balance'
    OR ${detailAlias}.resource_id IS NOT 'account' OR ${detailAlias}.metric_id IS NOT '${moonshotAdminWalletMetric}'
    OR NOT EXISTS (
      SELECT 1 FROM moonshot_forecast_payers alert_payer WHERE alert_payer.connection_id = ${connectionAlias}.id
        AND NOT (${detailAlias}.currency = alert_payer.currency AND (
          ${detailAlias}.payer_checkpoint_at IS alert_payer.observed_at OR (
            ${detailAlias}.payer_checkpoint_at IS NULL AND EXISTS (
              SELECT 1 FROM moonshot_wallet_receipts alert_wallet WHERE alert_wallet.connection_id = ${connectionAlias}.id
                AND alert_wallet.generation = ${connectionAlias}.generation
                AND alert_wallet.billing_account_key = alert_payer.billing_account_key
                AND alert_wallet.currency = alert_payer.currency AND alert_wallet.observed_at = ${alertAlias}.created_at
                AND alert_wallet.observed_at >= alert_payer.observed_at
            )
          )
        ))
    ))`;
}
