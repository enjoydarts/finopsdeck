import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import { balanceRuleSettings, parseBalanceTarget, removeBalanceRule, saveBalanceRule } from '$lib/server/balance-rules';
import { budgetRuleSettings, parseBudgetTarget, quotaAlertSettings, removeBudgetRule, saveBudgetRule, saveQuotaAlertSettings } from '$lib/server/alert-thresholds';
import { readForm } from '$lib/server/forms';
import { getCostAnomalyNotificationSettings, setCostAnomalyNotifications } from '$lib/server/cost-anomaly-notification-settings';
import { providerConnections } from '$lib/server/data';
import type { Actions, PageServerLoad } from './$types';

function decimalMark(locale: string) {
  return new Intl.NumberFormat(locale).formatToParts(1.1).find((part) => part.type === 'decimal')?.value ?? '.';
}

export const load: PageServerLoad = async ({ locals }) => {
  const { DB } = locals.env;
  const [groups, quotas, budgets, anomalies, ociConnections] = await Promise.all([
    balanceRuleSettings(DB), quotaAlertSettings(DB), budgetRuleSettings(DB),
    getCostAnomalyNotificationSettings(DB), providerConnections(DB, 'oci')
  ]);
  return {
    groups, quotas, budgets, anomalies,
    ociChoices: ociConnections.map(({ id, label }) => ({ id, label })),
    decimalMark: decimalMark(locals.locale)
  };
};

export const actions: Actions = {
  saveAnomaly: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const notify = form.get('notify');
    const [ociConnection, ...otherSelections] = form.getAll('ociConnection');
    if ((notify !== null && notify !== 'on') || otherSelections.length) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    let ociConnectionId: string | null | undefined;
    if (ociConnection === '') ociConnectionId = null;
    else if (ociConnection !== undefined) {
      const parsed = z.uuid().safeParse(ociConnection);
      if (!parsed.success) return fail(400, { error: 'alertRules.ociAnomalyInvalid' as const });
      ociConnectionId = parsed.data.toLowerCase();
    }
    if (!await setCostAnomalyNotifications(locals.env.DB, notify === 'on', ociConnectionId)) {
      return fail(400, { error: 'alertRules.ociAnomalyInvalid' as const });
    }
    return { success: 'settings.saved' as const };
  },
  save: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const target = parseBalanceTarget(form.get('target'));
    const id = form.get('connectionId');
    const revision = form.get('revision');
    const threshold = form.get('threshold');
    const notify = form.get('notify');
    if (!target || typeof id !== 'string' || typeof revision !== 'string' || typeof threshold !== 'string' ||
      (notify !== null && notify !== 'on')) return fail(400, { error: 'error.invalidForm' as const });
    const result = await saveBalanceRule(locals.env.DB, id, revision, target, threshold.replace(decimalMark(locals.locale), '.'), notify === 'on');
    if (result === 'invalid') return fail(400, { error: 'balanceRules.invalid' as const });
    if (result === 'changed') return fail(409, { error: 'balanceRules.changed' as const });
    return { success: 'settings.saved' as const };
  },
  remove: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const id = form.get('connectionId');
    const revision = form.get('revision');
    if (typeof id !== 'string' || typeof revision !== 'string') return fail(400, { error: 'error.invalidForm' as const });
    if (!await removeBalanceRule(locals.env.DB, id, revision)) return fail(409, { error: 'balanceRules.changed' as const });
    return { success: 'settings.saved' as const };
  },
  saveQuota: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const revision = form.get('revision');
    const thresholds = form.get('thresholds');
    const notify = form.get('notify');
    if (typeof revision !== 'string' || typeof thresholds !== 'string' || (notify !== null && notify !== 'on')) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    const result = await saveQuotaAlertSettings(locals.env.DB, revision, thresholds, notify === 'on');
    if (result === 'invalid') return fail(400, { error: 'alertRules.quotaInvalid' as const });
    if (result === 'changed') return fail(409, { error: 'alertRules.changed' as const });
    return { success: 'settings.saved' as const };
  },
  saveBudget: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const target = parseBudgetTarget(form.get('target'));
    const revision = form.get('revision');
    const threshold = form.get('threshold');
    const notify = form.get('notify');
    if (!target || typeof revision !== 'string' || typeof threshold !== 'string' || (notify !== null && notify !== 'on')) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    const result = await saveBudgetRule(locals.env.DB, target, revision, threshold.replace(decimalMark(locals.locale), '.'), notify === 'on');
    if (result === 'invalid') return fail(400, { error: 'alertRules.budgetInvalid' as const });
    if (result === 'changed') return fail(409, { error: 'alertRules.changed' as const });
    return { success: 'settings.saved' as const };
  },
  removeBudget: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const target = parseBudgetTarget(form.get('target'));
    const revision = form.get('revision');
    if (!target || typeof revision !== 'string') return fail(400, { error: 'error.invalidForm' as const });
    if (!await removeBudgetRule(locals.env.DB, target, revision)) return fail(409, { error: 'alertRules.changed' as const });
    return { success: 'settings.saved' as const };
  }
};
