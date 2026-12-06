import type { Connection } from './data.ts';
import { githubCostAccountCtes } from './github-cost-comparison.ts';

export async function getCostAnomalyNotificationSettings(db: D1Database) {
  const row = await db.prepare(`
    SELECT enabled, oci_connection_id AS ociConnectionId, oci_dimension_digest_enabled AS ociDimensionDigestEnabled
    FROM cost_anomaly_notification_settings WHERE id = 1
  `).first<{ enabled: number; ociConnectionId: string | null; ociDimensionDigestEnabled: number }>();
  return {
    enabled: row?.enabled === 1,
    ociConnectionId: row?.ociConnectionId ?? null,
    ociDimensionDigestEnabled: row?.ociDimensionDigestEnabled === 1
  };
}

export async function setCostAnomalyNotifications(
  db: D1Database, enabled: boolean, ociConnectionId?: string | null, ociDimensionDigestEnabled?: boolean
): Promise<boolean> {
  const saved = await db.prepare(`
    UPDATE cost_anomaly_notification_settings SET enabled = ?1,
      oci_connection_id = CASE WHEN ?3 = 1 THEN ?2 ELSE oci_connection_id END,
      oci_dimension_digest_enabled = COALESCE(?4, oci_dimension_digest_enabled)
    WHERE id = 1 AND (?2 IS NULL OR EXISTS (SELECT 1 FROM connections WHERE id = ?2 AND provider_id = 'oci'))
    RETURNING id
  `).bind(Number(enabled), ociConnectionId ?? null, Number(ociConnectionId !== undefined),
    ociDimensionDigestEnabled === undefined ? null : Number(ociDimensionDigestEnabled)).first<{ id: number }>();
  return saved !== null;
}

export async function getOpenRouterCostAnomalyConnection(db: D1Database): Promise<string | null> {
  const row = await db.prepare(`
    SELECT openrouter_connection_id AS connectionId FROM cost_anomaly_notification_settings WHERE id = 1
  `).first<{ connectionId: string | null }>();
  return row?.connectionId ?? null;
}

export async function getOpenRouterCostAnomalySettings(db: D1Database) {
  const row = await db.prepare(`
    SELECT openrouter_connection_id AS connectionId, openrouter_group_connection_id AS groupConnectionId
    FROM cost_anomaly_notification_settings WHERE id = 1
  `).first<{ connectionId: string | null; groupConnectionId: string | null }>();
  const connectionId = row?.connectionId ?? null;
  return { connectionId, groupEnabled: connectionId !== null && connectionId === row?.groupConnectionId };
}

export async function setOpenRouterCostAnomalyConnection(db: D1Database, id: string | null, groupEnabled?: boolean): Promise<boolean> {
  const saved = await db.prepare(`
    UPDATE cost_anomaly_notification_settings SET openrouter_connection_id = ?1,
      openrouter_group_connection_id = CASE
        WHEN ?1 IS NULL OR ?2 = 0 THEN NULL
        WHEN ?2 = 1 THEN ?1
        WHEN openrouter_connection_id = ?1 THEN openrouter_group_connection_id
      END
    WHERE id = 1 AND (?1 IS NULL OR EXISTS (SELECT 1 FROM connections WHERE id = ?1 AND provider_id = 'openrouter'))
    RETURNING id
  `).bind(id, groupEnabled === undefined ? null : Number(groupEnabled)).first<{ id: number }>();
  return saved !== null;
}

type OpenAIAnomalyChoice = Pick<Connection, 'id' | 'label' | 'status'>;

export async function getOpenAICostAnomalySettings(db: D1Database) {
  const { results } = await db.prepare(`
    SELECT s.openai_connection_id AS connectionId, c.id, c.label, c.status
    FROM cost_anomaly_notification_settings s
    LEFT JOIN connections c ON c.provider_id = 'openai' AND (c.status <> 'paused' OR c.id = s.openai_connection_id)
    WHERE s.id = 1 ORDER BY c.label COLLATE NOCASE, c.id
  `).all<{ connectionId: string | null } & (OpenAIAnomalyChoice | { id: null; label: null; status: null })>();
  return {
    connectionId: results[0]?.connectionId ?? null,
    choices: results.flatMap(({ id, label, status }) => id === null ? [] : [{ id, label, status }])
  };
}

