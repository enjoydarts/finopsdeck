import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dashboardFilterHref, dashboardFilterQuery, readDashboardFilters } from '../src/lib/dashboard-filters.ts';
import { dashboardSectionMetricIds, loadDashboardFilterState } from '../src/lib/server/dashboard-filters.ts';

test('reads, validates and carries the common dashboard scope without route-local state', () => {
  const input = new URLSearchParams('from=2024-02-29&to=2024-03-02&connection=acct&section=r2&project=proj&currency=usd&page=9');
  const { filters, invalid } = readDashboardFilters(input);
  assert.equal(invalid, false);
  assert.deepEqual(filters, { from: '2024-02-29', to: '2024-03-02', connection: 'acct', section: 'r2', project: 'proj', currency: 'USD' });
  assert.equal(dashboardFilterQuery(filters).has('page'), false);
  assert.equal(dashboardFilterHref('/costs#observations', { currency: 'USD', provider: 'cloudflare' }), '/costs?currency=USD&provider=cloudflare#observations');
  assert.deepEqual(readDashboardFilters(new URLSearchParams('project=&from=&currency=')).filters, {});
  for (const malformed of ['from=2025-02-29', 'from=9999-01-01', 'from=2026-02-01&to=2026-01-01',
    'currency=USD&currency=EUR', 'currency=US1', 'section=../../costs', 'project=one%0A', 'connection=a&connection=']) {
    assert.equal(readDashboardFilters(new URLSearchParams(malformed)).invalid, true, malformed);
  }
});

const accounts = [{ id: 'cf', label: 'Cloud account', providerId: 'cloudflare', status: 'paused' },
  { id: 'up', label: 'Data account', providerId: 'upstash' }, { id: 'sample', label: 'Sample', providerId: 'fixture' }];
const projects = [{ id: 'proj', name: 'Team project' }];
const db = {
  prepare: (sql: string) => ({ all: async () => ({ results: sql.includes('FROM projects') ? projects : accounts }) })
} as unknown as D1Database;

test('scopes accounts, honors a fixed provider and rejects unknown project and connection selections', async () => {
  const global = await loadDashboardFilterState(db, new URLSearchParams('connection=cf&section=r2&project=proj'));
  assert.equal(global.invalid, false);
  assert.equal(global.active, true);
  assert.deepEqual(global.accounts.map(({ id }) => id), ['cf', 'up']);
  assert.deepEqual(global.accounts[0],{id:'cf',label:'Cloud account',providerId:'cloudflare'});
  assert.ok(global.sections.some(({ id, label }) => id === 'r2' && label === 'r2'));
  const fixed = await loadDashboardFilterState(db, new URLSearchParams(), { providerId: 'cloudflare', connections: accounts });
  assert.equal(fixed.active, false);
  assert.equal(fixed.providerId, 'cloudflare');
  assert.deepEqual(fixed.accounts.map(({ id }) => id), ['cf']);
  for (const bad of ['connection=up', 'connection=sample', 'project=missing', 'provider=upstash', 'section=imaginary']) {
    assert.equal((await loadDashboardFilterState(db, new URLSearchParams(bad), { providerId: 'cloudflare', connections: accounts })).invalid, true, bad);
  }
  const knownEmpty = await loadDashboardFilterState(db, new URLSearchParams('section=r2'), { providerId: 'upstash', connections: accounts });
  assert.equal(knownEmpty.invalid, false);
  assert.ok(knownEmpty.sections.some(({ id }) => id === 'r2'));
});

test('uses SDK metric categories including the provider-specific placement of costs', () => {
  assert.ok(dashboardSectionMetricIds('r2', 'cloudflare').includes('cloudflare.daily_r2_billed_usage_cost'));
  assert.ok(dashboardSectionMetricIds('usage', 'openrouter').includes('openrouter.daily_inference_cost'));
  assert.ok(!dashboardSectionMetricIds('billing', 'openrouter').includes('openrouter.daily_inference_cost'));
  assert.ok(dashboardSectionMetricIds('other', 'openrouter').includes('openrouter.daily_inference_cost'));
  assert.equal(dashboardSectionMetricIds('r2', 'upstash').length, 0);
});
