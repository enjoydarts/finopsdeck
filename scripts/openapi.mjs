import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';
import { parseWindow, readPage } from '../apps/web/src/lib/server/api-format.ts';
import { sessionCookie } from '../apps/web/src/lib/server/auth.ts';
import { getCollectionDiagnostics } from '../apps/web/src/lib/server/collection-operations.ts';
import { costAnomalyProviders } from '../apps/web/src/lib/server/cost-anomaly-providers.ts';
import { costChangeProviders } from '../apps/web/src/lib/server/cost-changes.ts';
import { allowanceForecastReasons, cloudflareWorkersAllowanceForecastRules } from '../apps/web/src/lib/server/allowance-forecasts.ts';
import { allowanceForecastRules } from '../apps/web/src/lib/server/allowance-forecast-sources.ts';
import { balanceForecastReasons } from '../apps/web/src/lib/server/balance-forecasts.ts';
import { fixedCostStates } from '../apps/web/src/lib/server/fixed-cost-forecast.ts';
import { metricUnits } from '../packages/plugin-sdk/src/types.ts';
import { costChangePeriods } from '../packages/pricing/src/cost-changes.ts';
import { neonPaidStorageMeters } from '../packages/providers/src/neon-compute-evidence.ts';

const root = new URL('../', import.meta.url);
const target = new URL('docs/openapi.json', root);
const ref = (name) => ({ $ref: '#/components/schemas/' + name });
const parameter = (name) => ({ $ref: '#/components/parameters/' + name });
const response = (name) => ({ $ref: '#/components/responses/' + name });
const array = (items) => ({ type: 'array', items });
const object = (properties, required = Object.keys(properties)) =>
  ({ type: 'object', required, properties, additionalProperties: false });
