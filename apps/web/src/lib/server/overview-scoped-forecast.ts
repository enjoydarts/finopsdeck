import { utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import type { DashboardFilterState } from '../dashboard-filters.ts';
import { cloudflareDailyBillingDate } from './cloudflare-daily-billing.ts';
import { loadScopedForecastFixedCosts, type CombinedFixedCosts } from './fixed-cost-forecast.ts';
import { shiftForecastDate, type MonthEndForecastBacktest } from './forecast-sample-model.ts';
import { loadScopedUsageForecast, scopedUsageForecastProviders, type ScopedForecastTimeZone, type ScopedUsageProjection } from './forecasts.ts';
import { overviewSpendSource } from './overview-spend-sources.ts';

type ForecastState = 'ready' | 'choose_connection' | 'no_connection' | 'unsupported_source' | 'unsupported_scope' |
  'unsupported_period' | 'missing_currency' | 'waiting_for_period' | 'ambiguous_scope' | 'too_many' | 'unavailable';
type ReportingPeriod = {timeZone:ScopedForecastTimeZone;periodStart:string;periodEnd:string};
type ForecastRow = ScopedUsageProjection & {fixedCosts:CombinedFixedCosts|null;fixedCostsUnavailable?:true};

interface OverviewScopedForecast {
  state:ForecastState;
  providerId:string|null;
  connection:{id:string;label:string}|null;
  reportingPeriod:ReportingPeriod|null;
  coverage?:{expectedThrough:string|null;lastMonthBacktests?:MonthEndForecastBacktest<ScopedForecastTimeZone>[]};
  rows:ForecastRow[];
}

const nativeCurrencies = new Set(Intl.supportedValuesOf('currency'));
const maxCurrencies = 8;

export async function loadOverviewScopedForecast(db:D1Database,filterState:DashboardFilterState,now:Date):
Promise<OverviewScopedForecast|null> {
  if (!filterState.active || filterState.invalid) return null;
  const {filters,accounts}=filterState;
  const selected=filters.connection ? accounts.find(account=>account.id===filters.connection)
    : accounts.length===1 ? accounts[0] : undefined;
  const providerId=selected?.providerId ?? filterState.providerId ?? null;
  const connection=selected ? {id:selected.id,label:selected.label} : null;
  const base:OverviewScopedForecast={state:'unavailable',providerId,connection,reportingPeriod:null,rows:[]};
  if (!selected) return {...base,state:accounts.length ? 'choose_connection' : 'no_connection'};
  const provider = scopedUsageForecastProviders.find(candidate=>candidate===providerId);
  if (!provider) return {...base,state:'unsupported_source'};
  const source=overviewSpendSource(provider,now);
  if (!source) return base;
  const month=utcCalendarMonth(source.today);
  const reportingPeriod:ReportingPeriod={timeZone:source.timeZone,
    periodStart:month.periodStart.slice(0,10),periodEnd:month.periodEnd.slice(0,10)};
  const scoped={...base,reportingPeriod};
  if (filters.project || filters.section && filters.section!=='billing') return {...scoped,state:'unsupported_scope'};

  // An estimate always trains on the latest eligible native-month prefix.
  // A cropped or historical filter would show a different financial period.
  const {from,to,currency}=filters;
  const {periodStart,periodEnd}=reportingPeriod;
  // An early Cloudflare receipt can advance the expected prefix before scheduled collection.
  const possibleLag=provider==='anthropic' || (provider==='cloudflare' && cloudflareDailyBillingDate(now.getTime())===null);
  const earliestThrough=source.readyEnd>periodStart
    ? shiftForecastDate(source.readyEnd,possibleLag ? -2 : -1) : periodStart;
  const requiredThrough=earliestThrough<periodStart ? periodStart : earliestThrough;
  if ((from && from!==periodStart) || (to && (to<requiredThrough || to>=periodEnd))) return {...scoped,state:'unsupported_period'};
  if (currency) {
    const supported=provider==='oci' || provider==='openai' || provider==='cloudflare' ? nativeCurrencies.has(currency)
      : currency==='USD' || (provider==='moonshot' && currency==='CNY');
    if (!supported) return {...scoped,state:'missing_currency'};
  }

  try {
    // Even before the first current observation, an existing closed-month score can be useful.
    const forecast=await loadScopedUsageForecast(db,{providerId:provider,connectionId:selected.id,now});
    const {coverage}=forecast;
    if (forecast.reportingPeriod.timeZone!==reportingPeriod.timeZone ||
      forecast.reportingPeriod.periodStart!==reportingPeriod.periodStart ||
      forecast.reportingPeriod.periodEnd!==reportingPeriod.periodEnd) return scoped;
    if ((coverage.connection && coverage.connection.id!==selected.id) || forecast.rows.some(row=>
      row.connectionId!==selected.id || row.providerId!==provider)) return {...scoped,state:'ambiguous_scope'};
    const exactRows=forecast.rows.filter(row=>nativeCurrencies.has(row.currency) && (!currency || row.currency===currency));
    const cloudflareCutOff=provider==='cloudflare' ? coverage.expectedThrough : null;
    if (to && ((cloudflareCutOff && shiftForecastDate(cloudflareCutOff,-1)>to) ||
      exactRows.some(row=>shiftForecastDate(row.modelObservedThrough,-1)>to))) {
      return {...scoped,state:'unsupported_period'};
    }
    if (exactRows.length>maxCurrencies) return {...scoped,state:'too_many'};
    const summary={
      ...scoped,
      coverage:{expectedThrough:coverage.expectedThrough,
        ...(coverage.lastMonthBacktests && {lastMonthBacktests:coverage.lastMonthBacktests.filter(score=>
          nativeCurrencies.has(score.forecast.currency) && (!currency || score.forecast.currency===currency))})}
    };
    if (!exactRows.length) {
      const mismatch=currency && forecast.rows.some(row=>nativeCurrencies.has(row.currency)) &&
        !coverage.unavailableCurrencies.includes(currency);
      return {...summary,state:mismatch ? 'missing_currency' : coverage.state==='ready' ? 'unavailable' : coverage.state};
    }
    const rows=await Promise.all(exactRows.map(async (row):Promise<ForecastRow>=>{
      if (!row.forecast || (provider!=='aimlapi' && provider!=='anthropic')) return {...row,fixedCosts:null};
      try {
        return {...row,fixedCosts:await loadScopedForecastFixedCosts(db,row,reportingPeriod)};
      } catch {
        console.warn('dashboard_scoped_fixed_cost_forecast_unavailable');
        return {...row,fixedCosts:null,fixedCostsUnavailable:true};
      }
    }));
    return {...summary,state:rows.some(row=>row.forecast!==null) ? 'ready' : 'unavailable',rows};
  } catch {
    console.warn('dashboard_scoped_forecast_unavailable');
    return scoped;
  }
}
