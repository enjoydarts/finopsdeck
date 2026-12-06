import { moonshotDailyCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { evidenceWindowCurrencies, type DailyCostEvidenceReport, type DailyCostReading } from './daily-cost-evidence.ts';
import { moonshotEmptyDailyBillVersion, uncontradictedMoonshotBill, verifiedMoonshotBill } from './moonshot-bill-coverage.ts';

const reportLimit = 512;
const connectionLimit = 32;

interface Receipt {
  connections:number; active:number; id:string|null; label:string|null; total:number;
  payer:string|null; currency:string|null; amount:string|null; date:string|null;
  sourceRecordKey:string; chargeStart:string; chargeEnd:string; observedAt:string;
  currentPayer?:string|null; currentCurrency?:string|null;
  walletPayer?:string|null; walletCurrency?:string|null; walletObserved?:string|null;
}

interface CandidateEvidence {
  receiptState:'comparable'|'withdrawn'|'conflicting'|'missing';
  observedAt:string|null;
}

export async function loadMoonshotCostEvidence(db:D1Database,options:{
  start:string; end:string; observedThrough:string; exclude?:{start:string;end:string}; currentStart?:string; connectionId?:string; candidateDate?:string; forecastIdentity?:boolean;
}):Promise<DailyCostEvidenceReport & {candidate?:CandidateEvidence;billingAccountKey?:string|null}> {
  const {start,end,observedThrough,exclude,connectionId,candidateDate} = options;
  // Seek each requested Shanghai date range separately. Bound the input before
  // validating receipts or probing other credentials for a contrary revision.
  const {results} = await db.prepare(`WITH accounts AS MATERIALIZED (
      SELECT id,label FROM connections WHERE provider_id='moonshot' ${connectionId===undefined?'':'AND id=?6'} LIMIT ${connectionLimit+1}
    ), inventory AS (
      SELECT count(*) AS connections FROM accounts
    ), windows(start,end) AS (VALUES (?1,min(?2,?3)),(max(?1,?4),?2)),
    inputs AS MATERIALIZED (
      SELECT m.rowid AS receipt FROM inventory CROSS JOIN accounts a CROSS JOIN windows w
      CROSS JOIN cost_records m INDEXED BY moonshot_bill_observation
      WHERE inventory.connections<=${connectionLimit} AND m.connection_id=a.id AND m.metric_id='${moonshotDailyCharge}'
        AND m.mapping_version IN ('moonshot/1','${moonshotEmptyDailyBillVersion}')
        AND m.reported_date>=w.start AND m.reported_date<w.end AND m.observed_at<=?5
      LIMIT ${reportLimit+1}
    ), stats AS (SELECT count(*) AS total FROM inputs), receipts AS (
      SELECT m.connection_id AS connectionId,m.billing_account_key AS payer,m.billing_currency AS currency,m.reported_date AS date,
        m.source_record_key AS sourceRecordKey,m.charge_period_start AS chargeStart,
        m.charge_period_end AS chargeEnd,m.observed_at AS observedAt,
        m.reported_cost AS amount,
        CASE WHEN m.reported_cost IS NOT NULL THEN ${uncontradictedMoonshotBill('m','?5',true)} END AS active
      FROM stats CROSS JOIN inputs i CROSS JOIN cost_records m ON m.rowid=i.receipt
      WHERE stats.total<=${reportLimit} AND ${verifiedMoonshotBill('m')}
    )
    SELECT inventory.connections,a.id,a.label,stats.total,r.*
      ${options.forecastIdentity ? ',w.billing_account_key AS walletPayer,w.currency AS walletCurrency,w.observed_at AS walletObserved,p.billing_account_key AS currentPayer,p.currency AS currentCurrency' : ''}
    FROM inventory CROSS JOIN stats
      LEFT JOIN accounts a ON inventory.connections<=${connectionLimit} LEFT JOIN receipts r ON r.connectionId=a.id
      ${options.forecastIdentity ? `LEFT JOIN moonshot_forecast_payers p ON p.connection_id=a.id AND p.observed_at<=?5
        LEFT JOIN moonshot_wallet_receipts w ON w.connection_id=a.id AND w.observed_at<=?5 AND p.connection_id IS NULL` : ''}
    ORDER BY a.id,r.date`).bind(start,end,exclude?.start ?? end,exclude?.end ?? end,observedThrough,
      ...(connectionId===undefined?[]:[connectionId])).all<Receipt>();

  const {connections,total} = results[0]!;
  const empty = (state:'no_connection'|'ambiguous_scope'|'too_many',connection:DailyCostEvidenceReport['connection']=null):DailyCostEvidenceReport =>
    ({state,connection,rows:[],currencies:[]});
  if (!connections) return empty('no_connection');
  const single = connections===1 ? {id:results[0]!.id!,label:results[0]!.label!} : null;
  if (connections>connectionLimit || total>reportLimit) return empty('too_many',single);

  // An authenticated inference key alone cannot establish an organization bill.
  // An empty or contradicted organization receipt still identifies its own connection.
  const bills = results.filter(row=>row.date!==null);
  const evidenced = new Set(bills.map(row=>row.id));
  if (evidenced.size>1) return empty('ambiguous_scope');
  const connection = single ?? (bills[0] && {id:bills[0].id!,label:bills[0].label!});
  if (!connection) return empty('no_connection');
  const currencies = new Set<string>();
  const payers = new Set<string>();
  const rows:DailyCostReading[] = [];
  for (const {payer,currency,date,amount,sourceRecordKey,chargeStart,chargeEnd,observedAt,active} of bills) {
    currencies.add(currency!);
    payers.add(payer!);
    if (currencies.size>1 || payers.size>1) return empty('ambiguous_scope',connection);
    if (active && amount!==null) rows.push({date:date!,amount,currency:currency!,sourceRecordKey,chargeStart,chargeEnd,observedAt,projects:[]});
  }
  // On a payer switch a successful organization wallet may precede the first bill
  // for the new payer. Pause/resume rotates the collection lease generation while
  // preserving the connection's evidence, including a wallet that vetoes old bills.
  const wallet=bills[0];
  const walletConflict=wallet?.walletObserved && (wallet.walletPayer!==wallet.payer || wallet.walletCurrency!==wallet.currency) &&
    bills.every(bill=>bill.observedAt<=wallet.walletObserved!);
  const current=options.forecastIdentity ? results.find(row=>row.id===connection.id) : undefined;
  const payerConflict=current?.currentPayer && wallet &&
    (current.currentPayer!==wallet.payer || current.currentCurrency!==wallet.currency);
  const billingAccountKey=payerConflict || walletConflict ? null : current?.currentPayer ?? wallet?.payer ?? undefined;
  const report = {state:'ready' as const,connection,rows,currencies:[...currencies],
    ...evidenceWindowCurrencies(options.currentStart,bills),
    ...(options.forecastIdentity ? {billingAccountKey} : {})};
  if (candidateDate === undefined) return report;
  const bill = bills.find(row=>row.date===candidateDate);
  const receiptState = !bill ? 'missing' : bill.amount === null ? 'withdrawn' : bill.active ? 'comparable' : 'conflicting';
  return {...report,candidate:{receiptState,observedAt:bill?.observedAt ?? null}};
}
