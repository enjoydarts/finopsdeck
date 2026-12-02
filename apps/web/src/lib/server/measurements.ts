import { countMetrics, queryMetrics } from './data.ts';
import { measurementWindow } from './measurement-window.ts';
import type { DashboardFilterState } from '../dashboard-filters.ts';
import { dashboardSectionMetricIds } from './dashboard-filters.ts';

const kindsByView = {
  overview: undefined,
  costs: ['cost'],
  usage: ['period_total', 'delta', 'counter', 'gauge', 'balance'],
  limits: ['limit']
} as const;

export async function loadMeasurements(db: D1Database, timeZone: string, filter: URLSearchParams, kind: 'usage' | 'costs' | 'overview',
  scope?: Pick<DashboardFilterState, 'filters' | 'invalid' | 'providerId'>) {
  const from = filter.get('from');
  const to = filter.get('to');
  const window = measurementWindow(from, to, timeZone);
  const pageSize = 100;
  const limits = kind === 'usage' && filter.get('view') === 'limits';
  const sort = filter.get('sort') === 'oldest' ? 'oldest' : 'newest';
  const base = { limits, pageSize, sort } as const;
  const selected = scope?.filters;
  if (!window || scope?.invalid || selected?.project) {
    return { ...base, rows: [], invalidRange: !window || Boolean(scope?.invalid), currentPage: 1, total: 0, hasNext: false };
  }
  const kinds = kindsByView[limits ? 'limits' : kind];
  const requested = filter.get('page') ?? '';
  const history = Boolean(from || to);
  const providerId = scope?.providerId ?? selected?.provider;
  const excludeFixture = kind === 'overview' || Boolean(selected?.connection || selected?.section || selected?.currency || providerId);
  const sectionMetrics = selected?.section ? { ids: dashboardSectionMetricIds(selected.section, providerId), other: selected.section === 'other' } : undefined;
  const options = { window, kinds, history, reportingWindow: history, connectionId: selected?.connection, providerId,
    currency: selected?.currency, sectionMetrics, excludeFixture,
    reportedDays: { from: from || undefined, to: to || undefined }, sort: base.sort, limit: pageSize };
  const total = await countMetrics(db, options);
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = /^[1-9]\d{0,5}$/.test(requested) ? Math.min(lastPage, Number(requested)) : 1;
  const rows = await queryMetrics(db, { ...options, offset: (currentPage - 1) * pageSize });
  return { ...base, rows, invalidRange: false, currentPage, total, hasNext: currentPage < lastPage };
}
