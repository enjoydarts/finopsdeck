import { githubPersonalAbsence, githubPersonalAbsenceVersion, githubPersonalMarkerCompletenessTie,
  githubPersonalMarkerKey } from './github-cost-coverage.ts';
import { githubOrganizationAbsence, githubOrganizationMarkerCompletenessTie,
  verifiedGitHubOrganizationAmount } from './github-organization-cost-coverage.ts';
import { vercelBillingDayMarker } from './vercel-billing-coverage.ts';

/** A sibling with saved evidence can still depend on a receipt after the originating credential is removed. */
export function preserveBillingDayMarkers(db: D1Database, connectionId: string) {
  return db.prepare(`WITH receipts AS (
    SELECT absent.*, (
      SELECT peer.id FROM connections peer WHERE peer.provider_id = origin.provider_id AND peer.id <> absent.connection_id
        AND (EXISTS (SELECT 1 FROM cost_records evidence WHERE evidence.connection_id=peer.id
          AND evidence.source_record_key IN (absent.source_record_key,
            json_array(absent.metric_id,absent.resource_id,absent.billing_currency,absent.charge_period_start,absent.charge_period_end),
            CASE WHEN absent.mapping_version='${githubPersonalAbsenceVersion}' THEN ${githubPersonalMarkerKey('absent')} END,
            CASE WHEN absent.mapping_version='${githubPersonalAbsenceVersion}' THEN ${githubPersonalMarkerKey('absent',true)} END)
          AND evidence.billing_account_key=absent.billing_account_key AND evidence.source_ref=absent.source_ref)
          OR (${githubOrganizationAbsence('absent')} AND EXISTS (SELECT 1 FROM cost_records evidence
            WHERE evidence.connection_id=peer.id AND evidence.billing_account_key=absent.billing_account_key
              AND (${verifiedGitHubOrganizationAmount('evidence')} OR ${githubOrganizationAbsence('evidence')}))))
      ORDER BY peer.id LIMIT 1
    ) AS keeper FROM connections origin JOIN cost_records absent ON absent.connection_id=origin.id
    WHERE origin.id = ? AND (${githubPersonalAbsence('absent')} OR ${githubOrganizationAbsence('absent')} OR ${vercelBillingDayMarker('absent')})
  )
  INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_account_key,billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
  SELECT keeper,source_record_key,mapping_version,source_type,source_ref,billing_account_key,billing_currency,
    charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at
  FROM receipts WHERE keeper IS NOT NULL
  ON CONFLICT (connection_id,source_record_key) DO UPDATE SET observed_at=excluded.observed_at,completeness=excluded.completeness
  WHERE excluded.observed_at > cost_records.observed_at
    OR (${githubPersonalMarkerCompletenessTie}) OR (${githubOrganizationMarkerCompletenessTie})`).bind(connectionId);
}
