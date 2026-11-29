import { fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { readForm } from '$lib/server/forms';
import { parseFxRate } from '$lib/server/fx';
import type { FxRate } from '../../../../../../../packages/pricing/src/index.ts';

export const load: PageServerLoad = async ({ locals }) => ({
  currencies: Intl.supportedValuesOf('currency'),
  rates: (await locals.env.DB.prepare(`SELECT base_currency AS base, quote_currency AS quote, rate_date AS date, rate, source
    FROM fx_rates ORDER BY rate_date DESC, base_currency, quote_currency LIMIT 100`).all<FxRate>()).results
});

export const actions: Actions = {
  save: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const entered = form.get('rate');
    const separator = new Intl.NumberFormat(locals.locale).formatToParts(1.1).find(({ type }) => type === 'decimal')?.value;
    const rate = parseFxRate({
      base: form.get('base'), quote: form.get('quote'), date: form.get('date'),
      rate: typeof entered === 'string' && separator ? entered.replace(separator, '.') : entered,
      source: form.get('source')
    });
    if (!rate) return fail(400, { error: 'error.invalidForm' as const });
    await locals.env.DB.prepare(`INSERT INTO fx_rates (base_currency, quote_currency, rate_date, rate, source) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(base_currency, quote_currency, rate_date) DO UPDATE SET rate = excluded.rate, source = excluded.source`)
      .bind(rate.base, rate.quote, rate.date, rate.rate, rate.source).run();
    return { success: 'fx.saved' as const };
  },
  remove: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const key = ['base', 'quote', 'date'].map((field) => form.get(field));
    if (!key.every((value) => typeof value === 'string')) return fail(400, { error: 'error.invalidForm' as const });
    await locals.env.DB.prepare('DELETE FROM fx_rates WHERE base_currency = ? AND quote_currency = ? AND rate_date = ?')
      .bind(...key).run();
    return { success: 'fx.removed' as const };
  }
};
