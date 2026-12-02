import {
  defaultDashboardLayout, parseDashboardWidgets, type DashboardLayout, type DashboardLayoutTarget, type DashboardWidget
} from '../dashboard-layout.ts';

function layoutScope(target: DashboardLayoutTarget): string {
  if (target.kind === 'overview') return 'overview';
  if (target.kind === 'provider' && typeof target.providerId === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(target.providerId)) {
    return 'provider:' + target.providerId;
  }
  throw new TypeError('Invalid dashboard layout target');
}

export async function loadDashboardLayout(db: D1Database, target: DashboardLayoutTarget): Promise<DashboardLayout> {
  const row = await db.prepare('SELECT revision, layout_json FROM dashboard_layouts WHERE scope = ?')
    .bind(layoutScope(target)).first<{ revision: number; layout_json: string | null }>();
  const layout = defaultDashboardLayout(target.kind);
  if (!row) return layout;
  layout.revision = row.revision;
  if (row.layout_json !== null) {
    let data;
    try {
      data = JSON.parse(row.layout_json);
    } catch {
      return layout;
    }
    if (data?.version === 1) layout.widgets = parseDashboardWidgets(target.kind, data.widgets, 'stored') ?? layout.widgets;
  }
  return layout;
}

export async function writeDashboardLayout(
  db: D1Database, target: DashboardLayoutTarget, revision: number, widgets: DashboardWidget[] | null
): Promise<boolean> {
  const scope = layoutScope(target);
  if (!Number.isSafeInteger(revision) || revision < 0) throw new TypeError('Invalid dashboard layout revision');
  let document = null;
  if (widgets !== null) {
    const valid = parseDashboardWidgets(target.kind, widgets, 'submitted');
    if (!valid) throw new TypeError('Invalid dashboard widgets');
    document = JSON.stringify({ version: 1, widgets: valid });
  }
  const statement = revision === 0
    ? db.prepare('INSERT INTO dashboard_layouts(scope, revision, layout_json) VALUES (?, 1, ?) ON CONFLICT(scope) DO NOTHING')
      .bind(scope, document)
    : db.prepare('UPDATE dashboard_layouts SET revision = revision + 1, layout_json = ? WHERE scope = ? AND revision = ?')
      .bind(document, scope, revision);
  const { meta } = await statement.run();
  return meta.changes === 1;
}