export async function setOpenAICostAnomalyConnection(db: D1Database, id: string | null): Promise<boolean> {
  const saved = await db.prepare(`
    UPDATE cost_anomaly_notification_settings SET openai_connection_id = ?1
    WHERE id = 1 AND (?1 IS NULL OR EXISTS (
      SELECT 1 FROM connections WHERE id = ?1 AND provider_id = 'openai' AND status <> 'paused'
    ))
    RETURNING id
  `).bind(id).first<{ id: number }>();
  return saved !== null;
}

export async function getMoonshotCostAnomalyConnection(db: D1Database): Promise<string | null> {
  const row = await db.prepare(`
    SELECT moonshot_connection_id AS connectionId FROM cost_anomaly_notification_settings WHERE id = 1
  `).first<{ connectionId: string | null }>();
  return row?.connectionId ?? null;
}

// A successful regular organization lookup establishes the payer even without a wallet balance.
export const moonshotOrganizationConnection = `c.provider_id='moonshot' AND c.status<>'paused'
  AND CASE WHEN c.collection_sources IS NULL THEN 1
    WHEN NOT json_valid(c.collection_sources) OR octet_length(c.collection_sources)>65536 THEN 0
    ELSE NOT EXISTS (SELECT 1 FROM json_each(c.collection_sources) s
      WHERE s.type='object' AND s.value->>'$.id'='moonshot-inference-balance') END`;

const moonshotProductEligible = `${moonshotOrganizationConnection}
  AND EXISTS (SELECT 1 FROM moonshot_forecast_payers p WHERE p.connection_id=c.id)`;

export async function getMoonshotCostAnomalySettings(db: D1Database) {
  const row = await db.prepare(`
    SELECT s.moonshot_connection_id AS connectionId, c.id=s.moonshot_product_connection_id AS productEnabled,
      ${moonshotProductEligible} AS productEligible
    FROM cost_anomaly_notification_settings s LEFT JOIN connections c ON c.id=s.moonshot_connection_id WHERE s.id=1
  `).first<{connectionId:string|null; productEnabled:number|null; productEligible:number|null}>();
  return {connectionId:row?.connectionId ?? null, productEnabled:row?.productEnabled===1, productEligible:row?.productEligible===1};
}

export async function setMoonshotCostAnomalyConnection(db: D1Database, id: string | null, productEnabled?: boolean): Promise<boolean> {
  const saved = await db.prepare(`
    UPDATE cost_anomaly_notification_settings SET moonshot_connection_id=?1,
      moonshot_product_connection_id=CASE
        WHEN ?1 IS NULL OR moonshot_connection_id IS NOT ?1 OR ?2=0 THEN NULL
        WHEN ?2=1 OR moonshot_product_connection_id=?1 THEN ?1
      END
    WHERE id=1 AND (?2 IS NOT 1 OR (?1 IS NOT NULL AND moonshot_connection_id=?1))
      AND (?1 IS NULL OR EXISTS (SELECT 1 FROM connections c WHERE c.id=?1 AND c.provider_id='moonshot'
        AND (?2 IS NOT 1 OR (${moonshotProductEligible}))))
    RETURNING id
  `).bind(id,productEnabled===undefined ? null : Number(productEnabled)).first<{ id: number }>();
  return saved !== null;
}

export async function getVercelCostAnomalyConnection(db:D1Database):Promise<string|null> {
  const row = await db.prepare(`SELECT vercel_connection_id AS connectionId
    FROM cost_anomaly_notification_settings WHERE id=1`).first<{connectionId:string|null}>();
  return row?.connectionId ?? null;
}

