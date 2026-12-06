import { scoreNeonComputeCycleForecast, type NeonCycleProjection, type NeonCycleScore } from './neon-compute-cycle-model.ts';
import type { NeonComputeQuote } from './neon-compute-quote.ts';

export interface NeonCycleBacktest {
  issuedAt: string;
  periodStart: string;
  periodEnd: string;
  forecast: NeonCycleProjection['forecast'];
  score: NeonCycleScore | null;
}

const active = "c.provider_id = 'neon' AND c.status <> 'paused'";
const quoteJoin = `JOIN neon_organization_compute_quotes q ON q.connection_id = c.id AND q.generation = c.generation
  JOIN credentials k ON k.connection_id = c.id`;

export async function loadNeonComputeCycleIssues(db:D1Database,id:string,now:Date):Promise<NeonCycleBacktest[]> {
  const stamp = now.toISOString();
  const {results} = await db.prepare(`SELECT i.forecast, i.outcome
    FROM connections c JOIN credentials k ON k.connection_id = c.id
    JOIN neon_organization_compute_cycle_issues i ON i.connection_id = c.id AND i.generation = c.generation
    WHERE c.id = ? AND ${active} AND i.issued_at <= ?
    ORDER BY i.period_end DESC LIMIT 2`).bind(id,stamp).all<{forecast:string;outcome:string|null}>();
  return results.map(row => {
    const {issuedAt,periodStart,periodEnd,forecast} = JSON.parse(row.forecast) as NeonCycleProjection;
    const score = row.outcome ? JSON.parse(row.outcome) as NeonCycleScore : null;
    return {issuedAt,periodStart,periodEnd,forecast,score:score && score.observedAt <= stamp ? score : null};
  });
}

export async function recordNeonComputeCycleIssue(db:D1Database,id:string,quote:NeonComputeQuote,forecast:NeonCycleProjection) {
  const serialized = JSON.stringify(quote);
  const insert = db.prepare(`INSERT INTO neon_organization_compute_cycle_issues (connection_id,generation,period_end,issued_at,forecast)
    SELECT c.id,c.generation,?3,?4,?5 FROM connections c ${quoteJoin}
    WHERE c.id = ?1 AND ${active} AND q.cycle_eligible = 1 AND q.quote = ?2
    ON CONFLICT(connection_id,generation,period_end) DO NOTHING`)
    .bind(id,serialized,forecast.periodEnd,forecast.issuedAt,JSON.stringify(forecast));
  const prune = db.prepare(`DELETE FROM neon_organization_compute_cycle_issues AS issue
    WHERE issue.connection_id = ?1 AND EXISTS (
      SELECT 1 FROM connections c ${quoteJoin}
      WHERE c.id = ?1 AND ${active} AND q.cycle_eligible = 1 AND q.quote = ?2
      AND (issue.generation <> c.generation OR issue.period_end < (
        SELECT newest.period_end FROM neon_organization_compute_cycle_issues newest
        WHERE newest.connection_id = c.id AND newest.generation = c.generation
        ORDER BY newest.period_end DESC LIMIT 1 OFFSET 1
      ))
    )`).bind(id,serialized);
  const [written] = await db.batch([insert,prune]);
  return written.meta.changes === 1;
}

export async function recordNeonComputeCycleOutcome(db:D1Database,id:string,quote:NeonComputeQuote) {
  if (quote.periodEnd === null) return false;
  const serialized = JSON.stringify(quote);
  const match = await db.prepare(`SELECT i.generation,i.forecast FROM connections c ${quoteJoin}
    JOIN neon_organization_compute_cycle_issues i ON i.connection_id = c.id AND i.generation = c.generation AND i.period_end = ?3
    WHERE c.id = ?1 AND ${active} AND q.cycle_eligible = 1 AND q.quote = ?2
      AND (i.outcome IS NULL OR i.outcome ->> '$.observedAt' < ?4)`)
    .bind(id,serialized,quote.periodEnd,quote.observedAt).first<{generation:number;forecast:string}>();
  if (!match) return false;
  const score = scoreNeonComputeCycleForecast(JSON.parse(match.forecast) as NeonCycleProjection,quote);
  if (!score) return false;
  const result = await db.prepare(`UPDATE neon_organization_compute_cycle_issues AS issue SET outcome = ?7
    WHERE issue.connection_id = ?1 AND issue.generation = ?5 AND issue.period_end = ?3 AND issue.forecast = ?6
      AND (issue.outcome IS NULL OR issue.outcome ->> '$.observedAt' < ?4)
      AND EXISTS (SELECT 1 FROM connections c ${quoteJoin}
        WHERE c.id = ?1 AND c.generation = ?5 AND ${active} AND q.cycle_eligible = 1 AND q.quote = ?2)`)
    .bind(id,serialized,quote.periodEnd,quote.observedAt,match.generation,match.forecast,JSON.stringify(score)).run();
  return result.meta.changes === 1;
}
