import { fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { readForm } from '$lib/server/forms';
import { loadOpenRouterCatalogPrices, loadOpenRouterScenarioQuotes } from '$lib/server/openrouter-catalog-prices';
import { compareTokenPriceScenarios } from '../../../../../../../../packages/pricing/src/token-price-scenario.ts';
import { multiplyDecimal } from '../../../../../../../../packages/pricing/src/decimal.ts';

export const load: PageServerLoad = async ({ locals }) => ({
  models: (await loadOpenRouterCatalogPrices(locals.env.DB)).map(({ model }) => model)
});

export const actions: Actions = {
  default: async ({ locals, request }) => {
    const fields = await readForm(request, locals.locale, 1024);
    const entry = (name: string) => {
      const values = fields.getAll(name);
      return values.length === 1 && typeof values[0] === 'string' ? values[0].trim() : '';
    };
    const input = {
      baseline: { model: entry('baselineModel'), prompt: entry('baselinePrompt'), completion: entry('baselineCompletion') },
      scenario: { model: entry('scenarioModel'), prompt: entry('scenarioPrompt'), completion: entry('scenarioCompletion') }
    };
    const sources = await loadOpenRouterScenarioQuotes(locals.env.DB, input.baseline.model, input.scenario.model);
    if (!sources) return fail(400, { input, error: 'catalogScenario.missingPrice' });
    const [baseline, scenario] = sources;
    try {
      const comparison = compareTokenPriceScenarios({
        prompt: { count: input.baseline.prompt, price: baseline.prompt },
        completion: { count: input.baseline.completion, price: baseline.completion }
      }, {
        prompt: { count: input.scenario.prompt, price: scenario.prompt },
        completion: { count: input.scenario.completion, price: scenario.completion }
      });
      const evidence = ({ version, observedAt, prompt, completion }: typeof baseline) => ({
        version, observedAt, prompt: multiplyDecimal(prompt, '1000000'), completion: multiplyDecimal(completion, '1000000')
      });
      return { input, comparison, sources: { baseline: evidence(baseline), scenario: evidence(scenario) } };
    } catch (cause) {
      if (!(cause instanceof RangeError)) throw cause;
      return fail(400, { input, error: 'catalogScenario.invalid' });
    }
  }
};