const literal = (value) => ({ const: value });
const text = { type: 'string' };
const utc = { type: 'string', format: 'date-time' };
const date = { type: 'string', format: 'date' };
const decimal = { type: 'string', pattern: '^-?\\d+(?:\\.\\d+)?$', description: 'Exact decimal string without exponent notation.' };
const currency = { type: 'string', pattern: '^[A-Z]{3}$', description: 'ISO currency code in which the amount was reported.' };
const uuidV4 = { type: 'string', format: 'uuid',
  pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$' };
const nil = { type: 'null' };
const nullable = (schema) => ({ anyOf: [schema, nil] });
const integers = (minimum, maximum) => ({ type: 'integer', minimum, ...(maximum === undefined ? {} : { maximum }) });
const choices = (...values) => ({ type: 'string', enum: values });
const binary = { type: 'boolean' };
const content = (schema) => ({ 'application/json': { schema } });
const jsonResponse = (description, schema) => ({ description, content: content(schema) });
const instantInput = {
  type: 'string',
  pattern: '^\\d{4}-\\d{2}-\\d{2}(?:T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{3})?Z)?$',
  description: 'UTC date or UTC timestamp ending in Z, with milliseconds optional. A date means midnight UTC.'
};
const unitCostRate = nullable(object({quantity:{type:'string',pattern:'^(?:0|[1-9]\\d*)$'},value:nullable(decimal)}));

const neonComputeUsd = {amount:decimal,currency:literal('USD')};
const neonComputeQuote = object({
  method:literal('neon_compute_public_list_price'),start:date,end:date,periodStart:utc,periodEnd:nullable(utc),
  plan:choices('launch','scale'),observedAt:utc,
  rate:object({...neonComputeUsd,effectiveDate:date,sourceUrl:{type:'string',format:'uri'}}),
  total:object({projectCount:integers(1,50),cuSeconds:decimal,estimatedCost:object(neonComputeUsd)}),
  projects:{...array(object({id:text,cuSeconds:decimal,estimatedCost:object(neonComputeUsd)})),maxItems:50},
  daily:{...array(object({date,cuSeconds:decimal,estimatedCost:object(neonComputeUsd)})),maxItems:31}
});

const neonCycleUsd = object(neonComputeUsd);
const neonStorageComponent = object({
  meter:choices(...neonPaidStorageMeters),rate:decimal,
  reported:integers(0,1550),expected:integers(1,1550),
  observedByteMonths:nullable(decimal),estimatedCost:nullable(neonCycleUsd)
});
const neonStorageComponents = {...array(neonStorageComponent),minItems:5,maxItems:5};
const neonPaidStorageQuote = object({
  start:date,end:date,periodStart:utc,periodEnd:nullable(utc),plan:choices('launch','scale'),observedAt:utc,
  rateCheckedOn:date,rateSourceUrl:{type:'string',format:'uri'},total:nullable(neonCycleUsd),components:neonStorageComponents,
  projects:{...array(object({id:text,components:neonStorageComponents})),maxItems:50},
  daily:{...array(object({date,components:neonStorageComponents})),maxItems:31}
});
const byteCount = {type:'string',pattern:'^(?:0|[1-9]\\d*)$'};
const neonNetworkTransferReading = object({
  observedBytes:nullable(byteCount),reported:integers(0,1550),expected:integers(0,1550),
  state:choices('ready','opening_required','incomplete','not_applicable'),
  billableBytes:nullable(byteCount),estimatedCost:nullable(neonCycleUsd)
});
const neonNetworkTransferReadings = {publicTransfer:neonNetworkTransferReading,privateTransfer:neonNetworkTransferReading};
const neonPaidTransferQuote = object({
  start:date,end:date,periodStart:utc,periodEnd:nullable(utc),plan:choices('launch','scale'),observedAt:utc,
  rateCheckedOn:date,rateSourceUrl:{type:'string',format:'uri'},publicAllowanceBytes:byteCount,
  publicRate:decimal,privateRate:nullable(decimal),total:nullable(neonCycleUsd),...neonNetworkTransferReadings,
  projects:{...array(object({id:text,...neonNetworkTransferReadings,remainingPublicAllowanceBytes:nullable(byteCount),
    publicDailyBytes:{...array(nullable(byteCount)),maxItems:31,description:'Public transfer bytes indexed by the top-level daily dates. Null denotes missing usage. Earlier stored quotes can omit this field.'}
  },['id','publicTransfer','privateTransfer','remainingPublicAllowanceBytes'])),maxItems:50},
  daily:{...array(object({date,...neonNetworkTransferReadings})),maxItems:31}
});
const neonTransferForecastMethod = literal('neon_public_transfer_trailing_seven_day_mean_v1');
const neonTransferForecastScope = {method:neonTransferForecastMethod,periodStart:utc,periodEnd:utc,observedAt:utc,sampleDays:literal(7),rate:neonCycleUsd};
const neonTransferForecastProject = {anyOf:[object({id:text,state:literal('unavailable')}),object({
  id:text,state:literal('ready'),observedBytes:byteCount,remainingAllowanceBytes:byteCount,utilizationPercent:decimal,dailyMeanBytes:decimal,
  predictedExceedDate:nullable(date),observedExceedDate:nullable(date),dateRange:object({earliest:nullable(date),latest:nullable(date)}),
  projectedOverage:neonCycleUsd,overageRange:object({low:neonCycleUsd,high:neonCycleUsd})
})]};
const neonTransferForecastReport = object({
  forecast:{anyOf:[nil,object({state:literal('unavailable'),reason:choices('unconfirmed_boundary','stale_evidence','incomplete_history','insufficient_days')}),object({
    state:literal('ready'),...neonTransferForecastScope,boundaryEvidenceAt:utc,observedStart:date,observedEnd:date,
    observedDays:integers(7,31),remainingDays:integers(1,31),allowanceBytes:byteCount,rateCheckedOn:date,
    rateSourceUrl:{type:'string',format:'uri'},projectedOverage:nullable(neonCycleUsd),
    projects:{...array(neonTransferForecastProject),maxItems:50}
  })]},
  backtest:nullable(object({
    ...neonTransferForecastScope,checkpointDate:date,
    projects:{...array(object({
      id:text,predictedExceedDate:nullable(date),actualExceedDate:nullable(date),absoluteDayError:nullable(integers(0,31)),
      predictedOverage:neonCycleUsd,actualOverage:neonCycleUsd,absoluteCostError:neonCycleUsd,
      outcome:choices('both_exceeded','both_within','missed','false_alarm')
    })),maxItems:50}
  }))
});
const neonCycleScope = {periodStart:utc,periodEnd:utc,issuedAt:utc};
const neonCycleProjection = object({
  state:literal('ready'),method:literal('neon_compute_cycle_daily_mean_v1'),
  quoteMethod:literal('neon_compute_public_list_price'),
  plan:choices('launch','scale'),rate:neonComputeQuote.properties.rate,
  projectIds:{...array(text),maxItems:50},...neonCycleScope,
  quoteObservedAt:utc,boundaryEvidenceAt:utc,observedStart:date,observedEnd:date,
  observedDays:integers(7,31),remainingDays:integers(1),
  observed:neonCycleUsd,remaining:neonCycleUsd,forecast:neonCycleUsd,
  scenarioRange:object({low:neonCycleUsd,high:neonCycleUsd})
});
const neonCycleBacktest = object({
  ...neonCycleScope,forecast:neonCycleUsd,score:nullable(object({
    ...neonCycleScope,observedAt:utc,predicted:neonCycleUsd,actual:neonCycleUsd,absoluteError:neonCycleUsd
  }))
});
const neonCycleReport = object({
  forecast:{anyOf:[neonCycleProjection,object({
    state:literal('unavailable'),
    reason:choices('unconfirmed_boundary','stale_evidence','incomplete_history','insufficient_days')
  }),nil]},
  backtest:nullable(neonCycleBacktest)
});

const neonFreeForecast = {anyOf:[
  object({state:choices('exhausted','insufficient_evidence','no_growth','outside_cycle')}),
  object({state:literal('estimated'),estimatedAt:utc,earliestAt:utc,latestAt:nullable(utc)})
]};
const neonFreeProjectReport = {anyOf:[
  object({state:literal('unavailable'),reason:choices('invalid_snapshot','stale_snapshot')}),
  object({state:literal('ready'),periodStart:utc,resetAt:utc,observedAt:utc,usedCuSeconds:decimal,
    limitCuSeconds:decimal,remainingCuSeconds:decimal,percentUsed:decimal,configuredLimitCuSeconds:nullable(decimal),
    forecast:neonFreeForecast}),nil
]};
const neonFreeCompute = object({
  plan:choices('free','other','unconfirmed'),inventoryComplete:binary,inventoryAt:nullable(utc),page:integers(1,200),
  total:integers(0),hasNext:binary,limit:literal(20),
  source:object({meter:literal('neon_project_compute_time_seconds'),quality:literal('approximate'),
    allowance:literal('published_standard_free_plan'),allowanceUrl:{type:'string',format:'uri'}}),
  rows:{...array(object({resourceId:text,name:text,report:neonFreeProjectReport,
    samples:{...array(object({observedAt:utc,usedCuSeconds:decimal})),maxItems:8}})),maxItems:20}
});

const neonStorageAmounts = {usedBytes:decimal,limitBytes:decimal,remainingBytes:decimal,percentUsed:decimal,observedAt:utc};
const neonStorageForecast = {anyOf:[
  object({state:choices('exhausted','insufficient_evidence','no_growth','beyond_horizon')}),
  object({state:literal('estimated'),estimatedAt:utc,earliestAt:utc,latestAt:nullable(utc)})
]};
const neonFreeStorage = object({
  plan:choices('free','other','unconfirmed'),inventoryComplete:binary,inventoryAt:nullable(utc),page:integers(1,200),
  total:integers(0),hasNext:binary,limit:literal(20),
  source:object({meter:literal('neon_branch_logical_size'),allowance:literal('published_standard_free_plan'),
    resets:literal(false),allowanceUrl:{type:'string',format:'uri'}}),
  organization:nullable(object({...neonStorageAmounts,projectCount:integers(1,100)})),
  rows:{...array(object({resourceId:text,name:text,
    report:nullable(object({...neonStorageAmounts,forecast:neonStorageForecast,
      branches:{...array(object({id:text,name:text,logicalBytes:decimal})),minItems:1,maxItems:100}})),
    samples:{...array(object({observedAt:utc,usedBytes:decimal})),maxItems:8}})),maxItems:20}
});

function parse(path) {
  const url = new URL(path, root);
  return ts.createSourceFile(path, readFileSync(url, 'utf8'), ts.ScriptTarget.Latest, true);
}

const dtoFiles = {
  'apps/web/src/lib/server/data.ts': ['Connection', 'Metric', 'Alert'],
  'apps/web/src/lib/server/business-unit-costs.ts': ['BusinessUnitCount', 'BusinessUnitCostSeries', 'BusinessUnitCostReport'],
  'apps/web/src/lib/server/cost-anomalies.ts': ['CostAnomalyReport'],
  'apps/web/src/lib/server/aimlapi-cost-anomalies.ts': ['AimlapiCostAnomalyReport', 'AimlapiCostAnomalySeries'],
  'apps/web/src/lib/server/aimlapi-model-anomaly-assessment.ts': ['AimlapiModelAnomalyAssessment', 'AimlapiModelAnomalyFinding'],
  'apps/web/src/lib/server/vercel-cost-anomalies.ts': ['VercelCostAnomalyReport', 'VercelCostAnomalySeries', 'VercelProductAnomalyReview'],
  'apps/web/src/lib/server/openai-cost-anomalies.ts': ['OpenAICostAnomalyReport', 'OpenAICostAnomalySeries'],
  'apps/web/src/lib/server/cloudflare-cost-anomalies.ts': ['CloudflareCostAnomalyReport', 'CloudflareCostAnomalySeries',
    'CloudflareCostAnomalyProductReport', 'CloudflareCostAnomalyZoneReport'],
  'apps/web/src/lib/server/openrouter-cost-anomalies.ts': ['OpenRouterCostAnomalyReport', 'OpenRouterCostAnomalySeries',
    'OpenRouterAnomalyGroupReport'],
  'apps/web/src/lib/server/moonshot-cost-anomalies.ts': ['MoonshotCostAnomalyReport', 'MoonshotCostAnomalySeries',
    'MoonshotProductAnomalyReview'],
  'apps/web/src/lib/server/github-personal-cost-anomalies.ts': ['GitHubPersonalCostAnomalyReport', 'GitHubPersonalCostAnomalySeries',
    'GitHubPersonalAnomalyGroupReport'],
  'apps/web/src/lib/server/forecasts.ts': ['ReportedForecastCoverage'],
  'packages/plugin-sdk/src/types.ts': ['Capability', 'MetricKind', 'Unit', 'CredentialField', 'ConnectionDefinition', 'JobDefinition', 'Manifest', 'ProviderObservation'],
  'packages/pricing/src/anomalies.ts': ['DailyCostAnomaly', 'DailyCostAnomalyThresholds'],
  'packages/pricing/src/index.ts': ['Money', 'Forecast']
};
const dtoNames = Object.values(dtoFiles).flat();
const dtoSchemas = Object.create(null);

function objectFromMembers(members) {
  const properties = {};
  const required = [];
  for (const member of members) {
    assert.ok(ts.isPropertySignature(member) && ts.isIdentifier(member.name), 'Expected a named DTO property');
    properties[member.name.text] = schemaForType(member.type);
    if (!member.questionToken) required.push(member.name.text);
  }
  return object(properties, required);
}

// Extract the plain DTO types without evaluating Worker imports or populating local databases.
function schemaForType(node) {
  if (node.kind === ts.SyntaxKind.StringKeyword) return text;
  if (node.kind === ts.SyntaxKind.NumberKeyword) return { type: 'number' };
  if (node.kind === ts.SyntaxKind.BooleanKeyword) return binary;
  if (ts.isLiteralTypeNode(node)) {
    if (node.literal.kind === ts.SyntaxKind.NullKeyword) return nil;
    if (ts.isStringLiteral(node.literal)) return literal(node.literal.text);
  }
  if (ts.isUnionTypeNode(node)) {
    const variants = node.types.map(schemaForType);
    if (variants.every((schema) => typeof schema.const === 'string')) return choices(...variants.map((schema) => schema.const));
    return { anyOf: variants };
  }
  if (ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword) return schemaForType(node.type);
  if (ts.isTypeLiteralNode(node)) return objectFromMembers(node.members);
  if (ts.isArrayTypeNode(node)) return array(schemaForType(node.elementType));
  if (ts.isTypeReferenceNode(node) && ['Array', 'ReadonlyArray'].includes(node.typeName.getText()) && node.typeArguments?.length === 1) {
    return array(schemaForType(node.typeArguments[0]));
  }
  if (ts.isTypeReferenceNode(node) && !node.typeArguments && dtoNames.includes(node.typeName.getText())) return ref(node.typeName.getText());
  throw new Error('Unsupported public DTO type ' + node.getText());
}

for (const [path, names] of Object.entries(dtoFiles)) {
  const file = parse(path);
  for (const name of names) {
    const node = file.statements.find((statement) =>
      (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) && statement.name.text === name);
    assert.ok(node, 'Missing DTO ' + name);
    if (ts.isInterfaceDeclaration(node)) assert.ok(!node.heritageClauses, 'Review inherited fields on ' + name);
    if (name === 'Unit') dtoSchemas[name] = { type: 'string', enum: [...metricUnits] };
    else if (ts.isTypeAliasDeclaration(node)) dtoSchemas[name] = schemaForType(node.type);
    else {
      // The REST metric is projected from stored observations. SDK-only evidence is internal.
      const members = name === 'ProviderObservation'
        ? node.members.filter(member => ['coverage','completeness','quality'].includes(member.name?.getText()))
        : node.members;
      dtoSchemas[name] = objectFromMembers(members);
    }
  }
}

function refine(schema, overrides) {
  for (const name of Object.keys(overrides)) assert.ok(Object.hasOwn(schema.properties, name), 'Missing public field ' + name);
  return { ...schema, properties: { ...schema.properties, ...overrides } };
}

const connection = refine(dtoSchemas.Connection, {
  lastCollectedAt: nullable(utc), createdAt: utc,
  lastError: { ...nullable(text), description: 'Stable collection error code when available.' }
});
const metric = refine(dtoSchemas.Metric, {
  kind: ref('MetricKind'), unit: ref('Unit'), value: decimal, currency: nullable(currency),
  coverage: { ...dtoSchemas.ProviderObservation.properties.coverage, description: 'Account or shared organization scope, or scope limited to the named resource.' },
  completeness: { ...dtoSchemas.ProviderObservation.properties.completeness, description: 'Whether the collector can establish completeness for this observation and its scope.' },
  quality: { ...dtoSchemas.ProviderObservation.properties.quality, description: 'Provider-reported actual, estimated or manual fixture data.' },
  reportedDate: { ...nullable({ type: 'string', format: 'date' }), description: 'Provider calendar date when the source uses a date label.' },
  observedAt: utc, periodStart: nullable(utc), periodEnd: nullable(utc), providerUpdatedAt: nullable(utc), resetAt: nullable(utc)
});
const alert = refine(dtoSchemas.Alert, {
  createdAt: utc, resolvedAt: nullable(utc),
  details: refine(dtoSchemas.Alert.properties.details, {
    currency: nullable(currency), amount: decimal, limit: decimal,
    threshold: { ...decimal, description: 'Percentage for quota events or an amount in the event currency for budget events.' },
    periodStart: nullable(utc), periodEnd: utc
  })
});
const metadata = {
  asOf: { ...utc, description: 'Server response time in UTC.' },
  nextCursor: nullable({ type: 'string', pattern: '^\\d+$', description: 'Decimal offset for the next page.' })
};
const paged = (item, meta = metadata, required) => object({ data: array(item), meta: object(meta,required) });
const observationKind = (...kinds) => ({ allOf: [ref('Metric'), { properties: { kind: choices(...kinds) } }] });
const costPoint = object({
  ...metric.properties,
  kind: literal('cost'), currency, source: literal('api'), quality: literal('actual'),
  cutoff: { ...utc, description: 'Last included instant of a closed period, or the observation time for an active or unspecified period.' }
});
const forecast = dtoSchemas.Forecast;
const forecastRowFields = {
  connectionId: text, connectionLabel: text, providerId: text, resourceId: text, metricId: text,
  sourceRef: { ...text, format: 'uri', description: 'Documented upstream report required by this forecast series.' }, currency,
  coverage: metric.properties.coverage,
  ...forecast.properties,
  observedDays: { ...integers(0, 31), description: 'Distinct comparable reporting days with a recorded reading.' },
  scenarioRange: { ...forecast.properties.scenarioRange, description: 'Monthly totals at the observed minimum and maximum daily cost rates for the remaining days.' },
  backtest: { ...nullable(object({ scoredDays: integers(1, 28), meanAbsoluteError: ref('Money') })),
    description: 'Mean absolute error of one-day forecasts. AI/ML API, Anthropic, Cloudflare, GitHub, OCI, OpenAI, OpenRouter, Moonshot and Vercel compare predictions saved before the target reporting day closed with the latest comparable amount for the same reporting scope.' },
  reason: { ...choices(...forecast.properties.reason.enum, 'stale_history', 'adjustments_present'),
    description: 'OpenRouter and Vercel return adjustments_present with a null forecast when an eligible reporting day has a negative total.' },
  observedThrough: { ...date, description: 'End-exclusive reporting date of the last eligible observed day. Earlier days can still have gaps.' },
  lastObservedAt: { ...utc, description: 'Latest observation time among the selected readings.' },
  method: choices('utc_daily_usage_run_rate', 'utc_daily_reported_cost_run_rate', 'utc_daily_metered_cost_run_rate',
    'shanghai_daily_reported_cost_run_rate', 'pacific_daily_billed_cost_run_rate'),
  fixedCosts: { ...nullable(object({
    billed:nullable(ref('Money')), scheduled:nullable(ref('Money')), unresolved:nullable(integers(0)),
    monthEndTotal:nullable(ref('Money')), scenarioRange:forecast.properties.scenarioRange,
    recordedInvoiceBilled:{ ...ref('Money'), description: 'Optional original-currency subset of billed fixed costs recorded from a Cloudflare invoice.' }
  },['billed','scheduled','unresolved','monthEndTotal','scenarioRange'])),
    description: 'Contract amounts for eligible Anthropic usage, Cloudflare metered usage and AI/ML API posted model cost forecasts.' }
};
const forecastRow = object({
  ...forecastRowFields,
  reportingPeriod: {
    oneOf: [ref('MoonshotForecastPeriod'), ref('VercelForecastPeriod')],
    description: 'Present on Moonshot and Vercel rows. The response metadata supplies the UTC period for other rows.'
  }
}, Object.keys(forecastRowFields));
const reportedForecastCoverage = maturity => refine(dtoSchemas.ReportedForecastCoverage, {
  expectedThrough: { ...nullable(date), description: `End-exclusive UTC date of the expected mature range in the current month. ${maturity} Null when there is no selected report scope or no mature day this month.` },
  unavailableCurrencies: { ...array(currency), maxItems: 512, description: 'Recorded currencies with no eligible daily amount in the mature range.' }
});
const utcMonthEndBacktest = object({
  reportingPeriod: object({timeZone:literal('UTC'),periodStart:date,periodEnd:date}),
  forecastDate: { ...date, description: 'UTC reporting date with seven dates remaining in the selected month.' },
  issuedAt: { ...utc, description: 'UTC time when the eligible prediction was saved.' },
  remainingDays: literal(7),
  forecast: { ...ref('Money'), description: 'Saved month-end estimate in the source currency.' },
  actual: { ...ref('Money'), description: 'Verified closed-month total for the same reporting scope and source currency.' },
  absoluteError: { ...ref('Money'), description: 'Absolute difference between the saved estimate and verified total.' }
});
const utcBacktestField = (maxItems) => ({
  ...array(ref('UtcMonthEndBacktest')),maxItems,
  description:'Prior closed UTC month comparisons for original currencies with complete verified evidence at the seven-date horizon.'
});
const cloudflareForecastFields = {
  ...reportedForecastCoverage('The previous UTC day becomes expected at 06:00 UTC or earlier when a dated daily receipt is already saved.').properties,
  unavailableCurrencies: { ...array(currency), description: 'Recorded currencies with no eligible daily amount in the mature range.' },
  misalignedCurrencies: { ...array(currency), description: 'Recorded currencies with a billing-period start different from the UTC month start. Sorted by currency code.' }
};
const cloudflareForecastCoverage = object({
  ...cloudflareForecastFields,lastMonthBacktests:utcBacktestField(256),
  subscriptionScopeUnavailableCurrencies:{ ...array(currency),
    description: 'Original currencies with unconfirmed subscription coverage or a changing subscription set in the reporting month.' }
},Object.keys(cloudflareForecastFields));
const cloudflareNativeCycleBacktest = object({
  periodStart:utc,periodEnd:utc,issuedAt:utc,requiresClosingReview:binary,
  rows:{...array(object({currency,forecast:ref('Money'),actual:nullable(ref('Money')),absoluteError:nullable(ref('Money')),
    actualAsOf:{...nullable(utc),description:'Latest included observation time for the actual in this currency.'}})),maxItems:16}
});
const cloudflareNativeCycleForecast = object({
  state:choices('not_covered','no_subscription','unconfirmed_period','different_periods','ready','waiting_for_history'),
  connection:object({id:text,label:text}),checkedAt:utc,periodStart:utc,periodEnd:utc,expectedThrough:utc,
  subscriptionCount:integers(1,3),backtest:ref('CloudflareNativeCycleBacktest'),
  rows:array(object({
    currency,observedDays:integers(0,35),observed:nullable(ref('Money')),forecast:nullable(ref('Money')),
    scenarioRange:nullable(object({low:ref('Money'),high:ref('Money')})),
    reason:choices('projected','insufficient_days','incomplete_history','adjustments_present','subscription_unconfirmed')
  }))
},['state','connection','checkedAt','rows']);
const githubForecastFields = {
  ...reportedForecastCoverage('The expected range includes every completed UTC date, through yesterday.').properties,
  unavailableCurrencies:{...array(literal('USD')),maxItems:1}
};
const githubForecastCoverage=object({
  ...githubForecastFields,lastMonthBacktests:utcBacktestField(1)
},Object.keys(githubForecastFields));
const delayedForecastCoverage = maturity => {
  const schema=reportedForecastCoverage(maturity);
  return object({...schema.properties,lastMonthBacktests:utcBacktestField(256)},schema.required);
};
const anthropicForecastFields = {
  ...reportedForecastCoverage('The expected range includes every closed UTC date. A recent day can remain missing until a covering Analytics export arrives.').properties,
  unavailableCurrencies:{...array(literal('USD')),maxItems:1}
};
const anthropicForecastCoverage=object({
  ...anthropicForecastFields,lastMonthBacktests:utcBacktestField(1)
},Object.keys(anthropicForecastFields));
const aimlapiForecastFields = {
  ...reportedForecastCoverage('The expected range includes every completed UTC posting date from the first of the month through yesterday.').properties,
  unavailableCurrencies: { ...array(literal('USD')), maxItems: 1 },
  missingDates: { ...array(date), maxItems: 30,
    description: 'Expected UTC posting dates without a verified same-payer model charge amount, in ascending order.' }
};
const aimlapiForecastCoverage = object({
  ...aimlapiForecastFields,lastMonthBacktests:utcBacktestField(1)
},Object.keys(aimlapiForecastFields));
const openrouterForecastFields = {
  ...reportedForecastCoverage('The expected range includes every completed UTC date from the first of the month through yesterday.').properties,
  unavailableCurrencies: { ...array(literal('USD')), maxItems: 1 },
  missingDates: { ...array(date), maxItems: 30,
    description: 'Expected UTC dates without a verified matching Activity amount, in ascending order.' },
  adjustmentDates: { ...array(date), maxItems: 30,
    description: 'Expected UTC dates with a verified negative Activity amount, in ascending order. Any such date withholds the forecast.' }
};
const openrouterForecastCoverage = object({
  ...openrouterForecastFields,lastMonthBacktests:utcBacktestField(1)
},Object.keys(openrouterForecastFields));
const moonshotForecastPeriod = object({
  timeZone: literal('Asia/Shanghai'),
  periodStart:{...date,description:'Inclusive start of the Shanghai calendar month.'},
  periodEnd:{...date,description:'Exclusive end of the Shanghai calendar month.'}
});
const moonshotMonthEndBacktest = object({
  ...utcMonthEndBacktest.properties,
  reportingPeriod:ref('MoonshotForecastPeriod'),
  forecastDate:{...date,description:'Shanghai reporting date with seven dates remaining in the selected month.'}
});
const moonshotForecastFields = {
  ...dtoSchemas.ReportedForecastCoverage.properties,
  expectedThrough:{...nullable(date),description:'End-exclusive date of the expected Shanghai reporting days. Each bill is ready at 07:00 the following day.'},
  unavailableCurrencies:{...array(currency),maxItems:1},
  reportingPeriod:ref('MoonshotForecastPeriod')
};
const moonshotForecastCoverage = object({
  ...moonshotForecastFields,
  lastMonthBacktests:{...array(ref('MoonshotMonthEndBacktest')),maxItems:1,
    description:'Prior Shanghai month comparison at the seven-date horizon for one verified regional payer and source currency.'}
},Object.keys(moonshotForecastFields));
const vercelForecastPeriod = object({
  timeZone: literal('America/Los_Angeles'),
  periodStart: { ...date, description: 'Inclusive start of the Pacific calendar month.' },
  periodEnd: { ...date, description: 'Exclusive end of the Pacific calendar month.' }
});
const vercelMonthEndBacktest = object({
  reportingPeriod: ref('VercelForecastPeriod'),
  forecastDate: { ...date, description: 'Pacific reporting date on which the prediction was saved.' },
  issuedAt: { ...utc, description: 'UTC time when the prediction was saved.' },
  remainingDays: literal(7),
  forecast: { ...ref('Money'), description: 'Saved USD month-end BilledCost estimate.' },
  actual: { ...ref('Money'), description: 'Verified USD sum of the closed month, including signed adjustments.' },
  absoluteError: { ...ref('Money'), description: 'Absolute difference between the saved estimate and the verified total in USD.' }
});
const vercelForecastCoverage = object({
  ...dtoSchemas.ReportedForecastCoverage.properties,
  expectedThrough: { ...nullable(date),
    description: 'End-exclusive Pacific date of the expected range, including every closed day in the current Pacific month. Null when there is no selected scope or closed day.' },
  unavailableCurrencies: { ...array(literal('USD')), maxItems: 1 },
  reportingPeriod: ref('VercelForecastPeriod'),
  missingDates: { ...array(date), maxItems: 30,
    description: 'Expected Pacific dates without verified FOCUS BilledCost, in ascending order.' },
  adjustmentDates: { ...array(date), maxItems: 30,
    description: 'Expected Pacific dates with a verified negative daily FOCUS BilledCost total, in ascending order. Any such date withholds the forecast.' },
  lastMonthBacktest: { ...nullable(ref('VercelMonthEndBacktest')),
    description: 'Previous closed Pacific month error at the seven-reporting-day horizon. Null when a saved forecast and complete verified actuals are unavailable for the same payer.' }
});
const fixedCostReport = object({
  periodStart:date, periodEnd:date, truncated:binary,
  rows:{...array(object({
    contractId:{...text,format:'uuid'}, contractName:text, connectionId:nullable(text), projectId:nullable(text),renewalOn:date,
    quoted:ref('Money'),payable:nullable(ref('Money')),billed:nullable(ref('Money')),state:choices(...fixedCostStates),
    recordedInvoice:literal(true)
  },['contractId','contractName','connectionId','projectId','renewalOn','quoted','payable','billed','state'])),maxItems:1250},
  totals:array(object({currency,billed:ref('Money'),scheduled:ref('Money'),unresolved:integers(0),recordedInvoiceBilled:ref('Money')},
    ['currency','billed','scheduled','unresolved']))
});
const resourceForecastRow = {
  connectionId:text, connectionLabel:text, metricId:text, sourceRef:{...text,format:'uri'},
  observedDays:integers(0,7),
  scenarioRange:nullable(object({earliestAt:nullable(utc),latestAt:nullable(utc)}))
};
const publicAllowanceRules = [...allowanceForecastRules, ...cloudflareWorkersAllowanceForecastRules];
const allowanceForecastFields = {
  ...resourceForecastRow,
  providerId:choices(...new Set(publicAllowanceRules.map(rule => rule.providerId))),
  metricId:choices(...publicAllowanceRules.map(rule => rule.metricId)),
  sourceRef:{...choices(...new Set(publicAllowanceRules.map(rule => rule.sourceRef))),format:'uri'},
  scopeId:{...text,description:'The literal account or a Reach order identifier such as reach-order/31.'},
  scopeLabel:{...nullable(text),description:'Saved resource name when available. Null for accounts and unnamed resources.'},
  unit:choices(...new Set(publicAllowanceRules.map(rule => rule.unit))),
  method:literal('daily_cumulative_usage_rate'),
  reason:choices(...allowanceForecastReasons), used:decimal, limit:decimal,
  observedAt:{...utc,description:'When the provider evidence was read.'}, windowStart:utc, resetAt:utc,
  sampleStart:nullable(utc), dailyUsage:nullable(decimal), projectedLimitAt:nullable(utc),
  backtest:nullable(object({scoredDays:integers(1,5),meanAbsoluteError:decimal})),
  projectedOverageCost:{...nullable(object({
    amount:decimal, currency:literal('USD'),
    unitPrice:{...decimal,description:'Published USD rate for one native unit.'},
    priceSource:{...choices(...new Set(cloudflareWorkersAllowanceForecastRules.map(rule=>rule.priceSource))),format:'uri'}
  })),description:'Workers Standard, D1 and KV operation overages for the Cloudflare Workers Paid cycle at supported published USD rates.'}
};
const allowanceForecastRow = object({
  ...allowanceForecastFields,
  usageThrough:{...utc,description:'Exclusive end of covered Cloudflare usage when known.'}
}, Object.keys(allowanceForecastFields));
const balanceForecastFields = {
  ...resourceForecastRow,
  providerId:choices('matmul_cloud','moonshot','openrouter','aimlapi'), resourceId:literal('account'),
  metricId:choices('matmul_cloud.credit_balance','moonshot.admin_available_balance','openrouter.remaining_credits','aimlapi.wallet_balance'),
  currency:choices('USD','CNY'),
  method:choices('posted_usage_no_funding','daily_bill_usage_no_funding','daily_credit_usage_no_funding'),
  reason:choices(...balanceForecastReasons), balance:nullable(ref('Money')), observedAt:nullable(utc),
  sampleTimeZone:{...choices('UTC','Asia/Shanghai'),description:'Provider time zone for the sample and backtest dates.'},
  sampleStart:{...nullable(date),description:'Inclusive sample date in sampleTimeZone.'},
  sampleEnd:{...nullable(date),description:'Exclusive sample date in sampleTimeZone.'},
  averageDailyDebit:nullable(ref('Money')), exhaustionAt:nullable(utc),
  backtest:nullable(object({date,absoluteError:ref('Money')}))
};
const balanceForecastRow = {
  ...object({
    ...balanceForecastFields,
    autoTopUpEnabled:{...binary,description:'AI/ML API automatic top-up setting from the same detailed wallet snapshot when reported.'}
  },Object.keys(balanceForecastFields)),
  oneOf:[
    { properties:{
      providerId:literal('aimlapi'),metricId:literal('aimlapi.wallet_balance'),currency:literal('USD'),
      method:literal('posted_usage_no_funding'),sampleTimeZone:literal('UTC')
    } },
    { properties:{
      providerId:literal('matmul_cloud'), metricId:literal('matmul_cloud.credit_balance'), currency:literal('USD'),
      method:literal('posted_usage_no_funding'), sampleTimeZone:literal('UTC')
    } },
    { properties:{
      providerId:literal('moonshot'), metricId:literal('moonshot.admin_available_balance'),
      currency:choices('USD','CNY'), method:literal('daily_bill_usage_no_funding'), sampleTimeZone:literal('Asia/Shanghai')
    } },
    { properties:{
      providerId:literal('openrouter'), metricId:literal('openrouter.remaining_credits'), currency:literal('USD'),
      method:literal('daily_credit_usage_no_funding'), sampleTimeZone:literal('UTC')
    } }
  ]
};
const dailyCostAnomaly = dtoSchemas.DailyCostAnomaly;
const dailyCostAnomalyThresholds = refine(dtoSchemas.DailyCostAnomalyThresholds, {
  minimumAbsoluteIncrease: {
    ...decimal, pattern: '^\\d{1,9}(?:\\.\\d{1,6})?$', description: 'Minimum increase in the assessment currency.'
  },
  minimumRelativeIncreaseBps: integers(0,100000)
});
const dailyCostAnomalySchema = refine(dailyCostAnomaly, {
  date, currency, observed: nullable(decimal), expected: nullable(decimal), delta: nullable(decimal), mad: nullable(decimal),
  baseline: refine(dailyCostAnomaly.properties.baseline, {
    start: { ...date, description: 'Inclusive start date in the provider reporting calendar.' },
    end: { ...date, description: 'Exclusive end date in the provider reporting calendar.' }, usableDays: integers(0, 28)
  }),
  evidence: { ...dailyCostAnomaly.properties.evidence, maxItems: 3,
    items: refine(dailyCostAnomaly.properties.evidence.items, { date, amount: decimal }) }
});
const anthropicCostAnomalyReport = { oneOf: dtoSchemas.CostAnomalyReport.anyOf.map(variant => {
  const { properties, required } = refine(variant, { date });
  return object({ provider: literal('anthropic'), ...properties }, ['provider', ...required]);
}) };
const ociCostAnomalyDimension = object({
  present: integers(0, 2500), comparable: integers(0, 2500), anomalous: integers(0, 2500),
  findings: { ...array(object({ id: text, label: text, assessment: ref('DailyCostAnomaly') })), maxItems: 5 }
});
const ociCostAnomalyReport = object({
  provider: literal('oci'), date,
  state: choices('no_connection', 'ambiguous_scope', 'too_many', 'unavailable', 'assessed'),
  connection: nullable(object({ id: text, label: text })),
  series: { ...array(object({
    assessment: ref('DailyCostAnomaly'),
    details: object({ state: choices('ready', 'unavailable', 'too_many'),
      services: ref('OciCostAnomalyDimension'), resources: ref('OciCostAnomalyDimension') })
  })), maxItems: 16 }
});
const cloudflareCostAnomalyProducts = dtoSchemas.CloudflareCostAnomalyProductReport;
const cloudflareCostAnomalyProductReport = refine(cloudflareCostAnomalyProducts, {
  present: integers(0, 8), comparable: integers(0, 8), anomalous: integers(0, 8),
  findings: { ...cloudflareCostAnomalyProducts.properties.findings, maxItems: 5 }
});
const cloudflareCostAnomalyZones = dtoSchemas.CloudflareCostAnomalyZoneReport;
const cloudflareCostAnomalyZoneReport = refine(cloudflareCostAnomalyZones, {
  present: integers(0, 64), comparable: integers(0, 64), anomalous: integers(0, 64),
  findings: { ...cloudflareCostAnomalyZones.properties.findings, maxItems: 5,
    items:refine(cloudflareCostAnomalyZones.properties.findings.items, {
      id: {...text, pattern:'^zone/[0-9a-f]{32}$'}, assessment:ref('DailyCostAnomaly')
    }) }
});
const cloudflareCostAnomaly = dtoSchemas.CloudflareCostAnomalyReport;
const cloudflareCostAnomalySeries = refine(dtoSchemas.CloudflareCostAnomalySeries, {
  receiptState: { ...dtoSchemas.CloudflareCostAnomalySeries.properties.receiptState,
    description: 'Anomaly eligibility of the candidate currency receipt. An unverified receipt lacks line-level adjustment evidence. Check assessment for the result and baseline availability.' },
  billingPeriodStart: { ...nullable(utc), description: 'Start of the billing cycle for the candidate currency reading.' },
  observedAt: { ...nullable(utc), description: 'When FinOpsDeck received the candidate reading.' },
  zones: ref('CloudflareCostAnomalyZoneReport')
});
const cloudflareCostAnomalyReport = refine(cloudflareCostAnomaly, {
  date, sourceRef: { ...text, format: 'uri' },
  series: { ...cloudflareCostAnomaly.properties.series, maxItems: 16 }
});
const openRouterGroups = dtoSchemas.OpenRouterAnomalyGroupReport;
const openRouterAnomalyGroupReport = refine(openRouterGroups, {
  present: integers(0, 32), comparable: integers(0, 32), anomalous: integers(0, 32),
  findings: { ...openRouterGroups.properties.findings, maxItems: 5 }
});
const openRouterCostAnomalySeries = refine(dtoSchemas.OpenRouterCostAnomalySeries, {
  observedAt: { ...nullable(utc), description: 'When FinOpsDeck received the candidate Activity evidence, when available.' }
});
const openRouterCostAnomaly = dtoSchemas.OpenRouterCostAnomalyReport;
const openRouterCostAnomalyReport = refine(openRouterCostAnomaly, {
  date, sourceRef: { ...text, format: 'uri' },
  series: { ...openRouterCostAnomaly.properties.series, maxItems: 1, description: 'One USD credit usage series for the selected connection.' }
});
const moonshotSeries = dtoSchemas.MoonshotCostAnomalySeries;
const moonshotAnomalyProducts = dtoSchemas.MoonshotProductAnomalyReview;
const moonshotProductAnomalyReview = refine(moonshotAnomalyProducts, {
  sourceRef: { ...text, format: 'uri' },
  usableDays: { ...integers(0,28), description: 'Prior Shanghai dates with a reconciled organization product partition.' },
  present: integers(0,128), comparable: integers(0,128), anomalous: integers(0,128),
  findings: { ...moonshotAnomalyProducts.properties.findings, maxItems: 5,
    items: refine(moonshotAnomalyProducts.properties.findings.items, {
      id: { ...text, pattern: '^product/[^/]+/[^/]+/[^/]+$' }
    }) }
});
const moonshotCostAnomalySeries = refine(moonshotSeries, {
  observedAt: { ...nullable(utc), description: 'Time of the saved candidate evidence, when available.' },
  assessment: { ...ref('DailyCostAnomaly'), properties: { currency: choices('USD', 'CNY') } },
  readings: { ...moonshotSeries.properties.readings, maxItems: 29,
    description: 'Verified daily amounts in the assessment currency, ordered by ascending Shanghai billing date. Covers the preceding 28 days and the candidate when available. Gaps are omitted.',
    items: refine(moonshotSeries.properties.readings.items, {
      date, amount: { ...decimal, pattern: '^(?:0|[1-9]\\d*)(?:\\.\\d{1,5})?$' }, observedAt: utc
    })
  }
});
const moonshotCostAnomaly = dtoSchemas.MoonshotCostAnomalyReport;
const moonshotCostAnomalyReport = refine(moonshotCostAnomaly, {
  date,
  sourceRef: { ...nullable({ ...text, format: 'uri' }), description: 'Regional daily bills documentation for the verified payer and currency.' },
  series: { ...moonshotCostAnomaly.properties.series, maxItems: 1, description: 'One native-currency series for the selected organization connection when its scope and currency are verified.' }
});
const githubGroups = dtoSchemas.GitHubPersonalAnomalyGroupReport;
const githubPersonalAnomalyGroupReport = refine(githubGroups, {
  present: integers(0, 32), comparable: integers(0, 32), anomalous: integers(0, 32),
  findings: { ...githubGroups.properties.findings, maxItems: 5 }
});
const githubSeries = dtoSchemas.GitHubPersonalCostAnomalySeries;
const githubPersonalCostAnomalySeries = refine(githubSeries, {
  observedAt: { ...nullable(utc), description: 'Time of the saved candidate evidence, when available.' },
  assessment: { ...ref('DailyCostAnomaly'), properties: { currency: literal('USD') } },
  readings: { ...githubSeries.properties.readings, maxItems: 29,
    description: 'Verified net metered amounts for the selected connection, including explicit zero and signed adjustments, in chronological UTC date order. Gaps are omitted.',
    items: refine(githubSeries.properties.readings.items,{date,amount:{ ...decimal, maxLength:228 },observedAt:utc})
  }
});
const githubPersonalCostAnomaly = dtoSchemas.GitHubPersonalCostAnomalyReport;
const githubPersonalCostAnomalyReport = refine(githubPersonalCostAnomaly, {
  date,
  sourceRef: { ...text, format: 'uri', description: 'GitHub usage summary documentation for the personal or organization billing scope when selected.' },
  series: { ...githubPersonalCostAnomaly.properties.series, maxItems: 1,
    description: 'One USD net metered series for the selected verified personal account or GitHub App organization. Product findings require saved matching receipts from that connection.' }
});
const openAISeries = dtoSchemas.OpenAICostAnomalySeries;
const openAICostAnomalySeries = refine(openAISeries, {
  observedAt: { ...nullable(utc), description: 'Time of the latest eligible or early report for the selected date and currency.' },
  readings: { ...openAISeries.properties.readings, maxItems: 29,
    description: 'Daily organization costs saved at least 24 hours after each UTC day ended, including signed adjustments.',
    items: refine(openAISeries.properties.readings.items, {date,amount:{...decimal,maxLength:228},observedAt:utc}) }
});
const openAIReview = dtoSchemas.OpenAICostAnomalyReport;
const openAICostAnomalyReport = refine(openAIReview, {
  date, sourceRef: { ...text, format:'uri' },
  series: { ...openAIReview.properties.series, maxItems:16,
    description: 'One report per original currency. The basis is provider-reported organization cost.' }
});
const vercelProductAnomaly = dtoSchemas.VercelProductAnomalyReview;
const vercelProductAnomalyReview = refine(vercelProductAnomaly, {
  usableDays: integers(0, 28), present: integers(0, 128), comparable: integers(0, 128), anomalous: integers(0, 128),
  findings: { ...vercelProductAnomaly.properties.findings, maxItems: 5,
    description: 'Up to five anomalous products in descending exact USD increase.',
    items: refine(vercelProductAnomaly.properties.findings.items, {
      id: { ...text, pattern:'^sku/.+$', maxLength:2308 }, label: { ...text, maxLength:256 },
      assessment: { ...ref('DailyCostAnomaly'), properties: { currency: literal('USD') } }
    }) }
});
const vercelSeries = dtoSchemas.VercelCostAnomalySeries;
const vercelCostAnomalySeries = refine(vercelSeries, {
  products: { ...ref('VercelProductAnomalyReview'), description:
    'Independent SKU analysis from corroborated usage-only Pacific dates. Missing product partitions do not become baseline zero.' },
  reportedAmount: { ...nullable({...decimal,maxLength:128}), description: 'Native USD BilledCost of the verified candidate, including amounts excluded from assessment.' },
  observedAt: nullable(utc),
  assessment: { ...ref('DailyCostAnomaly'), properties: { currency: literal('USD') } },
  readings: { ...vercelSeries.properties.readings, maxItems: 29,
    description: 'Comparable usage-only USD BilledCost in ascending Pacific date order, including explicit zero. Excluded dates are omitted.',
    items: refine(vercelSeries.properties.readings.items, {date,amount:{...decimal,maxLength:128},observedAt:utc}) }
});
const vercelCostAnomalyReport = refine(dtoSchemas.VercelCostAnomalyReport, {
  date, sourceRef: { ...text, format:'uri' },
  series: { ...dtoSchemas.VercelCostAnomalyReport.properties.series, maxItems:1 }
});
const aimlapiModelAnomaly = dtoSchemas.AimlapiModelAnomalyAssessment;
const aimlapiModelAnomalyAssessment = {
  ...aimlapiModelAnomaly,
  description: 'Independent model-level review of matching saved USD charges. The report can retain a valid account assessment with unavailable or limited model evidence.',
  anyOf: aimlapiModelAnomaly.anyOf.map(variant => variant.properties.state.const === 'ready' ? refine(variant, {
    present: integers(0, 32), comparable: integers(0, 32), anomalous: integers(0, 32),
    findings: { ...variant.properties.findings, maxItems: 5,
      description: 'Up to five anomalous models in descending exact USD increase.' }
  }) : variant)
};
const aimlapiModelAnomalyFinding = refine(dtoSchemas.AimlapiModelAnomalyFinding, {
  id: { ...text, pattern: '^model/[A-Za-z0-9_.%+-]+$', maxLength: 606 },
  label: { ...text, maxLength: 200 },
  assessment: { ...ref('DailyCostAnomaly'), properties: { currency: literal('USD') } }
});
const aimlapiCostAnomalySeries = refine(dtoSchemas.AimlapiCostAnomalySeries, {
  receiptState: { ...dtoSchemas.AimlapiCostAnomalySeries.properties.receiptState,
    description: 'Comparable means verified posted model charges. Missing means no dated evidence for the selected payer. Unverified means the account or the dated evidence could not be confirmed.' },
  observedAt: { ...nullable(utc), description: 'When FinOpsDeck received the verified candidate model charge amount.' },
  assessment: { ...ref('DailyCostAnomaly'), properties: { currency: literal('USD') } }
});
const aimlapiCostAnomalyReport = refine(dtoSchemas.AimlapiCostAnomalyReport, {
  date, sourceRef: { ...text, format: 'uri' },
  series: { ...dtoSchemas.AimlapiCostAnomalyReport.properties.series, maxItems: 1 }
});
const costAnomalyReport = { oneOf: [ref('OciCostAnomalyReport'), ref('AnthropicCostAnomalyReport'),
  ref('CloudflareCostAnomalyReport'), ref('OpenRouterCostAnomalyReport'), ref('MoonshotCostAnomalyReport'),
  ref('GitHubPersonalCostAnomalyReport'), ref('OpenAICostAnomalyReport'), ref('VercelCostAnomalyReport'), ref('AimlapiCostAnomalyReport')] };
const uuid = { ...text,format:'uuid' };
const businessUnitCount=refine(dtoSchemas.BusinessUnitCount,{
  id:uuid,connectionId:uuid,projectId:nullable(uuid),revision:uuid,from:date,to:date,updatedAt:utc,
  quantity:{...text,pattern:'^(?:0|[1-9][0-9]{0,29})$'}
});
const businessSeriesSource=dtoSchemas.BusinessUnitCostSeries;
const businessCostSeries=refine(businessSeriesSource,{
  currency,total:nullable(decimal),perUnit:nullable(decimal),missingCostDays:integers(0,31),missingAllocationDays:integers(0,31),
  readings:{...businessSeriesSource.properties.readings,maxItems:31,
    items:refine(businessSeriesSource.properties.readings.items,{date,amount:decimal,observedAt:utc})}
});
const businessCostSource=dtoSchemas.BusinessUnitCostReport;
const businessCostReport=refine(businessCostSource,{
  days:integers(1,31),sourceRef:{...text,format:'uri'},series:{...businessCostSource.properties.series,maxItems:16}
});
const costChangeProvider = choices(...costChangeProviders);
const costChangePeriod = choices(...costChangePeriods);
const costChangeWindow = object({
  start: { ...date, description: 'Inclusive reporting-calendar start date.' },
  end: { ...date, description: 'Exclusive reporting-calendar end date.' }
});
const costChangeAmounts = {
  current: decimal, previous: decimal,
  delta: { ...decimal, description: 'Current amount minus previous amount.' }
};
const costChangeBreakdown = object({
  items: array(object({ id: text, label: text, ...costChangeAmounts })),
  residual: { ...object(costChangeAmounts), description: 'Remainder after subtracting the listed contributions.' }
});
const costChangeComparisonFields = {
  currency, ...costChangeAmounts, projects: ref('CostChangeBreakdown'),
  services: {
    ...ref('CostChangeBreakdown'),
    description: 'OpenRouter lists inference providers as provider/<encodeURIComponent(provider_name)> when daily provider evidence is complete. Vercel lists billing products as sku/<encodeURIComponent(SkuId)> when matching product evidence is complete. Moonshot lists Kimi products by encoded product type, business type and product from reconciled Shanghai-day amounts.'
  }, resources: {
    ...ref('CostChangeBreakdown'),
    description: 'Cloudflare lists verified billing zones as zone/<lowercase 32-hex zone ID> when daily zone evidence is complete. Charges without a verified zone remain in the signed residual. OpenRouter lists model versions as model/<encodeURIComponent(model_permaslug)> when daily model evidence is complete. AI/ML API lists model charges as model/<encodeURIComponent(model name)> for complete saved model detail. Its signed residual then covers charges without a verified model.'
  }
};
const driverQuantity = {type:'string',pattern:'^(?:0|[1-9]\\d*)$'};
const driverQuantities = {previousQuantity:driverQuantity,currentQuantity:driverQuantity};
const openRouterSpendUnitDrivers = {oneOf:[
  object({state:literal('missing_quantity')}),
  object({state:literal('zero_quantity'),...driverQuantities}),
  object({state:literal('ready'),...driverQuantities,previousUnitCost:decimal,currentUnitCost:decimal,
    volumeEffect:decimal,unitCostEffect:decimal,residual:decimal})
]};
const githubSpendEffects = {
  volumeEffect:nullable(decimal),rateEffect:nullable(decimal),discountEffect:nullable(decimal),residual:decimal
};
const githubSkuSpendDrivers = object({
  product:text,sku:text,unit:text,...costChangeAmounts,...githubSpendEffects,
  previousQuantity:nullable(decimal),currentQuantity:nullable(decimal),
  previousRate:nullable(decimal),currentRate:nullable(decimal)
});
const vercelDriverEffects = {volumeEffect:decimal,unitCostEffect:decimal,commitmentEffect:decimal,residual:decimal};
const vercelDriverItem = object({
  id:{...text,pattern:'^sku/.+$'},label:text,unit:text,previousQuantity:decimal,currentQuantity:decimal,delta:decimal,
  previousAverageEffectiveCost:decimal,currentAverageEffectiveCost:decimal,...vercelDriverEffects
});
const costChangeComparison = object({
  ...costChangeComparisonFields,
  moonshotProductCoverage:{
    ...choices('complete','unavailable','too_many'),
    description:'Optional for Moonshot. Complete means the saved Kimi product charges and each funding split reconcile to every compared Shanghai daily bill in the original currency. A complete result can have no named products when all days explicitly reported zero. Unavailable means missing or inconsistent detail, and too many indicates a bounded query or response limit.'
  },
  vercelProductCoverage: {
    ...choices('complete','unavailable','too_many'),
    description:'Optional for Vercel. Complete means exact billed product amounts in services reconcile to every compared Pacific day. Historical captures without product proof leave coverage unavailable.'
  },
  vercelSpendDrivers: {
    description:'Optional Vercel USD effects based on reconciled FOCUS consumption, EffectiveCost and BilledCost in the matched Pacific-day receipts. Volume, average effective unit cost, commitment coverage and the signed residual add to the native billed delta. Summary amounts use the displayed products. Excluded and undisplayed changes remain in the residual.',
    oneOf:[object({state:choices('unavailable','too_many')}),object({state:literal('ready'),...vercelDriverEffects,
      comparableProducts:integers(1),excludedProducts:integers(0),items:{...array(vercelDriverItem),minItems:1,maxItems:12}})]
  },
  vercelTeamCoverage: {
    ...choices('complete','unavailable','too_many'),
    description:'Optional for Vercel. Complete requires team and explicitly unallocated amounts to reconcile on each compared Pacific day. Some organization team allocations can be estimated by Vercel.'
  },
  vercelTeams: {
    ...ref('CostChangeBreakdown'),
    description:'Vercel team contribution by stable SubAccountId. The residual is spend explicitly unallocated by Vercel. Independent of FinOpsDeck project allocations and resource attribution.'
  },
  aimlapiModelCoverage: {
    ...choices('complete', 'unavailable', 'too_many'),
    description: 'Optional for AI/ML API. Complete means verified model detail for every compared UTC day, which may contain no named models. Unavailable means daily detail is missing or unverified. Too many means a report limit withheld detail. When coverage is unavailable or too many, resources has no items and its residual carries the account totals because model attribution could not be reported.'
  },
  aimlapiProjectCoverage: {
    ...choices('complete', 'unavailable', 'too_many'),
    description: 'Optional for AI/ML API. Complete means the saved project allocations in effect at the close of each UTC posting day were evaluated. Unavailable means allocation detail could not be verified. Too many means a report limit withheld detail. Project residuals represent unassigned cost only when coverage is complete.'
  },
  cloudflareZoneCoverage: {
    ...choices('complete', 'unavailable', 'too_many'),
    description: 'Only present for Cloudflare comparisons. Complete means every compared day has reconciled zone evidence and can include an empty item list. Unavailable means zone evidence is missing or unverified. Too many means a report limit withheld the detail.'
  },
  githubSpendDrivers: {
    description: 'Optional GitHub USD quantity, applied rate and discount effects from the matching daily billing summary receipts. Null means the reported evidence cannot support that effect. Supported effects and the signed residual add to the native net amount change. Summary amounts include all eligible SKUs, and items lists up to 12.',
    oneOf:[object({state:choices('unavailable','too_many')}),
      object({state:literal('ready'),...githubSpendEffects,skuCount:integers(1,512),
        items:{...array(githubSkuSpendDrivers),maxItems:12},more:{type:'boolean'}})]
  },
  openRouterProviderCoverage: {
    ...choices('complete', 'unavailable', 'too_many'),
    description: 'Optional for OpenRouter. Complete means every compared day has reconciled inference-provider evidence in services. Unavailable means matching daily evidence is missing or unverified. Too many means the breakdown exceeded the remaining response budget.'
  },
  openRouterModelCoverage: {
    ...choices('complete', 'unavailable', 'too_many'),
    description: 'Optional for OpenRouter. Complete means every compared day has reconciled model-version evidence in resources. Unavailable means matching daily evidence is missing or unverified. Too many means the breakdown exceeded the remaining response budget.'
  },
  openRouterProjectCoverage: {
    ...choices('complete', 'unavailable', 'too_many'),
    description: 'Optional for OpenRouter. Complete means saved allocation rules were evaluated on all compared days. When details are unavailable or exceed the budget, the account total remains comparable and the project residual indicates missing detail rather than unassigned spend.'
  },
  openRouterSpendDrivers: {
    description: 'Optional OpenRouter credit spend effects in USD from matching active receipts. Requests and tokens are alternative explanations of the same delta. Token unit costs are per 1,000 reported input and output tokens. The unit cost effect reflects a change in blended credit spend, including mix. Volume, unit cost and rounding residual add to the native delta for each ready basis.',
    oneOf:[object({state:choices('unavailable','adjustment','too_many')}),
      object({state:literal('ready'),requests:openRouterSpendUnitDrivers,tokens:openRouterSpendUnitDrivers})]
  }
}, Object.keys(costChangeComparisonFields));
const costChangeExchange = object({
  currency: { ...currency, description: 'Requested display currency.' },
  state: choices('ready', 'too_many'),
  comparisons: array({ oneOf: [
    object({ currency, state: literal('missing_rate'), missingDates: array(date) }),
    object({ currency, state: literal('ready'), ...costChangeAmounts, constantRateDelta: decimal, fxEffect: decimal,
      referenceDate: { ...date, description: 'Charge date whose eligible rate is the constant reference.' },
      rates: array(object({ date, rateDate: date, rate: decimal, source: text })) })
  ] })
});
const openAiArchiveGroupFields = { name: text, ...costChangeAmounts };
const openAiArchiveGroup = object({
  ...openAiArchiveGroupFields,
  quantityDrivers: object({
    unit: text, previousQuantity: decimal, currentQuantity: decimal,
    previousAverage: decimal, currentAverage: decimal,
    quantityEffect: decimal, averageCostEffect: decimal, residual: decimal
  })
}, Object.keys(openAiArchiveGroupFields));
const openAiArchiveSeries = { oneOf: [
  object({
    state: literal('ready'), currency, ...costChangeAmounts,
    matched: { ...integers(0), description: 'Groups with comparable amounts on every date in both windows.' },
    groups: array(openAiArchiveGroup),
    other: { ...nullable(decimal), description: 'Combined delta for comparable groups beyond the display limit, or null if all are shown.' },
    residual: { ...decimal, description: 'Delta remaining after all comparable group contributions.' }
  }),
  object({
    state: literal('incomplete'), currency,
    missingDates: array(date), changedDates: array(date)
  })
] };
const openAiArchiveSummary = object({
  id: uuidV4, from: date, to: date,
  grouping: choices('project_id', 'line_item', 'api_source', 'completion_window'),
  readAt: utc,
  matchedCount: { ...integers(1, 496), description: 'Matched day and currency partitions in the archived date range.' }
});
const costChangeOpenAiArchive = {
  description: 'Optional detail from one or two selected OpenAI cost archives. Unavailable means the selected scope or archive evidence is unusable. Different grouping means both archives are accessible and their groupings differ. Too many means a report limit withheld the detail.',
  oneOf: [
    object({
      state: literal('ready'),
      summary: { ...openAiArchiveSummary, description: 'Archive used for the current window in a pair, or for both windows with a single archive.' },
      previousSummary: { ...openAiArchiveSummary, description: 'Archive used for the previous window. Present only in ready paired reports.' },
      series: array(openAiArchiveSeries)
    }, ['state', 'summary', 'series']),
    object({ state: choices('unavailable', 'too_many', 'different_grouping') })
  ]
};
const costChangeReportFields = {
  provider: costChangeProvider,
  period: costChangePeriod,
  windows: nullable(object({ current: ref('CostChangeWindow'), previous: ref('CostChangeWindow') })),
  state: choices('no_connection', 'ambiguous_scope', 'unavailable', 'ready', 'too_many'),
  connection: nullable(object({ id: text, label: text })),
  comparisons: array(costChangeComparison),
  gaps: array(object({ currency, currentObservedDays: integers(0, 31), previousObservedDays: integers(0, 31) }))
};
const costChangeReport = object({
  ...costChangeReportFields,
  reportingTimeZone: { ...choices('Asia/Shanghai', 'America/Los_Angeles', 'UTC'),
    description: 'Moonshot uses Asia/Shanghai. Vercel uses America/Los_Angeles. AI/ML API explicitly returns UTC. When omitted, reporting dates use UTC.' },
  fx: costChangeExchange,
  openAiArchive: costChangeOpenAiArchive
}, Object.keys(costChangeReportFields));
const health = object({
  data: object({
    queue: object({
      dailyLimit: integers(0, 6000), revision: integers(0), maximumDailyLimit: literal(6000),
      reservedOperations: integers(0), remainingOperations: integers(0), budgetExhausted: binary,
      perCollection: literal(12), resetsAt: utc
    }),
    collection: object({
      due: integers(0), inFlight: integers(0), paused: integers(0), state: choices('budget_blocked', 'due', 'idle'),
      lastCollectedAt: nullable(utc), oldestDueAt: nullable(utc), nextScheduledAt: nullable(utc)
    })
  }),
  meta: object({ asOf: utc })
});
const schema = {
  Capability: dtoSchemas.Capability,
  MetricKind: dtoSchemas.MetricKind,
  Unit: dtoSchemas.Unit,
  CredentialField: dtoSchemas.CredentialField,
  ConnectionDefinition: dtoSchemas.ConnectionDefinition,
  JobDefinition: refine(dtoSchemas.JobDefinition, { intervalSeconds: integers(1), minIntervalSeconds: integers(1), maxRequests: integers(0) }),
  Manifest: dtoSchemas.Manifest,
  Connection: connection,
  Metric: metric,
  Alert: alert,
  Money: refine(dtoSchemas.Money, { amount: decimal, currency }),
  ProjectCost: object({ projectId: text, projectName: text, weightBps: integers(1, 10_000), amount: decimal, currency, point: costPoint }),
  DailyCostAnomaly: dailyCostAnomalySchema,
  DailyCostAnomalyThresholds: dailyCostAnomalyThresholds,
  OciCostAnomalyDimension: ociCostAnomalyDimension,
  OciCostAnomalyReport: ociCostAnomalyReport,
  AnthropicCostAnomalyReport: anthropicCostAnomalyReport,
  CloudflareCostAnomalyProductReport: cloudflareCostAnomalyProductReport,
  CloudflareCostAnomalyZoneReport: cloudflareCostAnomalyZoneReport,
  CloudflareCostAnomalySeries: cloudflareCostAnomalySeries,
  CloudflareCostAnomalyReport: cloudflareCostAnomalyReport,
  OpenRouterAnomalyGroupReport: openRouterAnomalyGroupReport,
  OpenRouterCostAnomalySeries: openRouterCostAnomalySeries,
  OpenRouterCostAnomalyReport: openRouterCostAnomalyReport,
  MoonshotProductAnomalyReview: moonshotProductAnomalyReview,
  MoonshotCostAnomalySeries: moonshotCostAnomalySeries,
  MoonshotCostAnomalyReport: moonshotCostAnomalyReport,
  GitHubPersonalAnomalyGroupReport: githubPersonalAnomalyGroupReport,
  GitHubPersonalCostAnomalySeries: githubPersonalCostAnomalySeries,
  GitHubPersonalCostAnomalyReport: githubPersonalCostAnomalyReport,
  OpenAICostAnomalySeries: openAICostAnomalySeries,
  OpenAICostAnomalyReport: openAICostAnomalyReport,
  VercelProductAnomalyReview: vercelProductAnomalyReview,
  VercelCostAnomalySeries: vercelCostAnomalySeries,
  VercelCostAnomalyReport: vercelCostAnomalyReport,
  AimlapiModelAnomalyAssessment: aimlapiModelAnomalyAssessment,
  AimlapiModelAnomalyFinding: aimlapiModelAnomalyFinding,
  AimlapiCostAnomalySeries: aimlapiCostAnomalySeries,
  AimlapiCostAnomalyReport: aimlapiCostAnomalyReport,
  NeonComputeQuote: neonComputeQuote,
  NeonPaidStorageQuote: neonPaidStorageQuote,
  NeonPaidTransferQuote: neonPaidTransferQuote,
  NeonTransferForecastReport: neonTransferForecastReport,
  NeonComputeCycleReport: neonCycleReport,
  NeonFreeCompute: neonFreeCompute,
  NeonFreeStorage: neonFreeStorage,
  BusinessUnitCount: businessUnitCount,
  BusinessUnitCostSeries: businessCostSeries,
  BusinessUnitCostReport: businessCostReport,
  CostAnomalyReport: costAnomalyReport,
  CostChangeWindow: costChangeWindow,
  CostChangeBreakdown: costChangeBreakdown,
  CostChangeReport: costChangeReport,
  ForecastRow: forecastRow,
  UtcMonthEndBacktest: utcMonthEndBacktest,
  AnthropicForecastCoverage:anthropicForecastCoverage,
  MoonshotForecastPeriod: moonshotForecastPeriod,
  MoonshotForecastCoverage: moonshotForecastCoverage,
  MoonshotMonthEndBacktest: moonshotMonthEndBacktest,
  VercelForecastPeriod: vercelForecastPeriod,
  VercelMonthEndBacktest: vercelMonthEndBacktest,
  VercelForecastCoverage: vercelForecastCoverage,
  OciForecastCoverage: delayedForecastCoverage('A day matures 48 hours after it ends.'),
  OpenAIForecastCoverage: delayedForecastCoverage('A day matures 24 hours after it ends.'),
  OpenRouterForecastCoverage: openrouterForecastCoverage,
  AimlapiForecastCoverage: aimlapiForecastCoverage,
  CloudflareForecastCoverage: cloudflareForecastCoverage,
  CloudflareNativeCycleForecast: cloudflareNativeCycleForecast,
  CloudflareNativeCycleBacktest: cloudflareNativeCycleBacktest,
  GitHubForecastCoverage:githubForecastCoverage,
  FixedCostReport: fixedCostReport,
  AllowanceForecastRow: allowanceForecastRow,
  BalanceForecastRow: balanceForecastRow,
  Health: health
};

const listParams = ['Limit', 'Cursor'].map(parameter);
const filters = ['ConnectionId', 'From', 'To'].map(parameter);
const error = (code, description) => jsonResponse(description, object({
  error: object({ code: literal(code), message: { ...text, description: 'Localized explanation.' } })
}));
const errorResponses = { 400: 'InvalidInput', 403: 'Forbidden', 404: 'NotFound' };
const operation = (operationId, summary, description, parameters, success, errors = []) => ({
  get: {
    operationId, summary, description, ...(parameters.length ? { parameters } : {}),
    responses: {
      200: success, 401: response('Unauthorized'),
      ...Object.fromEntries(errors.map((code) => [code, response(errorResponses[code])]))
    }
  }
});
const list = (id, summary, description, item) =>
  operation(id, summary, description, listParams, jsonResponse('Page of results.', paged(item)), [400]);
const observationList = (id, summary, kinds) => operation(
  id, summary,
  'Returns current rows when no time range is supplied. Provide both from and to to select retained observations by collection time. Missing readings are absent from the results.',
  [...listParams, ...filters], jsonResponse('Page of observations.', paged(observationKind(...kinds))), [400]
);
const resourceForecast = (id, summary, description, item) => operation(id,summary,description,[parameter('ForecastConnectionId')],
  jsonResponse('Forecast readings, reasons, and truncation status.',object({
    data:object({rows:{...array(ref(item)),maxItems:100},truncated:binary}),meta:object({asOf:utc})
  })),[400]);

const awsCostExplorerUsageAssessment = object({
  date,from:{...date,description:'First captured UTC day, inclusive.'},
  to:{...date,description:'Last captured UTC day, inclusive.'},observedAt:utc,
  candidateState:choices('ready','estimated','estimate_unknown','missing','amounts_missing','adjustment'),
  series:array(object({
    account:ref('DailyCostAnomaly'),
    services:object({
      present:integers(0),comparable:integers(0),anomalous:integers(0),
      findings:{...array(object({service:text,assessment:ref('DailyCostAnomaly')})),maxItems:5}
    }),
    usageTypes:{
      ...object({present:integers(0),comparable:integers(0),anomalous:integers(0),unattributed:integers(0),
        findings:{...array(object({service:text,usageType:text,assessment:ref('DailyCostAnomaly')})),maxItems:5}}),
      description:'Present only for a saved report grouped by service and usage type. Blank usage types count as unattributed and are included in totals. Each finding requires at least seven explicitly observed baseline days for the same service, type and currency.'
    }
  },['account','services']))
});
const awsCostExplorerAnomalies = operation('getAwsCostExplorerAnomalies','Review a saved AWS usage charge anomaly',
  'Reads the latest approved AWS primary billing-view report scoped to the Usage charge type in its original currencies. Optional date defaults to the last saved UTC day, whose estimate or missing status is reported explicitly. A capture grouped by service and usage type also returns usage type findings. A workspace administrator or owner session is required. A paused connection, missing or differently scoped capture, or date outside the report returns null. Makes no AWS requests.',
  [{name:'connectionId',in:'query',required:true,schema:{type:'string',format:'uuid'}},
    {name:'date',in:'query',schema:date,description:'Select an inclusive date from the captured UTC interval.'}],
  jsonResponse('Saved usage anomaly assessment and read time.',
    object({data:nullable(awsCostExplorerUsageAssessment),meta:object({asOf:utc})})),[400,403]);

const awsCostExplorerUsageForecast = operation('getAwsCostExplorerUsageForecast','Forecast a saved AWS Usage charge series',
  'Projects the Usage charge type from one saved primary billing-view report in the original currencies, with a retrospective comparison for a complete preceding UTC month. Daily amounts must be non-estimated and explicitly present. The projection requires at least three contiguous dates starting at month start and permits up to three closed dates after that prefix. Every omitted date inside the capture must have an explicit AWS estimate flag. Invoice totals and commitment-covered usage are outside this scope. Requires a workspace administrator or owner session and makes no AWS requests.',
  [{name:'connectionId',in:'query',required:true,schema:{type:'string',format:'uuid'}}],
  jsonResponse('Saved AWS Usage forecast evidence and read time.',object({data:nullable(object({
    source:choices('aws-cost-explorer-primary-usage'),method:choices('utc-daily-mean'),observedAt:utc,from:date,to:date,
    periodStart:date,periodEnd:{...date,description:'Exclusive UTC end of the current calendar month.'},
    rows:array(object({
      currency,status:choices('ready','shortHistory','stale','missingEvidence','adjustment'),
      projection:nullable(object({observedDays:integers(3,30),
        observedThrough:{...date,description:'Inclusive last non-estimated day used in the projection.'},
        observedAmount:decimal,monthEndAmount:decimal,lowerAmount:decimal,upperAmount:decimal})),
      backtest:nullable(object({
        periodStart:date,periodEnd:{...date,description:'Exclusive UTC end of the preceding calendar month.'},
        forecastDate:{...date,description:'First omitted UTC day at a cutoff seven days before the end of the month.'},
        forecastAmount:decimal,actualAmount:decimal,absoluteError:decimal
      }))
    }))
  })),meta:object({asOf:utc})})),[400,403]);

const document = {
  openapi: '3.1.0',
  info: {
    title: 'FinOpsDeck REST API', version: '1',
    description: 'Read-only endpoints for a self-hosted FinOpsDeck instance. Amounts remain in the source currency. Generated by scripts/openapi.mjs.'
  },
  servers: [{ url: '/', description: 'Base URL of the FinOpsDeck instance.' }],
  security: [{ ReadToken: [] }, { AdministratorSession: [] }],
  paths: {
    '/api/v1/providers': list('listProviders', 'List provider manifests',
      'Returns public metadata, supported observations, and credential field definitions. Credential values are excluded.', ref('Manifest')),
    '/api/v1/connections': list('listConnections', 'List connections',
      'Paginates the 100 most recently created connections. The list excludes credentials.', ref('Connection')),
    '/api/v1/connections/{id}': operation('getConnection', 'Get a connection and its current measurements',
      'Returns up to 500 of the connection’s current observations.',
      [{ name: 'id', in: 'path', required: true, schema: text, description: 'Connection identifier.' }],
      jsonResponse('Connection with current observations.', object({ data: object({ connection: ref('Connection'), metrics: array(ref('Metric')) }) })), [404]),
    '/api/v1/usage': observationList('listUsage', 'List usage observations', ['period_total', 'counter', 'gauge']),
    '/api/v1/quotas': observationList('listQuotas', 'List quota limits', ['limit']),
    '/api/v1/costs': operation('listCosts', 'List costs or project allocations',
      'Returns current cost rows by default. Supply from and to for retained observations by collection time. Add projectId with both bounds to select project allocations by their billing cutoff. A well-formed project ID with no matching allocations returns an empty page.',
      [...listParams, ...filters, parameter('ProjectId')],
      jsonResponse('A page of cost observations, or a page of allocations when projectId is supplied.', {
        anyOf: [paged(observationKind('cost')), paged(ref('ProjectCost'))]
      }), [400]),
    '/api/v1/cost-anomalies': operation('getCostAnomalies', 'Get daily cost anomalies',
      'Reads stored reported amounts for one provider account. OCI evaluates the latest UTC day that ended at least 48 hours ago. Anthropic evaluates the previous UTC day in USD. Cloudflare reviews one closed UTC day using saved daily metered BilledCost from the same billing cycle and account, separately for each original currency. Its zone results require reconciled billing zone and adjustment evidence. OpenRouter reviews a closed UTC day of saved USD credit usage and evaluates model versions and inference providers when their daily totals reconcile. Moonshot reviews saved organization daily total_fee in the original USD or CNY on the Asia/Shanghai billing calendar. GitHub reviews a closed UTC day of saved USD net metered charges for one verified personal account or an organization verified through a GitHub App. Product results require matching saved usage receipts from the selected connection. OpenAI reviews saved organization-reported costs by currency with a 24-hour wait after the UTC day ends. Vercel reviews one closed Pacific day of saved native USD FOCUS BilledCost for one organization or directly billed team. Vercel uses only receipts with confirmed nonnegative usage on every source row. AI/ML API reviews USD model charges posted on a completed UTC date for one verified payer and uses the eligible preceding 28 dates. Explicit zeros qualify. The report is unpaginated.',
      [parameter('CostAnomalyProvider'), parameter('CostAnomalyConnectionId'), parameter('CostAnomalyDate')],
      jsonResponse('Daily anomaly assessments and their evaluation time.',
        object({ data: ref('CostAnomalyReport'), meta: object({ asOf: utc }) })), [400]),
    '/api/v1/cost-changes': operation('getCostChanges', 'Compare provider-reported costs',
      'Returns one unpaginated report for two end-exclusive reporting windows. Each native currency requires an eligible amount for every day of both windows. Moonshot compares organization-reported daily costs in Asia/Shanghai after the next day’s 07:00 publication time. Vercel compares saved FOCUS 1.3 BilledCost in USD for one organization or directly billed team, using closed America/Los_Angeles days. The Experimental AI/ML API comparison uses verified model charges in USD for one payer and connection across closed UTC posting days. Explicit zero qualifies. It can include saved model detail and project allocations independently. Wallet movements other than model charges and invoice totals are outside its scope. Other providers use UTC. Cloudflare compares validated daily metered BilledCost and includes billing zones where every day has matching detail. OpenAI compares organization-reported costs. Selecting either OpenAI archive parameter requires an administrator or owner session cookie. Read tokens can access the native comparison by omitting both archive parameters. With a pair, each archive supplies its corresponding window, up to 31 days per archive in one D1 query. A missing day stays missing even when the other archive contains it. The month period supports the last two fully reported calendar months. GitHub compares daily net metered charges in USD from a single billing scope, either a verified personal account or an organization verified through a GitHub App. It includes product contributions where every day has matching detail. OpenRouter compares account-wide USD credit usage for one saved connection and can include inference providers and model versions independently. Recent amounts may be revised. An optional display currency adds a dated exchange-rate comparison. Moonshot, Vercel, and AI/ML API use saved rates without refreshing the rate cache. OCI compares saved daily Cost Analysis from one connection and tenancy after a 48-hour UTC reporting delay. A missing or contradicted day remains a gap.',
      [parameter('CostChangeProvider'), parameter('CostChangeConnectionId'), parameter('CostChangePeriod'),
        parameter('CostChangeDisplayCurrency'), parameter('CostChangeOpenAiArchiveId'), parameter('CostChangeOpenAiPreviousArchiveId')],
      jsonResponse('Cost comparison with windows, amounts and coverage gaps.',
        object({ data: ref('CostChangeReport'), meta: object({ asOf: utc }) })), [400, 403]),
    '/api/v1/neon-free-storage': operation('getNeonFreeStorage','Get Neon Free logical storage allowances',
      'Reads saved per-project active branch logical storage and eligible limit forecasts. An organization total requires verified organization-wide access and a complete same-scan roster. Storage is a continuous limit. Makes no provider requests.',
      [{name:'connectionId',in:'query',required:true,schema:{type:'string',format:'uuid'}},
        {name:'page',in:'query',schema:{...integers(1,200),default:1}}],
      jsonResponse('Page of local Free project storage, applicable organization total, and read time.',
        object({data:ref('NeonFreeStorage'),meta:object({asOf:utc})})),[400]),
    '/api/v1/aws-cost-explorer-anomalies': {
      get: {...awsCostExplorerAnomalies.get,security:[{AdministratorSession:[]}]}
    },
    '/api/v1/aws-cost-explorer-usage-forecast': {
      get: {...awsCostExplorerUsageForecast.get,security:[{AdministratorSession:[]}]}
    },
    '/api/v1/neon-free-compute': operation('getNeonFreeCompute','Get Neon Free compute allowances',
      'Reads saved per-project approximate compute usage, the published Free allowance, and eligible limit forecasts for a verified native Free organization. Missing inventory or measurements stay unavailable. Makes no provider requests.',
      [{name:'connectionId',in:'query',required:true,schema:{type:'string',format:'uuid'}},
        {name:'page',in:'query',schema:{...integers(1,200),default:1}}],
      jsonResponse('Page of local Free project evidence and read time.',
        object({data:ref('NeonFreeCompute'),meta:object({asOf:utc})})),[400]),
    '/api/v1/neon-compute-cycle': operation('getNeonComputeCycle','Get the Neon compute billing-cycle forecast',
      'Reads a public USD compute projection for the active native billing cycle plus an issued forecast or its closed-cycle comparison. Uses saved usage and verified project cycle boundaries. External provider calls and writes are excluded.',
      [{name:'connectionId',in:'query',required:true,schema:{type:'string',format:'uuid'}}],
      jsonResponse('Local compute projection, backtest, and read time.',
        object({data:ref('NeonComputeCycleReport'),meta:object({asOf:utc})})),[400]),
    '/api/v1/neon-compute-estimate': operation('getNeonComputeEstimate','Get a saved Neon compute estimate',
      'Reads a public USD list-price compute estimate for one connection and a closed UTC window with an exclusive end. Returns null when no active saved estimate is available. Does not call Neon or include amounts charged.',
      [{name:'connectionId',in:'query',required:true,schema:{type:'string',format:'uuid'}}],
      jsonResponse('Saved compute estimate and read time.',
        object({data:nullable(ref('NeonComputeQuote')),meta:object({asOf:utc})})),[400]),
    '/api/v1/neon-storage-estimate': operation('getNeonStorageEstimate','Get a saved Neon paid storage estimate',
      'Prices measured storage in USD at the checked public list rates for an active Launch or Scale connection. The selected UTC window has an exclusive end. Observed byte-months can be partial. Costs require complete evidence for the corresponding dates, projects and meters. Makes no provider requests.',
      [{name:'connectionId',in:'query',required:true,schema:{type:'string',format:'uuid'}}],
      jsonResponse('Saved storage estimate and read time.',
        object({data:nullable(ref('NeonPaidStorageQuote')),meta:object({asOf:utc})})),[400]),
    '/api/v1/neon-transfer-estimate': operation('getNeonTransferEstimate','Get a saved Neon paid network transfer estimate',
      'Prices saved Launch or Scale public transfer in USD at the checked list rates. Each project draws from its own native-cycle allowance when the opening and the required days are evidenced. Scale private transfer is metered separately. Missing bytes and costs remain null. The selected UTC window has an exclusive end. Makes no provider requests.',
      [{name:'connectionId',in:'query',required:true,schema:{type:'string',format:'uuid'}}],
      jsonResponse('Saved network transfer estimate and read time.',
        object({data:nullable(ref('NeonPaidTransferQuote')),meta:object({asOf:utc})})),[400]),
    '/api/v1/neon-transfer-forecast': operation('getNeonTransferForecast','Get a Neon public transfer allowance forecast',
      'Uses stored public bytes and a verified open billing cycle for a per-project exceedance and overage projection. A complete saved closed cycle can instead support a retrospective comparison from its first seven days. Reads local evidence without contacting Neon.',
      [{name:'connectionId',in:'query',required:true,schema:{type:'string',format:'uuid'}}],
      jsonResponse('Current public transfer forecast or retrospective result and read time.',
        object({data:ref('NeonTransferForecastReport'),meta:object({asOf:utc})})),[400]),
    '/api/v1/openrouter-unit-costs': operation('getOpenRouterUnitCosts','Get saved OpenRouter unit costs',
      'Returns one unpaginated USD report for a saved OpenRouter connection and up to 31 completed UTC dates. Both dates are inclusive. Costs and quantities must come from the same active Activity receipt. A missing cost withholds the period result. A missing quantity yields a null rate entry. A zero quantity yields a null rate value.',
      [
        {name:'connectionId',in:'query',required:true,schema:{type:'string',format:'uuid'}},
        {name:'from',in:'query',required:true,schema:date},
        {name:'to',in:'query',required:true,schema:date}
      ],
      jsonResponse('Exact credit spend and ratios with coverage.',
        object({data:object({
          provider:literal('openrouter'),connectionId:{type:'string',format:'uuid'},from:date,to:date,
          currency:literal('USD'),reportingTimeZone:literal('UTC'),days:integers(1,31),missing:integers(0,31),
          result:nullable(object({total:decimal,perRequest:unitCostRate,perThousandTokens:unitCostRate}))
        }),meta:object({asOf:utc})})),[400]),
    '/api/v1/business-unit-costs': operation('getBusinessUnitCosts','Get saved business unit costs',
      'Returns one saved manual business count and one reported cost series per original currency. Only a complete matching UTC period is totaled. Project costs apply the effective allocation rule for each date. A zero count or a nonzero amount below calculation precision withholds the ratio.',
      [{name:'countId',in:'query',required:true,schema:uuid}],
      jsonResponse('Manual count and reported per-unit costs.',object({data:ref('BusinessUnitCostReport'),meta:object({asOf:utc})})),[400,404]),
    '/api/v1/balances': observationList('listBalances', 'List balances', ['balance']),
    '/api/v1/forecast': operation('listForecasts', 'Get forecasts for the current reporting month',
      'Forecasts use stored Anthropic usage costs, OCI Cost Analysis, OpenAI Organization Costs, Cloudflare Pay-as-you-go metered BilledCost, GitHub net metered usage, OpenRouter credit consumption, Moonshot organization daily bills, Vercel FOCUS 1.3 BilledCost, and AI/ML API posted model charges. AI/ML API uses complete UTC posting dates for the same confirmed account and USD. Deposits, refunds, key analytics and scheduled fees are separate. AI/ML API, OCI, OpenAI, Cloudflare, GitHub and OpenRouter each read one saved connection and require at least three complete UTC days with an eligible amount in the original currency for every expected day since the month began. GitHub uses verified personal or App organization billing in USD for all completed UTC days. OpenRouter uses saved account-wide Activity credit consumption in USD for all completed UTC days and excludes invoice totals, credit purchases, and external BYOK charges. A missing matching receipt leaves a gap and a negative amount withholds the projection. Moonshot uses the Shanghai calendar and ready organization bills through the 07:00 next-day publication cutoff. Vercel uses native USD BilledCost from one organization or directly billed team. It requires verified amounts for every closed Pacific day of the month and at least three days. Explicit zeros qualify. Missing dates and negative daily totals withhold the projection. The estimate covers the daily feed, and charges outside that feed can change the final invoice. OCI uses a 48-hour maturity window and OpenAI uses 24 hours. Cloudflare expects the previous UTC day at 06:00 UTC or earlier if a dated receipt is saved, and requires a single payer and a UTC month-start billing anchor. Unavailable projections include a null forecast and a reason. A scan beyond the series or sample limit returns an empty page with truncated set to true. Use connectionId to narrow the scan.',
      [...listParams, parameter('SpendForecastConnectionId')],
      jsonResponse('Forecast series and end-exclusive reporting boundaries. Metadata periodStart and periodEnd identify the UTC month for rows without their own reportingPeriod.', paged(ref('ForecastRow'), {
        ...metadata, periodStart: date, periodEnd: date, truncated: binary, anthropicCoverage:ref('AnthropicForecastCoverage'),
        ociCoverage: ref('OciForecastCoverage'),
        openaiCoverage: ref('OpenAIForecastCoverage'), cloudflareCoverage: ref('CloudflareForecastCoverage'),
        moonshotCoverage: ref('MoonshotForecastCoverage'), githubCoverage:ref('GitHubForecastCoverage'),
        openrouterCoverage: ref('OpenRouterForecastCoverage'), vercelCoverage: ref('VercelForecastCoverage'),
        aimlapiCoverage: ref('AimlapiForecastCoverage'),cloudflareBillingCycle:ref('CloudflareNativeCycleForecast')
      },[...Object.keys(metadata),'periodStart','periodEnd','truncated','anthropicCoverage','ociCoverage',
        'openaiCoverage','cloudflareCoverage','moonshotCoverage','githubCoverage','openrouterCoverage',
        'vercelCoverage','aimlapiCoverage'])), [400]),
    '/api/v1/fixed-costs': operation('getFixedCosts','Get recurring payments in the current month',
      'Returns manual contract renewal occurrences, scheduled payments, verified billed matches and unresolved items by original currency for the UTC calendar month. Excludes contract URLs and credentials.',
      [],jsonResponse('Scheduled and matched fixed costs.',object({data:ref('FixedCostReport'),meta:object({asOf:utc})})),[400]),
    '/api/v1/allowance-forecasts': resourceForecast('getAllowanceForecasts','Get allowance forecasts',
      'Forecasts Turso, Resend, and Hostinger Reach included allowances from consecutive observations in the current UTC calendar month. A finite provider limit and exact month-end reset are required. An explicit same-generation zero limit is at_limit with a null projected date. Also forecasts Workers Standard requests and CPU milliseconds, D1 rows, and KV operations in a verified Cloudflare Workers Paid cycle. Closed usage coverage and separate published-rate USD overage estimates are returned when supported.', 'AllowanceForecastRow'),
    '/api/v1/balance-forecasts': resourceForecast('getBalanceForecasts','Get wallet depletion forecasts',
      'Forecasts depletion from saved balances and seven consecutive usage debit days. AI/ML API uses the detailed account USD wallet with verified closed UTC model charges and reports automatic top-up when known. MatMul Cloud uses UTC posting days in USD. Moonshot uses verified organization balances and ready Asia/Shanghai daily bills for the same regional payer and currency (USD or CNY). OpenRouter uses a fresh account Credits snapshot and reconciled credit usage from the same connection for the seven latest completed UTC days in USD. Forecasts assume no new funding. The OpenRouter scenario also assumes no refunds, expirations, or other credit changes.', 'BalanceForecastRow'),
    '/api/v1/alerts': list('listAlerts', 'List alert events',
      'Open events precede resolved events. Threshold alerts carry measurement details and a reporting or reset window.', ref('Alert')),
    '/api/v1/health': operation('getHealth', 'Get collection diagnostics',
      'Queue reservations and limits are estimates for this instance’s UTC day. Collection counts describe the application schedule and active leases.', [],
      jsonResponse('Queue budget and collection status.', ref('Health'))),
    '/api/v1/exports': operation('exportObservations', 'Download retained observations',
      'Returns at most 1,000 retained observations, newest first. Supply both UTC range bounds to filter by collection time. Pagination values are validated if supplied. A valid limit or cursor leaves the export unchanged.',
      [...filters, parameter('ExportFormat')], {
        description: 'Download in the requested format.',
        headers: {
          'Content-Disposition': { description: 'Attachment filename for the selected format.', schema: text },
          'X-FinOpsDeck-Truncated': { description: 'CSV only. Indicates whether more than 1,000 observations matched.', schema: choices('true', 'false') }
        },
        content: {
          ...content(object({ data: array(ref('Metric')), meta: object({ asOf: utc, limit: literal(1000), truncated: binary }) })),
          'text/csv': { schema: text }
        }
      }, [400])
  },
  components: {
    securitySchemes: {
      ReadToken: {
        type: 'http', scheme: 'bearer',
        description: 'Read-only access token issued in Settings. MCP OAuth tokens apply to the MCP endpoint.'
      },
      AdministratorSession: {
        type: 'apiKey', in: 'cookie', name: sessionCookie, description: 'Workspace session cookie. Some options require an administrator or owner session.'
      }
    },
    parameters: {
      Limit: { name: 'limit', in: 'query', schema: { ...integers(1, 100), default: 50 }, description: 'Maximum rows per page.' },
      Cursor: {
        name: 'cursor', in: 'query', schema: { type: 'string', pattern: '^\\d{1,6}$', default: '0' },
        description: 'Decimal offset from meta.nextCursor. The request accepts offsets through 50,000.'
      },
      ConnectionId: { name: 'connectionId', in: 'query', schema: text, description: 'Filter by connection identifier.' },
      SpendForecastConnectionId: {
        name: 'connectionId', in: 'query', schema: {...text,format:'uuid'},
        description: 'Filter by connection UUID. Without a filter, AI/ML API, OCI, OpenAI, Cloudflare and OpenRouter each require a single saved connection. GitHub requires one verified personal or App organization connection. Moonshot requires one eligible organization scope. Vercel requires a single saved connection and verifies its organization or directly billed team charges separately.'
      },
      ForecastConnectionId: { name: 'connectionId', in: 'query', schema: {...text,format:'uuid'}, description: 'Filter by connection UUID.' },
      From: {
        name: 'from', in: 'query', schema: instantInput,
        description: 'Inclusive start. Provide to as well. The range may span at most 366 days.'
      },
      To: {
        name: 'to', in: 'query', schema: instantInput,
        description: 'Exclusive end. Provide from as well. The end must follow the start.'
      },
      ProjectId: {
        name: 'projectId', in: 'query', schema: { ...text, pattern: '^[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$' },
        description: 'Select historical allocations for this project. Requires from and to.'
      },
      CostAnomalyProvider: {
        name: 'provider', in: 'query', schema: { ...choices(...costAnomalyProviders), default: 'oci' },
        description: 'Provider whose stored costs are evaluated.'
      },
      CostAnomalyConnectionId: {
        name: 'connectionId', in: 'query', schema: { ...text, format: 'uuid' },
        description: 'Select one saved AI/ML API, OCI, Cloudflare, OpenAI, OpenRouter, Moonshot, or Vercel connection, or one GitHub connection with verified personal or GitHub App organization billing evidence. Omit to evaluate the sole eligible connection for that provider. Anthropic requests must omit this parameter.'
      },
      CostAnomalyDate: {
        name: 'date', in: 'query', schema: date,
        description: 'Use YYYY-MM-DD. Cloudflare, OpenRouter, and both GitHub billing scopes accept closed UTC dates and default to the previous UTC day. OpenAI requires at least 24 hours after the UTC day ends and defaults to the latest such date. Moonshot accepts Shanghai billing dates from 07:00 Asia/Shanghai on the following day and defaults to the latest eligible date. Vercel accepts closed America/Los_Angeles billing dates and defaults to the previous Pacific date. AI/ML API defaults to the previous UTC date and accepts completed dates from the earlier of the previous UTC month start and 29 UTC dates before evaluation. OCI and Anthropic requests must omit date.'
      },
      CostChangeProvider: {
        name: 'provider', in: 'query', schema: { ...costChangeProvider, default: 'oci' },
        description: 'Provider whose saved account is compared.'
      },
      CostChangeConnectionId: {
        name: 'connectionId', in: 'query', schema: { ...text, format: 'uuid' },
        description: 'Provide the UUID of one saved OCI, Cloudflare, OpenAI, or OpenRouter connection, one GitHub connection with verified personal or GitHub App organization billing evidence, one Moonshot connection with organization billing evidence, one Vercel organization or directly billed team connection, or one active AI/ML API connection. Omit to use the sole eligible connection. If multiple are eligible without a selection, the report returns ambiguous_scope. A UUID matching no eligible connection for this provider yields no_connection.'
      },
      CostChangePeriod: {
        name: 'period', in: 'query', schema: { ...costChangePeriod, default: 'day' },
        description: 'Compare consecutive reporting days, consecutive seven-day windows, equal elapsed days of consecutive months, or the last two fully reported calendar months.'
      },
      CostChangeDisplayCurrency: {
        name: 'displayCurrency', in: 'query', schema: { ...currency, description: 'Supported display currency code.' },
        description: 'Add a dated exchange-rate comparison for complete series in other currencies.'
      },
      CostChangeOpenAiArchiveId: {
        name: 'openAiArchiveId', in: 'query', schema: uuidV4,
        description: 'Select a saved OpenAI cost archive for both windows, or for the current window when paired with openAiPreviousArchiveId. Requires provider=openai, an explicit valid connectionId, and an administrator or owner session cookie.'
      },
      CostChangeOpenAiPreviousArchiveId: {
        name: 'openAiPreviousArchiveId', in: 'query', schema: uuidV4,
        description: 'Select the saved OpenAI cost archive for the previous window. Requires a distinct openAiArchiveId, provider=openai, an explicit valid connectionId, and an administrator or owner session cookie.'
      },
      ExportFormat: { name: 'format', in: 'query', schema: { ...choices('json', 'csv'), default: 'json' } }
    },
    responses: {
      Unauthorized: {
        ...error('unauthorized', 'Missing, expired, or invalid credentials.'),
        headers: { 'WWW-Authenticate': { schema: literal('Bearer realm="FinOpsDeck"') } }
      },
      InvalidInput: error('invalid_input', 'Invalid query parameters.'),
      Forbidden: error('forbidden', 'Selecting an OpenAI cost archive requires an administrator or owner session.'),
      NotFound: error('not_found', 'Connection not found.')
    },
    schemas: schema
  }
};

const httpMethods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']);
const routes = 'apps/web/src/routes/api/v1/';
const router = parse(routes + '[collection]/+server.ts');
const matches = [];
function findCollectionSwitch(node) {
  if (ts.isSwitchStatement(node) && node.expression.getText() === 'params.collection') matches.push(node);
  ts.forEachChild(node, findCollectionSwitch);
}
findCollectionSwitch(router);
assert.equal(matches.length, 1, 'Review the OpenAPI generator after changing the collection router');
const collections = matches[0].caseBlock.clauses.filter(ts.isCaseClause).map(({ expression }) => {
  assert.ok(ts.isStringLiteral(expression), 'Expected a literal collection route');
  return expression.text;
});

const actualOperations = [];
for (const file of readdirSync(new URL(routes, root), { recursive: true }).sort()) {
  if (!file.endsWith('+server.ts')) continue;
  const handler = parse(routes + file);
  const methods = handler.statements.flatMap((statement) => {
    if (!statement.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)) return [];
    if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.map(({ name }) => name.getText());
    return ts.isFunctionDeclaration(statement) ? [statement.name?.text] : [];
  }).filter((method) => httpMethods.has(method));
  assert.ok(methods.length, 'Review exported handlers in ' + file);
  const suffix = file.replace(/(?:\/)?\+server\.ts$/, '').replaceAll(/\[([^\]]+)\]/g, '{$1}');
  const paths = suffix === '{collection}' ? collections : [suffix];
  for (const path of paths) {
    for (const method of methods) actualOperations.push(method + ' /api/v1' + (path ? '/' + path : ''));
  }
}
assert.deepEqual(
  Object.entries(document.paths).flatMap(([path, methods]) => Object.keys(methods).map((method) => method.toUpperCase() + ' ' + path)).sort(),
  actualOperations.sort(),
  'The OpenAPI operation inventory has drifted from the implemented REST routes'
);

