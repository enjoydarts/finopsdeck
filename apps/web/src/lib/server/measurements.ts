import { queryMetrics } from './data';
import { measurementWindow } from './measurement-window';

export async function loadMeasurements(db: D1Database, timeZone: string, filter: URLSearchParams, kind: 'usage' | 'costs') {
  const from = filter.get('from');
  const to = filter.get('to');
  const window = measurementWindow(from, to, timeZone);
  if (!window) return { rows: [], invalidRange: true, currentPage: 1, hasNext: false };
  const kinds = kind === 'costs' ? ['cost'] : ['period_total', 'counter', 'gauge', 'balance', 'limit'];
  const requested = filter.get('page') ?? '';
  const currentPage = /^[1-9]\d{0,5}$/.test(requested) ? Number(requested) : 1;
  const pageSize = 100;
  const history = Boolean(from || to);
  const rows = await queryMetrics(db, {
    window,kinds,history,reportingWindow:history,reportedDays:{from:from || undefined,to:to || undefined},
    limit:pageSize + 1,offset:(currentPage - 1) * pageSize
  });
  return {
    rows: rows.slice(0,pageSize), invalidRange: false, currentPage, hasNext: rows.length > pageSize
  };
}