export async function getVercelCostAnomalySettings(db: D1Database) {
  const row = await db.prepare(`
    SELECT s.vercel_connection_id AS connectionId, c.id IS NOT NULL AS productEligible,
      c.id = s.vercel_product_connection_id AS productEnabled
    FROM cost_anomaly_notification_settings s
    LEFT JOIN connections c ON c.id = s.vercel_connection_id AND c.provider_id = 'vercel' AND c.status <> 'paused'
    WHERE s.id = 1
  `).first<{ connectionId: string | null; productEligible: number; productEnabled: number | null }>();
  return { connectionId: row?.connectionId ?? null, productEnabled: row?.productEnabled === 1, productEligible: row?.productEligible === 1 };
}

export async function setVercelCostAnomalyConnection(db: D1Database, id: string | null, productEnabled?: boolean): Promise<boolean> {
  const saved = await db.prepare(`
    UPDATE cost_anomaly_notification_settings SET vercel_connection_id = ?1,
      vercel_product_connection_id = CASE
        WHEN ?1 IS NULL OR vercel_connection_id IS NOT ?1 OR ?2 = 0 THEN NULL
        WHEN ?2 = 1 OR vercel_product_connection_id = ?1 THEN ?1
      END
    WHERE id = 1 AND (?2 IS NULL OR vercel_connection_id IS ?1)
      AND (?2 IS NOT 1 OR ?1 IS NOT NULL)
      AND (?1 IS NULL OR EXISTS (SELECT 1 FROM connections WHERE id = ?1 AND provider_id = 'vercel' AND status <> 'paused'))
    RETURNING id
  `).bind(id, productEnabled === undefined ? null : Number(productEnabled)).first<{ id: number }>();
  return saved !== null;
}

export async function getAimlapiCostAnomalySettings(db: D1Database) {
  const row = await db.prepare(`
    SELECT s.aimlapi_connection_id AS connectionId, active.id = s.aimlapi_model_connection_id AS modelEnabled
    FROM cost_anomaly_notification_settings s
    LEFT JOIN connections active ON active.id = s.aimlapi_connection_id
      AND active.provider_id = 'aimlapi' AND active.status <> 'paused'
    WHERE s.id = 1
  `).first<{ connectionId: string | null; modelEnabled: number | null }>();
  return { connectionId: row?.connectionId ?? null, modelEnabled: row?.modelEnabled === 1 };
}

export async function setAimlapiCostAnomalyConnection(db: D1Database, id: string | null, modelEnabled?: boolean): Promise<boolean> {
  const saved = await db.prepare(`
    UPDATE cost_anomaly_notification_settings SET aimlapi_connection_id = ?1,
      aimlapi_model_connection_id = CASE
        WHEN ?1 IS NULL OR aimlapi_connection_id IS NOT ?1 OR ?2 = 0 THEN NULL
        WHEN ?2 = 1 OR aimlapi_model_connection_id = ?1 THEN ?1
      END
    WHERE id = 1 AND (?1 IS NULL OR EXISTS (
      SELECT 1 FROM connections WHERE id = ?1 AND provider_id = 'aimlapi' AND status <> 'paused'
    ))
    RETURNING id
  `).bind(id, modelEnabled === undefined ? null : Number(modelEnabled)).first<{ id: number }>();
  return saved !== null;
}

type GitHubAnomalyChoice = Pick<Connection,'id'|'label'|'status'>;

export async function getGitHubCostAnomalySettings(db: D1Database, observedThrough = new Date().toISOString()) {
  const { results } = await db.prepare(`
    WITH ${githubCostAccountCtes(false,true)}
    SELECT s.github_connection_id AS connectionId, s.github_product_connection_id AS productConnectionId,
      a.id, a.label, a.status
      FROM cost_anomaly_notification_settings s
      LEFT JOIN accounts a ON a.personal <> a.organization AND (a.status <> 'paused' OR a.id = s.github_connection_id)
      WHERE s.id = 1 ORDER BY a.label,a.id
  `).bind(observedThrough).all<{ connectionId: string | null; productConnectionId: string | null } &
    (GitHubAnomalyChoice | { id: null; label: null; status: null })>();
  const connectionId = results[0]?.connectionId ?? null;
  return {
    connectionId,
    productEnabled: connectionId !== null && connectionId === results[0]?.productConnectionId,
    choices: results.flatMap(({ id, label, status }) => id === null ? [] : [{ id, label, status }])
  };
}

