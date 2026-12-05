import { utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import { forecastRatio } from '../../../../../packages/pricing/src/decimal.ts';
import { addDecimal, forecastCost, subtractDecimal, type Money } from '../../../../../packages/pricing/src/index.ts';

export interface ForecastSample<Source extends string=string> {
  date:string;
  currency:string;
  source:Source;
  billingAccountKey:string;
  capturedAt:string;
  observedDays:number;
  dailyAmount:string;
  monthEndAmount:string;
}

export interface MonthEndForecastBacktest<Zone extends string> {
  reportingPeriod:{timeZone:Zone;periodStart:string;periodEnd:string};
  forecastDate:string;
  issuedAt:string;
  remainingDays:7;
  forecast:Money;
  actual:Money;
  absoluteError:Money;
}

export type ForecastDay={date:string;amount:string;currency:string};
export const forecastCheckpointDays=7;
const dayMs=86_400_000;
export const shiftForecastDate=(date:string,days:number)=>new Date(Date.parse(date)+days*dayMs).toISOString().slice(0,10);
export const countForecastDays=(start:string,end:string)=>(Date.parse(end)-Date.parse(start))/dayMs;
const dateLabel=(date:string)=>date.slice(0,10);
const finiteDecimal=/^-?(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/;
// Verified inputs use at most 228 characters. Up to 31 days add two whole digits,
// and a terminating division by at most 30 can add up to four fractional digits.
const forecastPartLimit=228+4;
export function storedAmount(amount:string) {
  if (amount.length>512 || amount==='-0' || !finiteDecimal.test(amount)) return false;
  const [whole='',fraction='']=(amount.startsWith('-') ? amount.slice(1) : amount).split('.');
  return whole.length<=forecastPartLimit && fraction.length<=forecastPartLimit;
}

export function calculateForecastAmounts(periodStart:string,periodEnd:string,observedThrough:string,currency:string,
  days:readonly ForecastDay[]) {
  if (countForecastDays(periodStart,observedThrough)<3 || days.some(day=>!storedAmount(day.amount))) return null;
  const projection=forecastCost({periodStart,periodEnd,observedThrough,
    days:days.map(day=>({date:day.date,variable:{amount:day.amount,currency:day.currency}})),fixed:{amount:'0',currency}});
  if (!projection.forecast) return null;
  const total=days.reduce((sum,day)=>addDecimal(sum,day.amount),'0');
  const dailyAmount=forecastRatio(total,1,projection.observedDays);
  const monthEndAmount=projection.forecast.amount;
  return storedAmount(dailyAmount) && storedAmount(monthEndAmount)
    ? {observedDays:projection.observedDays,dailyAmount,monthEndAmount} : null;
}

function difference(actual:string,predicted:string) {
  const delta=subtractDecimal(actual,predicted);
  return delta.startsWith('-') ? delta.slice(1) : delta;
}

export function scoreForecastDays(samples:readonly ForecastSample[],source:string,
  payer:string|null|undefined,currency:string,days:readonly ForecastDay[]) {
  const actual=new Map(days.filter(day=>day.currency===currency).map(day=>[day.date,day.amount]));
  let count=0;
  let total='0';
  for (const sample of samples) {
    if (sample.source!==source || sample.billingAccountKey!==payer || sample.currency!==currency) continue;
    const amount=actual.get(sample.date);
    if (amount===undefined) continue;
    total=addDecimal(total,difference(amount,sample.dailyAmount));
    count++;
  }
  return count ? {scoredDays:count,meanAbsoluteError:{amount:forecastRatio(total,1,count),currency}} : null;
}

export function scoreForecastMonth<Zone extends string>(sample:ForecastSample,source:string,payer:string|null|undefined,
  timeZone:Zone,days:readonly ForecastDay[]):MonthEndForecastBacktest<Zone>|null {
  if (sample.source!==source || sample.billingAccountKey!==payer) return null;
  const month=utcCalendarMonth(sample.date);
  const periodStart=dateLabel(month.periodStart);
  const periodEnd=dateLabel(month.periodEnd);
  const {currency}=sample;
  if (countForecastDays(sample.date,periodEnd)!==forecastCheckpointDays) return null;
  const relevant=days.filter(day=>day.currency===currency);
  const count=countForecastDays(periodStart,periodEnd);
  if (relevant.length!==count) return null;
  const dates=new Set(relevant.map(day=>day.date));
  for (let offset=0;offset<count;offset++) {
    if (!dates.has(shiftForecastDate(periodStart,offset))) return null;
  }
  const asMoney=(amount:string):Money=>({amount,currency});
  const actual=relevant.reduce((total,day)=>addDecimal(total,day.amount),'0');
  return {reportingPeriod:{timeZone,periodStart,periodEnd},forecastDate:sample.date,issuedAt:sample.capturedAt,
    remainingDays:forecastCheckpointDays,forecast:asMoney(sample.monthEndAmount),actual:asMoney(actual),
    absoluteError:asMoney(difference(actual,sample.monthEndAmount))};
}
