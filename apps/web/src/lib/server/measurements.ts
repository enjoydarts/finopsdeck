import { queryMetrics } from './data';
import { measurementWindow } from './measurement-window';

export async function loadMeasurements(db: D1Database, timeZone: string, filter: URLSearchParams, kind: 'usage' | 'costs') {
  const from = filter.get('from');
  const to = filter.get('to');
  const window = measurementWindow(from, to, timeZone);
  if (!window) return { rows: [], invalidRange: true };
  const kinds = kind === 'costs' ? ['cost'] : ['period_total', 'counter', 'gauge', 'balance', 'limit'];
  return {
    rows: await queryMetrics(db, { window, kinds, history: Boolean(from || to), limit: 500 }),
    invalidRange: false
  };
}
