import { addDecimal, multiplyDecimal, subtractDecimal } from './decimal.ts';

const wholeTokenCount = /^(?:0|[1-9][0-9]{0,29})$/;
const publicTokenPrice = /^(?:0|[1-9][0-9]{0,229})(?:\.[0-9]{1,100})?$/;

type TokenCharge = { count: string; price: string };
type TokenPriceScenario = { prompt: TokenCharge; completion: TokenCharge };

function charge({ count, price }: TokenCharge) {
  if (!wholeTokenCount.test(count) || !publicTokenPrice.test(price)) throw new RangeError('invalid_token_price_scenario');
  return multiplyDecimal(count, price);
}

function scenarioCharges(scenario: TokenPriceScenario) {
  const prompt = charge(scenario.prompt);
  const completion = charge(scenario.completion);
  return { prompt, completion, total: addDecimal(prompt, completion) };
}

export function compareTokenPriceScenarios(current: TokenPriceScenario, changed: TokenPriceScenario) {
  const baseline = scenarioCharges(current);
  const scenario = scenarioCharges(changed);
  return { baseline, scenario, delta: subtractDecimal(scenario.total, baseline.total) };
}
