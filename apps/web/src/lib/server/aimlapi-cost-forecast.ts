import { utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import { forecastCost } from '../../../../../packages/pricing/src/index.ts';
import { aimlapiWalletCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { aimlapiWalletBalanceSource, aimlapiWalletDebitSource, aimlapiWalletMetric, aimlapiWalletTransactionsSourceRef } from './aimlapi-wallet-receipts.ts';
import { calculateForecastAmounts, forecastCheckpointDays, scoreForecastDays, scoreForecastMonth, shiftForecastDate, storedAmount,
  type ForecastSample, type MonthEndForecastBacktest } from './forecast-sample-model.ts';
import type { Projection, ReportedForecastCoverage } from './forecasts.ts';

export interface AimlapiForecastCoverage extends ReportedForecastCoverage {
  missingDates:string[];
  lastMonthBacktests?:MonthEndForecastBacktest<'UTC'>[];
}

type EvidenceRow={
  accounts:number; id:string|null; label:string|null; generation:number|null; payer:string|null;
  date:string|null; amount:string|null; observedAt:string|null; walletObservedAt:string|null; debitAt:string|null;
  candidateUnverified?:number; minimumAbsoluteIncrease?:string|null; minimumRelativeIncreaseBps?:number|null;
};
type Sample=ForecastSample<'aimlapi'>;
const currency='USD';
const isoFormat="'%Y-%m-%dT%H:%M:%fZ'";
const canonicalInstant=(value:string)=>typeof value==='string' && value.length===24 && Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value;
const nonnegative=(value:unknown):value is string=>typeof value==='string' && !value.startsWith('-') && storedAmount(value);

export function aimlapiSourceAvailable(id:string) {
  return `(SELECT count(*)=1 AND min(value->>'$.status')='available' AND count(value->>'$.error')=0
    FROM json_each(CASE WHEN json_valid(c.collection_sources) THEN c.collection_sources ELSE '[]' END)
    WHERE type='object' AND value->>'$.id'='${id}')`;
}

export function aimlapiChargeLedger(alias:'m'|'peer',payer='w.payer',date='d.date',end='d.chargeEnd') {
  const a=alias;
  return `(${a}.metric_id='${aimlapiWalletCharge}' AND ${a}.scope='account' AND ${a}.grain='daily' AND ${a}.resource_id IS NULL)
    AND (${a}.source_type='provider_api' AND ${a}.mapping_version='aimlapi/2' AND ${a}.source_ref='${aimlapiWalletTransactionsSourceRef}'
      AND ${a}.billing_currency='USD' AND ${a}.completeness='complete')
    AND (${a}.source_record_key=json_array('${aimlapiWalletCharge}',${payer},${date})
      AND ${a}.charge_period_start=${date}||'T00:00:00.000Z' AND ${a}.charge_period_end=${end})
    AND (${a}.source_revision IS NULL AND ${a}.focus_input_version IS NULL AND ${a}.billing_period_start IS NULL AND ${a}.billing_period_end IS NULL)
    AND (${a}.billed_cost IS NULL AND ${a}.effective_cost IS NULL AND ${a}.list_cost IS NULL AND ${a}.contracted_cost IS NULL
      AND ${a}.estimated_cost IS NULL AND ${a}.manual_cost IS NULL)
    AND (typeof(${a}.reported_cost)='text' AND length(CAST(${a}.reported_cost AS BLOB)) BETWEEN 1 AND 228
      AND ${a}.observed_at>=${end} AND ${a}.observed_at=strftime(${isoFormat},${a}.observed_at,'+0 days'))`;
}

export const aimlapiWalletMetricMatch=`b.connection_id=c.id AND b.metric_id='${aimlapiWalletMetric}' AND b.resource_id='account' AND b.currency='USD'
        AND b.observed_at=r.observed_at AND b.source='api' AND b.quality='actual' AND b.completeness='complete' AND b.coverage='account'
        AND b.kind='balance' AND b.unit='money' AND b.reported_date IS NULL AND b.period_start IS NULL AND b.period_end IS NULL`;

// ?4 is the latest permissible positive source receipt. A correction may veto the
// training data through the write itself, even if it arrived after the snapshot.
export function aimlapiEvidenceCtes(selected:boolean,capture:boolean,conflictsThrough:string,
  {connection='?1',start='?2',end='?3',asOf='?4',positiveThrough=asOf,dateList,modelCharges}:
    {connection?:string;start?:string;end?:string;asOf?:string;positiveThrough?:string;dateList?:string;modelCharges?:string}={}) {
  const completed=`c.status IN ('connected','partial') AND c.last_collected_at>=r.collected_at AND c.last_collected_at<=${asOf}
    AND (c.status='connected' OR c.last_attempt_at<=round(unixepoch(c.last_collected_at,'subsec')*1000))`;
  const committedPage=`r.collected_at=${asOf} AND c.lease_token IS NULL AND ${aimlapiSourceAvailable(aimlapiWalletDebitSource)}
    AND (c.last_attempt_at IS NULL OR c.last_attempt_at<=round(unixepoch(r.collected_at,'subsec')*1000))
    AND r.posting_date=date(${end},'-1 day') AND substr(r.observed_at,1,10)=${end} AND substr(r.debit_observed_at,1,10)=${end}
    AND ((${completed}) OR (c.status='pending' AND c.collection_started_at<=r.observed_at
      AND c.collection_cursor GLOB 'aiml:'||r.posting_date||':*:0:s'
      AND c.last_attempt_at<=round(unixepoch(r.collected_at,'subsec')*1000)))`;
  const dates=dateList ? `SELECT value FROM json_each(${dateList}) LIMIT 62`
    : `SELECT ${start} WHERE ${start}<${end} UNION ALL SELECT date(date,'+1 day') FROM dates WHERE date(date,'+1 day')<${end} LIMIT 31`;
  return `accounts AS MATERIALIZED (
      SELECT id,label,generation,status,collection_sources,collection_cursor,collection_started_at,lease_token,last_attempt_at,last_collected_at
      FROM connections WHERE provider_id='aimlapi' AND status<>'paused' AND ${selected ? `id=${connection}` : `${connection} IS NULL`} LIMIT 2
    ), scope AS (SELECT count(*) AS n FROM accounts), wallet AS MATERIALIZED (
      SELECT c.id,c.generation,r.billing_account_key AS payer,r.observed_at AS walletObservedAt,r.debit_observed_at AS debitAt,r.collected_at AS collectedAt
      FROM scope CROSS JOIN accounts c CROSS JOIN aimlapi_wallet_forecast_receipts r ON r.connection_id=c.id AND r.generation=c.generation
      CROSS JOIN metric_current b ON ${aimlapiWalletMetricMatch}
      WHERE scope.n=1 AND r.observed_at<=r.collected_at AND r.collected_at<=${asOf}
        AND r.observed_at=strftime(${isoFormat},r.observed_at,'+0 days') AND r.collected_at=strftime(${isoFormat},r.collected_at,'+0 days')
        AND ${aimlapiSourceAvailable(aimlapiWalletBalanceSource)} AND (${capture ? committedPage : completed})
    ), dates(date) AS (${dates}),
    days AS (SELECT date,date(date,'+1 day')||'T00:00:00.000Z' AS chargeEnd FROM dates),
    evidence AS MATERIALIZED (
      SELECT d.date,p.observed_at AS observedAt,p.amount${modelCharges ? ', ' + modelCharges + ' AS charges' : ''}
      FROM wallet w CROSS JOIN days d CROSS JOIN aimlapi_model_cost_days p
        ON p.connection_id=w.id AND p.billing_account_key=w.payer AND p.posting_date=d.date AND p.generation=w.generation
      CROSS JOIN cost_records m ON m.connection_id=w.id AND m.source_record_key=json_array('${aimlapiWalletCharge}',w.payer,d.date)
        AND m.billing_account_key=w.payer AND m.reported_date=d.date AND m.observed_at=p.observed_at AND m.reported_cost=p.amount
      WHERE (p.amount NOT GLOB '*[^0-9.]*' AND p.amount NOT GLOB '*.*.*' AND p.amount NOT GLOB '*.'
        AND p.amount NOT GLOB '*.*0' AND (p.amount='0' OR p.amount GLOB '[1-9]*' OR p.amount GLOB '0.*')
        AND length(p.amount)=length(CAST(p.amount AS BLOB))) AND p.observed_at<=${positiveThrough} AND ${aimlapiChargeLedger('m')}
        AND NOT EXISTS (SELECT 1 FROM aimlapi_model_cost_days q JOIN connections owner ON owner.id=q.connection_id
            AND owner.provider_id='aimlapi' AND owner.generation=q.generation
          WHERE q.billing_account_key=w.payer AND q.posting_date=d.date AND q.observed_at>=p.observed_at AND q.observed_at<=${conflictsThrough}
            AND q.connection_id<>w.id AND q.amount IS NOT p.amount)
        AND NOT EXISTS (SELECT 1 FROM cost_records peer JOIN connections owner ON owner.id=peer.connection_id AND owner.provider_id='aimlapi'
          LEFT JOIN aimlapi_model_cost_days identity ON identity.connection_id=owner.id AND identity.billing_account_key=w.payer AND identity.posting_date=d.date
          WHERE peer.billing_account_key=w.payer AND peer.reported_date=d.date AND peer.observed_at>=p.observed_at
            AND peer.observed_at<=${conflictsThrough} AND peer.connection_id<>w.id AND peer.reported_cost<>p.amount
            AND ${aimlapiChargeLedger('peer')}
            AND ((identity.generation=owner.generation AND identity.observed_at<=${conflictsThrough})
              OR (identity.connection_id IS NULL AND EXISTS (SELECT 1 FROM aimlapi_wallet_forecast_receipts ownerWallet
                WHERE ownerWallet.connection_id=owner.id AND ownerWallet.billing_account_key=w.payer
                  AND ownerWallet.generation=owner.generation AND ownerWallet.collected_at<=${conflictsThrough}))))
    )`;
}

async function readEvidence(db:D1Database,id:string|undefined,start:string,end:string,cutoff:string,asOf:string,
  purpose:'forecast'|'capture'|'anomaly'='forecast') {
  const anomaly=purpose==='anomaly';
  // Only the anomaly candidate needs its missing/unverified distinction. A receipt and
  // a ledger row are independent witnesses even when their amount or timestamp differs.
  const candidateFields=anomaly ? `,t.minimum_absolute_increase AS minimumAbsoluteIncrease,
    t.minimum_relative_increase_bps AS minimumRelativeIncreaseBps,
    CASE WHEN d.date=date(?3,'-1 day') THEN (w.payer IS NULL
      OR EXISTS (SELECT 1 FROM aimlapi_model_cost_days own WHERE own.connection_id=c.id AND own.billing_account_key=w.payer
        AND own.posting_date=d.date AND own.observed_at<=?4)
      OR EXISTS (SELECT 1 FROM cost_records own WHERE own.connection_id=c.id AND own.source_record_key=json_array('${aimlapiWalletCharge}',w.payer,d.date)
        AND own.observed_at<=?4))
    END AS candidateUnverified` : '';
  const {results}=await db.prepare(`WITH RECURSIVE ${aimlapiEvidenceCtes(id!==undefined,purpose==='capture','?5')}
    SELECT scope.n AS accounts,c.id,c.label,c.generation,w.payer,w.walletObservedAt,w.debitAt,d.date,e.amount,e.observedAt${candidateFields}
    FROM scope LEFT JOIN accounts c ON scope.n=1 LEFT JOIN wallet w ON w.id=c.id
      LEFT JOIN days d ON c.id IS NOT NULL LEFT JOIN evidence e ON e.date=d.date
      ${anomaly ? "LEFT JOIN cost_anomaly_thresholds t ON t.currency='USD' AND c.id IS NOT NULL" : ''} ORDER BY d.date`)
    .bind(id??null,start,end,cutoff,asOf).all<EvidenceRow>();
  const days=results.flatMap(r=>r.date!==null && r.observedAt!==null && nonnegative(r.amount)
    ? [{date:r.date,observedAt:r.observedAt,amount:r.amount,currency}] : []);
  return {scope:results[0]!,days,candidateUnverified:results.at(-1)?.candidateUnverified===1,missingDates:results.flatMap(r=>r.date!==null && !nonnegative(r.amount) ? [r.date] : [])};
}

export function loadAimlapiAnomalyEvidence(db:D1Database,id:string|undefined,start:string,end:string,asOf:string) {
  return readEvidence(db,id,start,end,asOf,asOf,'anomaly');
}

async function savedSamples(db:D1Database,id:string,generation:number,payer:string,start:string,end:string,asOf:string) {
  const checkpoint=shiftForecastDate(start,-forecastCheckpointDays);
  const {results}=await db.prepare(`SELECT forecast_date AS date,captured_at AS capturedAt,observed_days AS observedDays,
      daily_amount AS dailyAmount,month_end_amount AS monthEndAmount,billing_account_key AS billingAccountKey,'USD' AS currency,'aimlapi' AS source
    FROM aimlapi_month_end_forecasts WHERE connection_id=?1 AND generation=?2 AND billing_account_key=?3 AND captured_at<=?4
      AND forecast_date>=?5 AND forecast_date<?7 AND (forecast_date=?5 OR forecast_date>=?6) LIMIT 32`)
    .bind(id,generation,payer,asOf,checkpoint,start,end).all<Sample>();
  const valid=results.filter(s=>canonicalInstant(s.capturedAt) && s.date===s.capturedAt.slice(0,10) &&
    s.observedDays===Number(s.date.slice(-2))-1 && s.observedDays>=3 && nonnegative(s.dailyAmount) && nonnegative(s.monthEndAmount));
  return {daily:valid.filter(s=>s.date>=start),previous:valid.find(s=>s.date===checkpoint)};
}

export async function loadAimlapiCostForecast(db:D1Database,now:Date,periodStart:string,periodEnd:string,selectedConnectionId?:string|null):
  Promise<{coverage:AimlapiForecastCoverage;rows:Projection[]}> {
  const coverage:AimlapiForecastCoverage={state:'no_connection',connection:null,expectedThrough:null,unavailableCurrencies:[],missingDates:[]};
  if (selectedConnectionId===null) return {coverage,rows:[]};
  const asOf=now.toISOString(),end=asOf.slice(0,10);
  const {scope,days,missingDates}=await readEvidence(db,selectedConnectionId,periodStart,end,asOf,asOf);
  if (scope.accounts!==1) {
    if (scope.accounts>1) coverage.state='ambiguous_scope';
    return {coverage,rows:[]};
  }
  const {id,label,generation,payer}=scope;
  if (id===null || label===null || generation===null) return {coverage,rows:[]};
  coverage.connection={id,label};
  coverage.expectedThrough=end>periodStart ? end : null;
  coverage.missingDates=missingDates;
  const samples=payer ? await savedSamples(db,id,generation,payer,periodStart,end,asOf)
    .catch(()=>{console.warn('aimlapi_forecast_samples_unavailable');return null;}) : null;
  if (samples?.previous) {
    const start=samples.previous.date.slice(0,7)+'-01';
    const prior=await readEvidence(db,id,start,periodStart,asOf,asOf)
      .catch(()=>{console.warn('aimlapi_forecast_prior_evidence_unavailable');return null;});
    if (prior && prior.scope.payer===payer && prior.scope.generation===generation) {
      const score=scoreForecastMonth(samples.previous,'aimlapi',payer,'UTC',prior.days);
      if (score) coverage.lastMonthBacktests=[score];
    }
  }
  if (end===periodStart) return {coverage:{...coverage,state:'waiting_for_period'},rows:[]};
  const last=days.at(-1);
  if (!last) return {coverage:{...coverage,state:'unavailable',unavailableCurrencies:[currency]},rows:[]};
  const model=forecastCost({periodStart,periodEnd,observedThrough:end,days:days.map(({date,amount})=>({date,variable:{amount,currency}})),fixed:{amount:'0',currency}});
  const row:Projection={...model,connectionId:id,connectionLabel:label,providerId:'aimlapi',resourceId:'account',coverage:'account',currency,
    metricId:aimlapiWalletCharge,sourceRef:aimlapiWalletTransactionsSourceRef,method:'utc_daily_reported_cost_run_rate',
    lastObservedAt:days.reduce((max,d)=>d.observedAt>max?d.observedAt:max,''),observedThrough:shiftForecastDate(last.date,1),
    backtest:scoreForecastDays(samples?.daily??[],'aimlapi',payer,currency,days)};
  return {coverage:{...coverage,state:'ready'},rows:[row]};
}

export async function captureAimlapiForecast(db:D1Database,job:{connectionId:string;generation:number;observedAt:string;historyDate?:string},clock?:()=>string) {
  const at=job.observedAt,asOf=clock?.()??new Date().toISOString(),date=at.slice(0,10);
  if (job.historyDate!==undefined || !canonicalInstant(at) || !canonicalInstant(asOf) || at>asOf || asOf.slice(0,10)!==date || Number(date.slice(-2))<=3) return;
  if (await db.prepare('SELECT 1 FROM aimlapi_month_end_forecasts WHERE connection_id=? AND forecast_date=?').bind(job.connectionId,date).first()) return;
  const month=utcCalendarMonth(date),start=month.periodStart.slice(0,10),end=month.periodEnd.slice(0,10);
  const {scope,days,missingDates}=await readEvidence(db,job.connectionId,start,date,at,asOf,'capture');
  if (scope.generation!==job.generation || !scope.payer || missingDates.length || days.at(-1)?.observedAt!==scope.debitAt) return;
  const amounts=calculateForecastAmounts(start,end,date,currency,days);
  if (!amounts) return;
  const proof=JSON.stringify(days.map(d=>[d.date,d.observedAt,d.amount]));
  const writeTime=`COALESCE(?6,strftime(${isoFormat},'now'))`;
  const override=clock?.()??null;
  if (override!==null && !canonicalInstant(override)) return;
  // The write reads the training window again. A replacement, tombstone, credential
  // change or day rollover between calculation and insert invalidates the draft.
  await db.batch([db.prepare(`WITH RECURSIVE ${aimlapiEvidenceCtes(true,true,writeTime)}
    INSERT INTO aimlapi_month_end_forecasts(connection_id,generation,billing_account_key,forecast_date,captured_at,observed_days,daily_amount,month_end_amount)
    SELECT w.id,w.generation,w.payer,?3,${writeTime},?10,?11,?12 FROM wallet w
    WHERE w.generation=?7 AND w.payer=?8 AND w.walletObservedAt=?13 AND w.debitAt=?14 AND ${writeTime}>=?5 AND substr(${writeTime},1,10)=?3
      AND (SELECT json_group_array(json_array(date,observedAt,amount) ORDER BY date) FROM evidence)=?9
    ON CONFLICT(connection_id,forecast_date) DO NOTHING`).bind(job.connectionId,start,date,at,asOf,override,job.generation,scope.payer,
      proof,amounts.observedDays,amounts.dailyAmount,amounts.monthEndAmount,scope.walletObservedAt,scope.debitAt)]);
}
