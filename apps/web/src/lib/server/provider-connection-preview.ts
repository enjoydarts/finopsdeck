import { isPlainMessageKey, type PlainMessageKey } from '../../../../../packages/i18n/src/index.ts';
import { capabilityKeys, type CapabilityKey, type CapabilityState, type MetricDefinition,
  type ProviderAccessRequirement, type VerificationLevel } from '../../../../../packages/plugin-sdk/src/metric-definitions.ts';
import { findProvider } from '../../../../../packages/providers/src/catalog.ts';
import { findProviderContract } from '../../../../../packages/providers/src/provider-contract.ts';
import { providerConnections, type Connection } from './data.ts';

const githubPersonalCapabilities = ['billing', 'usage', 'historicalUsage'] as const;
const githubPersonalSummaryDocs = 'https://docs.github.com/en/rest/billing/usage#get-billing-usage-summary-for-a-user';
const githubPersonalAiDocs = 'https://docs.github.com/en/rest/billing/usage#get-billing-ai-credit-usage-report-for-a-user';

export interface ProviderConnectionPreview {
  capabilities: {id:CapabilityKey;state:CapabilityState;level:VerificationLevel|null;checkedOn:string|null}[];
  access: (Omit<ProviderAccessRequirement,'descriptionKey'> & {descriptionKey:PlainMessageKey})[];
  metrics: Pick<MetricDefinition,'key'|'labelKey'|'grain'|'scope'|'sourceDocsUrl'>[];
  recentConnections: Pick<Connection,'id'|'label'|'providerId'|'status'|'lastCollectedAt'|'lastError'>[];
  docsUrl: string | null;
}

export async function loadProviderConnectionPreview(db: D1Database, providerId: string,
  scope?: 'personal' | 'team' | 'organization' | 'standard'): Promise<ProviderConnectionPreview | null> {
  const provider = findProvider(providerId);
  if (!provider || provider.synthetic) return null;
  const contract = findProviderContract(providerId);
  if (!contract) return null;
  const recentConnections = (await providerConnections(db,providerId))
    .map(({id,label,providerId,status,lastCollectedAt,lastError})=>({id,label,providerId,status,lastCollectedAt,lastError}));
  if (providerId === 'github' && scope === 'personal') {
    return {
      docsUrl: githubPersonalSummaryDocs,
      capabilities: githubPersonalCapabilities.map(id => ({id, state: 'supported', level: 'experimental', checkedOn: null})),
      access: [{
        capabilities: githubPersonalCapabilities,
        descriptionKey: 'connections.githubPersonalCoverage',
        docsUrl: githubPersonalSummaryDocs,
        reviewedOn: '2026-12-03'
      }],
      metrics: contract.metrics.filter(row => row.key.startsWith('github.daily_')).map(({key,labelKey,grain,scope}) => ({
        key, labelKey, grain, scope,
        sourceDocsUrl: key.startsWith('github.daily_ai_') ? githubPersonalAiDocs : githubPersonalSummaryDocs
      })),
      recentConnections
    };
  }
  const mistralStandard = providerId === 'mistral' && scope === 'standard';
  const metrics = contract.metrics
    .filter(({key})=>providerId !== 'mistral' || key.startsWith('mistral.standard_') === mistralStandard)
    .map(({key,labelKey,grain,scope,sourceDocsUrl})=>({key,labelKey,grain,scope,sourceDocsUrl}));
  const connectionMethodId = providerId === 'mistral' ? (mistralStandard ? 'standard' : 'api_key')
    : providerId === 'vercel' && scope === 'team' ? 'team' : 'api_token';
  const access = (contract.accessRequirements ?? []).flatMap(({descriptionKey,...rule})=>
    isPlainMessageKey(descriptionKey) && (rule.connectionMethodId === undefined || rule.connectionMethodId === connectionMethodId)
      ? [{...rule,descriptionKey}] : []);
  if (mistralStandard) {
    return {
      docsUrl: 'https://docs.mistral.ai/admin/identity-access/api-keys',
      capabilities: capabilityKeys.map(id => id === 'resources' || id === 'usage'
        ? {id,state:'supported',level:'experimental',checkedOn:null}
        : {id,state:'unsupported',level:null,checkedOn:null}),
      access,
      metrics,
      recentConnections
    };
  }
  if (providerId === 'vercel' && scope === 'team') {
    return {
      docsUrl: contract.docsUrl,
      capabilities: access.flatMap(rule => rule.capabilities.map(id => ({id, state: 'supported', level: 'experimental', checkedOn: null}))),
      access,
      metrics,
      recentConnections
    };
  }
  const checked = new Map<CapabilityKey,string>();
  for (const {feature,checkedAt} of contract.verificationEvidence) {
    if (checkedAt > (checked.get(feature) ?? '')) checked.set(feature,checkedAt);
  }
  return {
    docsUrl:contract.docsUrl || null,
    capabilities:capabilityKeys.map(id=>({id,state:contract.capabilities[id],
      level:contract.verificationByCapability[id] ?? null,checkedOn:checked.get(id) ?? null})),
    access,
    metrics,
    recentConnections
  };
}
