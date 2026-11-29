import { fail } from '@sveltejs/kit';
import { findProvider } from '$lib/providers';
import { connection, connections, queryMetrics } from '$lib/server/data';
import { readForm } from '$lib/server/forms';
import { allocateMoney } from '../../../../../../packages/pricing/src/index.ts';
import type { Actions, PageServerLoad } from './$types';

interface Project {
  id: string;
  name: string;
}

interface Allocation {
  projectId: string;
  weightBps: number;
  connectionId: string;
  connectionLabel: string;
  projectName: string;
}

export const load: PageServerLoad = async ({ locals }) => {
  const db = locals.env.DB;
  const [projects, allocationRows, current, available] = await Promise.all([
    db.prepare('SELECT id, name FROM projects ORDER BY name, id').all<Project>(),
    db.prepare(`SELECT a.connection_id AS connectionId, c.label AS connectionLabel,
      a.project_id AS projectId, p.name AS projectName, a.weight_bps AS weightBps
      FROM project_allocations a JOIN projects p ON p.id = a.project_id
      JOIN connections c ON c.id = a.connection_id ORDER BY c.label, p.name, a.connection_id, a.project_id`)
      .all<Allocation>(),
    queryMetrics(db, { kinds: ['cost'], limit: 500 }),
    connections(db)
  ]);

  const byConnection = Map.groupBy(allocationRows.results, (rule) => rule.connectionId);
  const costs = current.flatMap((point) => {
    if (point.source !== 'api' || point.quality !== 'actual' || !point.currency) return [];

    const allocation = allocateMoney({ amount: point.value, currency: point.currency },
      byConnection.get(point.connectionId) ?? []);
    return [{ point, ...allocation }];
  });

  return {
    projects: projects.results,
    allocations: allocationRows.results,
    connections: available.filter(({ providerId }) => findProvider(providerId)?.synthetic === false),
    costs
  };
};

export const actions: Actions = {
  create: async ({ request, locals }) => {
    const raw = (await readForm(request, locals.locale)).get('name');
    if (typeof raw !== 'string' || !raw.trim() || raw.trim().length > 80) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    const result = await locals.env.DB.prepare(
      'INSERT INTO projects (id, name) VALUES (?, ?) ON CONFLICT(name) DO NOTHING'
    ).bind(crypto.randomUUID(), raw.trim()).run();
    if (!result.meta.changes) return fail(409, { error: 'projects.duplicate' as const });
    return { success: 'projects.created' as const };
  },
  assign: async ({ request, locals }) => {
    const form = await readForm(request, locals.locale);
    const connectionId = form.get('connectionId');
    const projectId = form.get('projectId');
    const rawWeight = form.get('weightBps');
    if (typeof connectionId !== 'string' || typeof projectId !== 'string' || typeof rawWeight !== 'string'
      || !/^\d{1,5}$/.test(rawWeight) || Number(rawWeight) < 1 || Number(rawWeight) > 10000) {
      return fail(400, { error: 'error.invalidForm' as const });
    }

    const db = locals.env.DB;
    const target = await connection(db, connectionId);
    if (!target || findProvider(target.providerId)?.synthetic !== false) {
      return fail(404, { error: 'error.connectionNotFound' as const });
    }
    try {
      const result = await db.prepare(`INSERT INTO project_allocations (connection_id, project_id, weight_bps)
        SELECT c.id, p.id, ? FROM connections c CROSS JOIN projects p WHERE c.id = ? AND p.id = ?
        ON CONFLICT(connection_id, project_id) DO UPDATE SET weight_bps = excluded.weight_bps`)
        .bind(Number(rawWeight), connectionId, projectId).run();
      if (!result.meta.changes) return fail(409, { error: 'error.conflict' as const });
    } catch (error) {
      if (error instanceof Error && error.message.includes('allocation_total_exceeded')) {
        return fail(409, { error: 'projects.allocationLimit' as const });
      }
      throw error;
    }
    return { success: 'projects.assigned' as const };
  },
  removeAssignment: async ({ request, locals }) => {
    const form = await readForm(request, locals.locale);
    const connectionId = form.get('connectionId');
    const projectId = form.get('projectId');
    if (typeof connectionId !== 'string' || typeof projectId !== 'string') {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    await locals.env.DB.prepare('DELETE FROM project_allocations WHERE connection_id = ? AND project_id = ?')
      .bind(connectionId, projectId).run();
    return { success: 'projects.assignmentRemoved' as const };
  }
};
