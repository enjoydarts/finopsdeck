import { addDecimal, subtractDecimal, type Money } from '../../../../../packages/pricing/src/index.ts';
import type { Projection } from './forecasts.ts';

export type ScopedUsageProjection = Projection & {
  /** The exclusive end of the training window, including any missing days. */
  modelObservedThrough: string;
  observedSubtotal: Money | null;
  estimatedRemainder: Money | null;
};

export function withScopedUsageBreakdown(row: Projection, modelObservedThrough: string,
  days: readonly {amount:string}[], {allowSignedAmounts = false} = {}): ScopedUsageProjection {
  let subtotal = '0';
  let hasAdjustment = false;
  for (const day of days) {
    const amount = addDecimal(day.amount,'0');
    subtotal = addDecimal(subtotal,amount);
    hasAdjustment ||= amount.startsWith('-');
  }
  const money = (amount: string): Money => ({amount,currency:row.currency});
  const observedSubtotal = days.length ? money(subtotal) : null;
  if (hasAdjustment && !allowSignedAmounts && row.forecast) {
    return {...row,modelObservedThrough,observedSubtotal,estimatedRemainder:null,
      forecast:null,quality:'unavailable',reason:'adjustments_present',scenarioRange:null};
  }
  // Reconcile the original model's rounded total to the separately summed actuals.
  const estimatedRemainder = row.forecast ? money(subtractDecimal(row.forecast.amount,subtotal)) : null;
  return {...row,modelObservedThrough,observedSubtotal,estimatedRemainder};
}
