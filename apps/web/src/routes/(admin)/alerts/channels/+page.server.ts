import { fail } from '@sveltejs/kit';
import { readForm } from '$lib/server/forms';
import { notificationChannels, queueNotificationTest, removeNotificationChannel, saveNotificationChannel } from '$lib/server/notifications';
import { getScheduledReports, saveScheduledReport } from '$lib/server/scheduled-reports';
import { preferenceCodes } from '$lib/ui/preference-options';
import { isChannelKind } from '../../../../../../../packages/notifications/src/index.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  const [channels, scheduledReports] = await Promise.all([
    notificationChannels(locals.env.DB),
    getScheduledReports(locals.env.DB)
  ]);
  const { timeZones } = preferenceCodes('UTC', 'USD');
  const reportTimeZones = [...new Set([...timeZones, ...scheduledReports.map(report => report.timeZone)])];
  return { channels, scheduledReports, reportTimeZones };
};

export const actions: Actions = {
  saveScheduledReport: async ({ request, locals }) => {
    const form = await readForm(request, locals.locale);
    const fields = ['cadence', 'mode', 'severity', 'timeZone', 'revision'].map(name => form.getAll(name));
    const [[cadence], [mode], [severity], [timeZone], [revision]] = fields;
    const invalid = { error: 'error.invalidForm', reportFeedback: true } as const;
    if (fields.some(values => values.length !== 1) || typeof cadence !== 'string' || typeof mode !== 'string' ||
      typeof severity !== 'string' || typeof timeZone !== 'string' || typeof revision !== 'string') return fail(400, invalid);
    const result = await saveScheduledReport(locals.env.DB, { cadence, mode, severity, timeZone, revision });
    if (result === 'invalid') return fail(400, invalid);
    if (result === 'conflict') return fail(409, { error: 'notifications.changed', reportFeedback: true } as const);
    return { success: 'settings.saved', reportFeedback: true } as const;
  },
  save: async ({ request, locals }) => {
    const form = await readForm(request, locals.locale);
    const kind = form.get('kind');
    const revision = form.get('revision');
    const endpoint = form.get('endpoint');
    const enabled = form.get('enabled');
    if (!isChannelKind(kind) || typeof revision !== 'string' || typeof endpoint !== 'string' ||
      (enabled !== null && enabled !== 'on')) return fail(400, { error: 'error.invalidForm' as const });
    const result = await saveNotificationChannel(locals.env, kind, revision, endpoint, enabled === 'on');
    if (result === 'invalid') return fail(400, { error: 'notifications.invalidUrl' as const });
    if (result === 'conflict') return fail(409, { error: 'notifications.changed' as const });
    return { success: 'settings.saved' as const };
  },
  test: async ({ request, locals }) => {
    const form = await readForm(request, locals.locale);
    const kind = form.get('kind');
    const revision = form.get('revision');
    if (!isChannelKind(kind) || typeof revision !== 'string') return fail(400, { error: 'error.invalidForm' as const });
    const result = await queueNotificationTest(locals.env.DB, kind, revision);
    if (result === 'conflict') return fail(409, { error: 'notifications.changed' as const });
    if (result === 'rate-limited') return fail(429, { error: 'error.rateLimited' as const });
    return { success: 'notifications.queuedTest' as const };
  },
  remove: async ({ request, locals }) => {
    const form = await readForm(request, locals.locale);
    const kind = form.get('kind');
    const revision = form.get('revision');
    if (!isChannelKind(kind) || typeof revision !== 'string') return fail(400, { error: 'error.invalidForm' as const });
    if (!await removeNotificationChannel(locals.env.DB, kind, revision)) return fail(409, { error: 'notifications.changed' as const });
    return { success: 'settings.saved' as const };
  }
};
