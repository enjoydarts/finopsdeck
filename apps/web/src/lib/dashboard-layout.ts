const widgetIds = {
  overview: [
    'attention', 'financialSummary', 'monthOutlook', 'budgets', 'resourceOutlook',
    'billingCycles', 'overviewFacts', 'trendAndSources', 'observations', 'connectionHealth'
  ],
  provider: ['providerSpend', 'resourceSpend', 'providerCharts']
} as const;

export type DashboardLayoutKind = keyof typeof widgetIds;
export type DashboardLayoutTarget = { kind: 'overview' } | { kind: 'provider'; providerId: string };
export type DashboardWidgetId = (typeof widgetIds)[DashboardLayoutKind][number];
export type DashboardWidget = { id: DashboardWidgetId; visible: boolean };
export type DashboardLayout = { widgets: DashboardWidget[]; revision: number };

export function defaultDashboardLayout(kind: DashboardLayoutKind): DashboardLayout {
  return { widgets: widgetIds[kind].map(id => ({ id, visible: true })), revision: 0 };
}

// Saved layouts may predate the current catalog. New submissions must describe every current widget.
export function parseDashboardWidgets(
  kind: DashboardLayoutKind, input: unknown, source: 'submitted' | 'stored'
): DashboardWidget[] | null {
  if (!Array.isArray(input)) return null;
  const ids = widgetIds[kind];
  if (source === 'submitted' && input.length !== ids.length) return null;
  const seen = new Set<string>();
  const widgets: DashboardWidget[] = [];
  for (const item of input) {
    if (!item || typeof item.id !== 'string' || !item.id || typeof item.visible !== 'boolean' || seen.has(item.id)) return null;
    seen.add(item.id);
    const id = ids.find(id => id === item.id);
    if (id) widgets.push({ id, visible: item.visible });
    else if (source === 'submitted') return null;
  }
  if (source === 'stored') {
    for (const id of ids) {
      if (!seen.has(id)) widgets.push({ id, visible: true });
    }
  }
  return widgets;
}

export function parseDashboardLayoutForm(kind: DashboardLayoutKind, form: FormData): {
  revision: number; widgets: DashboardWidget[] | null
} | null {
  const intents = form.getAll('intent');
  const revisions = form.getAll('revision');
  if (intents.length !== 1 || revisions.length !== 1) return null;
  const intent = intents[0];
  const revision = Number(revisions[0]);
  if (!Number.isSafeInteger(revision) || revision < 0 || String(revision) !== revisions[0]) return null;
  if (intent === 'reset') return { revision, widgets: null };
  if (intent !== 'save') return null;
  const order = form.getAll('widget');
  const visible = form.getAll('visible');
  if (order.length !== widgetIds[kind].length || visible.length > order.length) return null;
  const selected = new Set(visible);
  if (selected.size !== visible.length || visible.some(id => !order.includes(id))) return null;
  const widgets = parseDashboardWidgets(kind, order.map(id => ({ id, visible: selected.has(id) })), 'submitted');
  return widgets ? { revision, widgets } : null;
}