const { Limit, Cursor } = document.components.parameters;
assert.deepEqual(readPage(new URLSearchParams()), { limit: Limit.schema.default, offset: Number(Cursor.schema.default) });
assert.deepEqual(readPage(new URLSearchParams('limit=100&cursor=50000')), { limit: Limit.schema.maximum, offset: 50_000 });
for (const input of ['limit=0', 'limit=101', 'cursor=50001', 'cursor=-1']) assert.equal(readPage(new URLSearchParams(input)), null);
assert.deepEqual(parseWindow('2024-01-01', '2025-01-01T00:00:00Z'), {
  from: '2024-01-01T00:00:00.000Z', to: '2025-01-01T00:00:00.000Z'
});
for (const end of ['2024-01-01', '2025-01-02', '2024-02-30', '2024-01-02T00:00:00+00:00']) {
  assert.equal(parseWindow('2024-01-01', end), null);
}

// Check the hand-described diagnostics envelope against the actual repository service.
const sqlite = new DatabaseSync(':memory:');
try {
  for (const migration of ['0001_initial.sql', '0012_queue_budget_settings.sql']) {
    sqlite.exec(readFileSync(new URL('packages/db/migrations/' + migration, root), 'utf8'));
  }
  const d1 = { prepare: (sql) => ({ bind: (...args) => ({ first: () => sqlite.prepare(sql).get(...args) }) }) };
  const { asOf, queue, collection } = await getCollectionDiagnostics(d1, Date.parse('2026-11-30T12:00:00.000Z'));
  const { data, meta } = health.properties;
  assert.deepEqual(Object.keys(queue).sort(), data.properties.queue.required.toSorted());
  assert.deepEqual(Object.keys(collection).sort(), data.properties.collection.required.toSorted());
  assert.deepEqual(Object.keys({ asOf }), meta.required);
  assert.equal(queue.maximumDailyLimit, data.properties.queue.properties.maximumDailyLimit.const);
  assert.equal(queue.perCollection, data.properties.queue.properties.perCollection.const);
  assert.ok(data.properties.collection.properties.state.enum.includes(collection.state));
} finally {
  sqlite.close();
}

const generated = JSON.stringify(document, null, 2) + '\n';
const args = process.argv.slice(2);
if (args.length === 0) {
  writeFileSync(target, generated);
  console.log('Generated docs/openapi.json');
} else if (args.length === 1 && args[0] === '--check') {
  if (!existsSync(target) || readFileSync(target, 'utf8') !== generated) {
    console.error('docs/openapi.json is out of date. Run node scripts/openapi.mjs.');
    process.exitCode = 1;
  } else {
    console.log('Verified OpenAPI contract for ' + actualOperations.length + ' REST operations.');
  }
} else {
  console.error('Usage: node scripts/openapi.mjs [--check]');
  process.exitCode = 1;
}
