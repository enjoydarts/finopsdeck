import { addDecimal, forecastRatio } from './decimal.ts';
import type { Money } from './index.ts';

export interface ContractSchedule {
  cadence: 'monthly' | 'yearly';
  startsOn: string;
  endsOn: string | null;
  firstRenewalOn: string;
}

export interface ContractTerms {
  amount: string;
  currency: string;
  taxTreatment: 'included' | 'excluded' | 'exempt' | 'unknown';
  taxAmount: string | null;
}

/** A reporting date is a calendar label, independent of the viewer's time zone. */
export function isContractDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < '1900-01-01') return false;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function monthIndex(date: string): number {
  return Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
}

/** Project scheduled dates from the recorded first renewal, always retaining its original day. */
function* renewalsFrom(schedule: ContractSchedule, fromDate: string): Generator<string> {
  if (!isContractDate(fromDate)) throw new RangeError('invalid_contract_date');
  const { cadence, startsOn, endsOn, firstRenewalOn } = schedule;
  if ((cadence !== 'monthly' && cadence !== 'yearly') || !isContractDate(startsOn) ||
      !isContractDate(firstRenewalOn) || firstRenewalOn < startsOn ||
      (endsOn !== null && (!isContractDate(endsOn) || endsOn <= startsOn))) {
    throw new RangeError('invalid_contract_schedule');
  }

  const firstMonth = monthIndex(firstRenewalOn);
  const period = cadence === 'monthly' ? 1 : 12;
  const firstCycle = Math.max(0, Math.floor((monthIndex(fromDate) - firstMonth) / period));
  const anchorDay = Number(firstRenewalOn.slice(8));
  for (let index = firstMonth + firstCycle * period; index < 10000 * 12; index += period) {
    const year = Math.floor(index / 12);
    const month = index % 12;
    const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const renewal = new Date(Date.UTC(year, month, Math.min(anchorDay, lastDay))).toISOString().slice(0, 10);
    if (endsOn !== null && renewal >= endsOn) return;
    if (renewal >= fromDate) yield renewal;
  }
}

/** Includes a renewal on fromDate. Projected renewals do not establish payment. */
export function nextContractRenewal(schedule: ContractSchedule, fromDate: string): string | null {
  return renewalsFrom(schedule, fromDate).next().value ?? null;
}

/** Return scheduled renewals in [fromDate, toDate), for a window of one to 366 calendar days. */
export function contractRenewals(schedule: ContractSchedule, fromDate: string, toDate: string): string[] {
  if (!isContractDate(fromDate) || !isContractDate(toDate) || toDate <= fromDate ||
      Date.parse(toDate) - Date.parse(fromDate) > 366 * 86_400_000) throw new RangeError('invalid_contract_interval');
  const dates: string[] = [];
  for (const date of renewalsFrom(schedule, fromDate)) {
    if (date >= toDate) break;
    dates.push(date);
  }
  return dates;
}

/** Quoted and payable amounts cover one billing cycle. Annual normalization uses half-even rounding for recurring decimals. */
export function contractAmounts(terms: ContractTerms, cadence: ContractSchedule['cadence']): {
  quoted: Money; monthlyEquivalent: Money; payable: Money | null
} {
  const {amount, currency, taxTreatment, taxAmount} = terms;
  if (!/^[A-Z]{3}$/.test(currency)) throw new RangeError('invalid_currency');
  if (cadence !== 'monthly' && cadence !== 'yearly') throw new RangeError('invalid_contract_cadence');
  // Validate decimals while preserving the quote's recorded precision.
  addDecimal(amount, '0');
  if (taxAmount !== null) addDecimal(taxAmount, '0');
  const quoted = { amount, currency };
  let payable: Money | null;
  switch (taxTreatment) {
    case 'included':
    case 'exempt':
      payable = quoted;
      break;
    case 'excluded':
      payable = taxAmount === null ? null : { amount: addDecimal(amount, taxAmount), currency };
      break;
    case 'unknown':
      payable = null;
      break;
    default:
      throw new RangeError('invalid_contract_tax_treatment');
  }
  const basis = payable ?? quoted;
  const monthlyEquivalent = cadence === 'monthly' ? basis : { amount: forecastRatio(basis.amount, 1, 12), currency };
  return { quoted, monthlyEquivalent, payable };
}