export async function setGitHubCostAnomalyConnection(
  db: D1Database, id: string | null, observedThrough = new Date().toISOString(), productEnabled?: boolean
): Promise<boolean> {
  const saved = await db.prepare(`
    WITH ${githubCostAccountCtes(true,true)}
    UPDATE cost_anomaly_notification_settings SET github_connection_id = ?2,
      github_product_connection_id = CASE
        WHEN ?2 IS NULL OR ?3 = 0 THEN NULL
        WHEN ?3 = 1 THEN ?2
        WHEN github_connection_id = ?2 AND github_product_connection_id = ?2 THEN ?2
      END
    WHERE id = 1 AND (?2 IS NULL OR EXISTS (
      SELECT 1 FROM accounts WHERE status <> 'paused' AND personal <> organization
    ))
    RETURNING id
  `).bind(observedThrough,id,productEnabled === undefined ? null : Number(productEnabled)).first<{ id: number }>();
  return saved !== null;
}

export async function getCloudflareCostAnomalyConnection(db: D1Database): Promise<string | null> {
  const row = await db.prepare(`
    SELECT cloudflare_connection_id AS connectionId FROM cost_anomaly_notification_settings WHERE id = 1
  `).first<{ connectionId: string | null }>();
  return row?.connectionId ?? null;
}

type CloudflareDailyBillingState = 'running' | 'recorded' | 'no_data' | 'partial' | 'failed' | 'canceled';

export async function getCloudflareDailyBillingSettings(db: D1Database, now = Date.now()) {
  const row = await db.prepare(`
    SELECT s.cloudflare_connection_id AS connectionId, s.cloudflare_daily_billing_enabled AS enabled,
      r.state, r.charge_date AS chargeDate, r.started_at AS startedAt, r.finished_at AS finishedAt
    FROM cost_anomaly_notification_settings s
    LEFT JOIN cloudflare_daily_billing_run r ON r.id = 1 AND r.connection_id = s.cloudflare_connection_id
    WHERE s.id = 1
  `).first<{
    connectionId: string | null; enabled: number; state: CloudflareDailyBillingState | null;
    chargeDate: string | null; startedAt: string | null; finishedAt: string | null;
  }>();
  const lastAttempt = row?.state && row.chargeDate && row.startedAt ? {
    state: row.state === 'running' && Date.parse(row.startedAt) <= now - 10 * 60_000 ? 'failed' as const : row.state,
    chargeDate: row.chargeDate,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt
  } : null;
  return { connectionId: row?.connectionId ?? null, enabled: Boolean(row?.connectionId && row.enabled === 1), lastAttempt };
}

export async function setCloudflareCostAnomalyConnection(db: D1Database, id: string | null, dailyBilling?: boolean): Promise<boolean> {
  const saved = await db.prepare(`
    UPDATE cost_anomaly_notification_settings SET cloudflare_connection_id = ?1,
      cloudflare_daily_billing_enabled = CASE
        WHEN ?1 IS NULL THEN 0
        WHEN ?2 IS NOT NULL THEN ?2
        WHEN cloudflare_connection_id = ?1 THEN cloudflare_daily_billing_enabled
        ELSE 0
      END
    WHERE id = 1 AND (?1 IS NULL OR EXISTS (SELECT 1 FROM connections WHERE id = ?1 AND provider_id = 'cloudflare'))
    RETURNING id
  `).bind(id, dailyBilling === undefined ? null : Number(dailyBilling)).first<{ id: number }>();
  return saved !== null;
}
