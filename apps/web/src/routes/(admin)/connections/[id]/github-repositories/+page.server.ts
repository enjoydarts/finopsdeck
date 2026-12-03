import { error, fail } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { readForm } from '$lib/server/forms';
import { githubRepositoryCostConnection, runGitHubRepositoryCostReport } from '$lib/server/github-repository-costs';
import { historyDate, latestHistoryDate } from '$lib/server/history';
import { githubHistoryFloor } from '../../../../../../../../packages/providers/github/collection.ts';
import type { Actions, PageServerLoad } from './$types';

const invalidDate = 'invalidDate';

export const load: PageServerLoad = async ({ locals, params }) => {
  if (!locals.authenticated) error(403, t(locals.locale, 'error.unauthorized'));
  const saved = await githubRepositoryCostConnection(locals.env.DB, params.id);
  if (!saved) error(404, t(locals.locale, 'error.connectionNotFound'));
  const now = Date.now();
  return { ...saved, date: latestHistoryDate('github', now), earliestDate: githubHistoryFloor(now) };
};

export const actions: Actions = {
  read: async ({ locals, params, request }) => {
    if (!locals.authenticated) error(403, t(locals.locale, 'error.unauthorized'));
    const fields = [...await readForm(request, locals.locale, 1024)];
    const [name, date] = fields[0] ?? [];
    const now = new Date();
    if (fields.length !== 1 || name !== 'date' || !historyDate(date) ||
      date < githubHistoryFloor(now.getTime()) || date > latestHistoryDate('github', now.getTime())) {
      return fail(400, { error: invalidDate });
    }
    const result = await runGitHubRepositoryCostReport(locals.env, params.id, date, { now, signal: request.signal });
    if ('error' in result) return fail(result.status, { date, error: result.error, retryAt: result.retryAt });
    return { date, report: result.report };
  }
};
