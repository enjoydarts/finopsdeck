import { pacificDay, previousPacificDay, utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import { forecastRatio } from '../../../../../packages/pricing/src/decimal.ts';
import { addDecimal, forecastCost, subtractDecimal, type ForecastInput, type Money } from '../../../../../packages/pricing/src/index.ts';
import type { DailyCostReading } from './daily-cost-evidence.ts';
import type { Projection, ReportedForecastCoverage } from './forecasts.ts';
import { withScopedUsageBreakdown, type ScopedUsageProjection } from './scoped-usage-projection.ts';
import { vercelBilledMetric, vercelChargeDocs } from './vercel-billing-coverage.ts';
import { loadVercelCostEvidence } from './vercel-cost-evidence.ts';

interface VercelForecastPeriod {
  timeZone:'America/Los_Angeles';
  periodStart:string;
  periodEnd:string;
}

export interface VercelMonthEndBacktest {
  reportingPeriod:VercelForecastPeriod;
  forecastDate:string;
  issuedAt:string;
  remainingDays:7;
  forecast:Money;
  actual:Money;
  absoluteError:Money;
}

export interface VercelForecastCoverage extends ReportedForecastCoverage {
  reportingPeriod:VercelForecastPeriod;
  missingDates:string[];
  adjustmentDates:string[];
  lastMonthBacktest:VercelMonthEndBacktest|null;
}

interface ForecastSample {
  date:string;
  periodStart:string;
  billingAccountKey:string;
  capturedAt:string;
  observedDays:number;
  dailyAmount:string;
  monthEndAmount:string;
}

const dayMs = 86_400_000;
const monthEndHorizon = 7;
// A month of 128-character charges can produce 130 whole digits. The longest
// fractional input has 126 places, and dividing by up to 30 days can add four.
const maxSampleAmountLength = 130 + 1 + 130;
const dateBefore = (date:string,days:number) => new Date(Date.parse(date) - days*dayMs).toISOString().slice(0,10);
const distanceInDays = (start:string,end:string) => (Date.parse(end) - Date.parse(start))/dayMs;
const usd = (amount:string):Money => ({amount,currency:'USD'});

function reportingMonth(date:string):VercelForecastPeriod {
  const {periodStart,periodEnd} = utcCalendarMonth(date);
  return {timeZone:'America/Los_Angeles',periodStart:periodStart.slice(0,10),periodEnd:periodEnd.slice(0,10)};
}

function absoluteDifference(actual:string,predicted:string) {
  const difference = subtractDecimal(actual,predicted);
  return difference.startsWith('-') ? difference.slice(1) : difference;
}

function validSample(sample:ForecastSample) {
  const validAmount = (amount:string) => amount.length <= maxSampleAmountLength && /^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(amount);
  const {periodStart,periodEnd} = pacificDay(sample.date);
  const captured = Date.parse(sample.capturedAt);
  return Number.isFinite(captured) && new Date(captured).toISOString() === sample.capturedAt &&
    sample.capturedAt >= periodStart && sample.capturedAt < periodEnd &&
    sample.observedDays >= 3 && sample.observedDays === distanceInDays(sample.periodStart,sample.date) &&
    /^[a-f0-9]{64}$/.test(sample.billingAccountKey) && validAmount(sample.dailyAmount) && validAmount(sample.monthEndAmount);
}

async function loadForecastSamples(db:D1Database,connectionId:string,asOf:string,start:string,today:string,
  previousStart:string,monthEndForecastDate:string) {
  const columns = `forecast_date AS date,period_start AS periodStart,billing_account_key AS billingAccountKey,
    captured_at AS capturedAt,observed_days AS observedDays,daily_amount AS dailyAmount,month_end_amount AS monthEndAmount`;
  const {results} = await db.prepare(`SELECT ${columns} FROM vercel_forecast_samples
    WHERE connection_id=?1 AND forecast_date=?2 AND period_start=?3 AND model_version=1 AND captured_at<=?4
    UNION ALL
    SELECT ${columns} FROM vercel_forecast_samples
    WHERE connection_id=?1 AND forecast_date>=?5 AND forecast_date<?6 AND period_start=?5
      AND model_version=1 AND captured_at<=?4 AND forecast_date=date(forecast_date,'+0 days')`)
    .bind(connectionId,monthEndForecastDate,previousStart,asOf,start,today).all<ForecastSample>();
  return results.filter(validSample);
}

function scoreDailyForecasts(readings:Map<string,DailyCostReading>, samples:ForecastSample[], billingAccountKey?:string) {
  let scoredDays = 0;
  let totalError = '0';
  for (const sample of samples) {
    const actual = readings.get(sample.date);
    if (!actual || sample.billingAccountKey !== billingAccountKey) continue;
    totalError = addDecimal(totalError,absoluteDifference(actual.amount,sample.dailyAmount));
    scoredDays++;
  }
  return scoredDays ? {scoredDays,meanAbsoluteError:usd(forecastRatio(totalError,1,scoredDays))} : null;
}

async function scoreLastMonth(db:D1Database,connectionId:string,asOf:string,period:VercelForecastPeriod,
  sample:ForecastSample):Promise<VercelMonthEndBacktest|null> {
  const {periodStart:start,periodEnd:end} = period;
  const evidence = await loadVercelCostEvidence(db,{start,end},asOf,connectionId);
  if (evidence.state !== 'ready' || evidence.billingAccountKey !== sample.billingAccountKey ||
      evidence.rows.length !== distanceInDays(start,end)) return null;
  const actual = evidence.rows.reduce((total,row)=>addDecimal(total,row.amount),'0');
  return {reportingPeriod:period,forecastDate:sample.date,issuedAt:sample.capturedAt,remainingDays:monthEndHorizon,
    forecast:usd(sample.monthEndAmount),actual:usd(actual),absoluteError:usd(absoluteDifference(actual,sample.monthEndAmount))};
}

async function readVercelCostForecast(db:D1Database,now:Date,connectionId?:string|null,verifyCurrentTeamPayer = false):
  Promise<{coverage:VercelForecastCoverage;rows:Projection[];days?:ForecastInput['days']}> {
  const asOf = now.toISOString();
  // Pacific midnight falls on the same UTC date as the local date it starts.
  const today = previousPacificDay(asOf).periodEnd.slice(0,10);
  const reportingPeriod = reportingMonth(today);
  const {periodStart,periodEnd} = reportingPeriod;
  const coverage:VercelForecastCoverage = {state:'no_connection',connection:null,expectedThrough:null,
    unavailableCurrencies:[],missingDates:[],adjustmentDates:[],reportingPeriod,lastMonthBacktest:null};
  if (connectionId === null) return {coverage,rows:[]};

  const evidence = await loadVercelCostEvidence(db,{start:periodStart,end:today},asOf,connectionId,{verifyCurrentTeamPayer})
    .catch(()=>{
      console.warn('Vercel month-end forecast evidence unavailable');
      return null;
    });
  if (!evidence) return {coverage:{...coverage,state:'unavailable'},rows:[]};
  coverage.connection = evidence.connection;
  coverage.expectedThrough = evidence.connection && today > periodStart ? today : null;
  if (evidence.state !== 'ready') return {coverage:{...coverage,state:evidence.state},rows:[]};
  if (evidence.teamBilledByOrganization) return {coverage:{...coverage,state:'unavailable',unavailableCurrencies:['USD']},rows:[]};

  const previous = reportingMonth(dateBefore(periodStart,1));
  const monthEndForecastDate = dateBefore(previous.periodEnd,monthEndHorizon);
  const forecasts = await loadForecastSamples(db,evidence.connection.id,asOf,periodStart,today,previous.periodStart,monthEndForecastDate)
    .catch(()=>{
      console.warn('Vercel saved forecast samples unavailable');
      return [];
    });
  const monthEndForecast = forecasts.find(sample=>sample.date===monthEndForecastDate);
  // A known new payer cannot inherit the old payer's diagnostic. On the first day,
  // the complete previous window can still independently establish the payer.
  if (monthEndForecast && (!evidence.billingAccountKey || evidence.billingAccountKey===monthEndForecast.billingAccountKey)) {
    coverage.lastMonthBacktest = await scoreLastMonth(db,evidence.connection.id,asOf,previous,monthEndForecast)
      .catch(()=>{
        console.warn('Vercel month-end backtest evidence unavailable');
        return null;
      });
  }
  if (coverage.expectedThrough === null) return {coverage:{...coverage,state:'waiting_for_period'},rows:[]};

  const samples = new Map(evidence.rows.map(row=>[row.date,row]));
  const currency = 'USD';
  const days = [];
  let lastObservedAt = '';
  let observedThrough = '';
  // Iterate civil date labels. The evidence reader checks each pair of actual Pacific midnights.
  for (let time=Date.parse(periodStart);time<Date.parse(today);time+=dayMs) {
    const date = new Date(time).toISOString().slice(0,10);
    const sample = samples.get(date);
    if (!sample) {
      coverage.missingDates.push(date);
      continue;
    }
    if (sample.amount.startsWith('-')) coverage.adjustmentDates.push(date);
    days.push({date,variable:{amount:sample.amount,currency}});
    if (sample.observedAt > lastObservedAt) lastObservedAt = sample.observedAt;
    observedThrough = sample.chargeEnd.slice(0,10);
  }
  if (!days.length) return {coverage:{...coverage,state:'unavailable',unavailableCurrencies:[currency]},rows:[]};
  const model = coverage.adjustmentDates.length
    ? {quality:'unavailable' as const,reason:'adjustments_present' as const,observedDays:days.length,
      forecast:null,scenarioRange:null}
    : forecastCost({periodStart,periodEnd,observedThrough:today,days,fixed:{amount:'0',currency}});
  const backtest = scoreDailyForecasts(samples,forecasts,evidence.billingAccountKey);
  const row:Projection = {...model,backtest,connectionId:evidence.connection.id,connectionLabel:evidence.connection.label,
    providerId:'vercel',metricId:vercelBilledMetric,sourceRef:vercelChargeDocs,currency,coverage:'account',
    resourceId:'account',method:'pacific_daily_billed_cost_run_rate',reportingPeriod,observedThrough,lastObservedAt};
  return {coverage:{...coverage,state:'ready'},rows:[row],days};
}

export async function loadVercelCostForecast(db:D1Database,now:Date,connectionId?:string|null):
  Promise<{coverage:VercelForecastCoverage;rows:Projection[]}> {
  const {coverage,rows} = await readVercelCostForecast(db,now,connectionId);
  return {coverage,rows};
}

export async function loadScopedVercelCostForecast(db:D1Database,now:Date,connectionId:string):
  Promise<{coverage:VercelForecastCoverage;rows:ScopedUsageProjection[];reportingPeriod:VercelForecastPeriod}> {
  const {coverage,rows,days} = await readVercelCostForecast(db,now,connectionId,true);
  const modelObservedThrough = coverage.expectedThrough;
  const scopedRows = days && modelObservedThrough
    ? rows.map(row=>withScopedUsageBreakdown(row,modelObservedThrough,days.map(day=>day.variable))) : [];
  return {coverage,reportingPeriod:coverage.reportingPeriod,rows:scopedRows};
}
