import { fail } from '@sveltejs/kit';
import { balanceRuleSettings, parseBalanceTarget, removeBalanceRule, saveBalanceRule } from '$lib/server/balance-rules';
import { readForm } from '$lib/server/forms';
import type { Actions, PageServerLoad } from './$types';

function decimalMark(locale: string) {
  return new Intl.NumberFormat(locale).formatToParts(1.1).find((part) => part.type === 'decimal')?.value ?? '.';
}

export const load: PageServerLoad = async ({ locals }) => ({
  groups: await balanceRuleSettings(locals.env.DB), decimalMark: decimalMark(locals.locale)
});

export const actions: Actions = {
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
  }
};
