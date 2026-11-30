import { countMetrics, queryMetrics } from './data.ts';
import { measurementWindow } from './measurement-window.ts';

export async function loadMeasurements(db: D1Database, timeZone: string, filter: URLSearchParams, kind: 'usage' | 'costs') {
  const from = filter.get('from');
  const to = filter.get('to');
  const window = measurementWindow(from, to, timeZone);
  const pageSize = 100;
  const limits = kind === 'usage' && filter.get('view') === 'limits';
  const sort = filter.get('sort') === 'oldest' ? 'oldest' : 'newest';
  const base = { limits, pageSize, sort } as const;
  if (!window) return { ...base, rows: [], invalidRange: true, currentPage: 1, total: 0, hasNext: false };
  const kinds = kind === 'costs' ? ['cost'] : limits ? ['limit'] : ['period_total', 'delta', 'counter', 'gauge', 'balance'];
  const requested = filter.get('page') ?? '';
  const history = Boolean(from || to);
  const options = { window, kinds, history, reportingWindow: history,
    reportedDays: { from: from || undefined, to: to || undefined }, sort: base.sort, limit: pageSize };
  const total = await countMetrics(db, options);
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = /^[1-9]\d{0,5}$/.test(requested) ? Math.min(lastPage, Number(requested)) : 1;
  const rows = await queryMetrics(db, { ...options, offset: (currentPage - 1) * pageSize });
  return { ...base, rows, invalidRange: false, currentPage, total, hasNext: currentPage < lastPage };
}
