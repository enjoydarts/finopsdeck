export type WorkspaceRole = 'viewer' | 'admin' | 'owner';
type Permission = WorkspaceRole;

type PagePolicy = {kind:'page'; view:Permission; actions:Readonly<Record<string,Permission>>};
type EndpointPolicy = {kind:'endpoint'; methods:Readonly<Partial<Record<string,Permission>>>};
type RoutePolicy = PagePolicy | EndpointPolicy;

function page(view: Permission, actions: PagePolicy['actions'] = {}): PagePolicy {
  return {kind:'page',view,actions};
}
function endpoint(methods: EndpointPolicy['methods']): EndpointPolicy {
  return {kind:'endpoint',methods};
}
function adminActions(...actions: string[]): PagePolicy['actions'] {
  return Object.fromEntries(actions.map(name=>[name,'admin']));
}

const financialImport = page('viewer',adminActions('preview','confirm','undo'));
const sourceDownload = endpoint({GET:'admin'});
const oauthCallback = endpoint({GET:'owner'});
const oauthConnect = endpoint({POST:'owner'});
const workspaceRead = endpoint({GET:'viewer'});

export const workspaceRoutePolicies: ReadonlyMap<string,RoutePolicy> = new Map<string,RoutePolicy>([
  ['/(admin)',page('viewer',adminActions('saveLayout'))],
  ['/(admin)/alerts',page('viewer',adminActions('resolve'))],
  ['/(admin)/alerts/channels',page('admin',adminActions('saveScheduledReport','save','test','remove'))],
  ['/(admin)/alerts/rules',page('admin',adminActions('saveGitHubAnomaly','saveMoonshotAnomaly','saveOpenAIAnomaly','saveOpenRouterAnomaly',
    'saveCloudflareAnomaly','saveVercelAnomaly','saveAimlapiAnomaly','saveAnomaly','saveAnomalyThreshold','removeAnomalyThreshold',
    'save','remove','saveQuota','saveBudget','removeBudget'))],
  ['/(admin)/connections',page('viewer',{...adminActions('connect','collect','disconnect','pause','resume'),oauth:'owner'})],
  ['/(admin)/connections/[id]',page('viewer',adminActions('replaceGitHubPersonal','replaceAnthropic','history','cancelHistory'))],
  ['/(admin)/connections/[id]/github-repositories',page('admin',adminActions('read'))],
  ['/(admin)/connections/[id]/aws-cost-explorer',page('admin',adminActions('prepare','confirm'))],
  ['/(admin)/connections/[id]/cloudflare-billing',page('admin',adminActions('read','readZone','compareZone'))],
  ['/(admin)/connections/[id]/neon-compute',page('viewer',adminActions('default'))],
  ['/(admin)/connections/[id]/neon-free-compute',page('viewer')],
  ['/(admin)/connections/[id]/neon-free-storage',page('viewer')],
  ['/(admin)/connections/[id]/openai-costs',page('admin',adminActions('read'))],
  ['/(admin)/connections/[id]/resource',page('viewer')],
  ['/(admin)/connections/new/[provider]',page('admin',{connect:'admin',oauth:'owner'})],
  ['/(admin)/costs',page('viewer',adminActions('acknowledgeAnomaly'))],
  ['/(admin)/costs/business-unit-costs',page('viewer',adminActions('create','update','remove'))],
  ['/(admin)/costs/changes',page('viewer')],
  ['/(admin)/costs/changes/oci-reports',page('viewer',{compare:'viewer'})],
  ['/(admin)/costs/contracts',page('viewer',adminActions('create','draft','reminders'))],
  ['/(admin)/costs/contracts/[id]',page('viewer',adminActions('save','archive','link','unlink','recordCloudflareInvoice'))],
  ['/(admin)/costs/imports',financialImport],
  ['/(admin)/costs/imports/[id]/export',sourceDownload],
  ['/(admin)/costs/imports/aws',page('viewer',adminActions('preview','confirm','undo','quoteS3','readS3'))],
  ['/(admin)/costs/imports/aws/[id]/export',sourceDownload],
  ['/(admin)/costs/imports/aws/[id]/reconcile',page('viewer')],
  ['/(admin)/costs/imports/aws/cost-usage',page('viewer',adminActions('compareMonths'))],
  ['/(admin)/costs/imports/aws/cost-usage/export',sourceDownload],
  ['/(admin)/costs/imports/azure',financialImport],
  ['/(admin)/costs/imports/azure/[id]/export',sourceDownload],
  ['/(admin)/costs/imports/azure/cost-usage',page('admin')],
  ['/(admin)/costs/imports/azure/cost-usage/export',sourceDownload],
  ['/(admin)/costs/imports/focus',page('viewer',adminActions('prepareExport','preview','confirm','undo'))],
  ['/(admin)/costs/imports/focus/[id]/export',sourceDownload],
  ['/(admin)/costs/imports/focus/cost-usage',financialImport],
  ['/(admin)/costs/imports/focus/cost-usage/[id]/export',sourceDownload],
  ['/(admin)/costs/imports/focus/export',sourceDownload],
  ['/(admin)/costs/imports/google-cloud',financialImport],
  ['/(admin)/costs/imports/google-cloud/[id]/export',sourceDownload],
  ['/(admin)/costs/imports/google-cloud/focus',financialImport],
  ['/(admin)/costs/imports/google-cloud/focus/[id]/export',sourceDownload],
  ['/(admin)/costs/imports/template',workspaceRead],
  ['/(admin)/costs/imports/vercel',financialImport],
  ['/(admin)/costs/imports/vercel/[id]/export',sourceDownload],
  ['/(admin)/costs/openai-review',page('viewer')],
  ['/(admin)/costs/aws-s3-prices',page('viewer',adminActions('refresh','monitor'))],
  ['/(admin)/costs/openrouter-prices',page('viewer',adminActions('refresh','monitor'))],
  ['/(admin)/costs/openrouter-unit-cost',page('viewer')],
  ['/(admin)/costs/upstash-review',page('viewer')],
  ['/(admin)/costs/what-if',page('viewer',{default:'viewer'})],
  ['/(admin)/costs/what-if/openrouter',page('viewer',{default:'viewer'})],
  ['/(admin)/dashboards',page('viewer')],
  ['/(admin)/dashboards/[provider]',page('viewer',adminActions('saveLayout'))],
  ['/(admin)/projects',page('viewer',adminActions('create','assign','removeAssignment'))],
  ['/(admin)/providers',page('viewer')],
  ['/(admin)/providers/[provider]',page('viewer')],
  ['/(admin)/settings',page('viewer',{save:'viewer',createToken:'owner',revokeToken:'owner'})],
  ['/(admin)/settings/diagnostics',page('admin',adminActions('save'))],
  ['/(admin)/settings/fx',page('admin',adminActions('save','remove'))],
  ['/(admin)/settings/mcp',page('owner',{register:'owner',revoke:'owner'})],
  ['/(admin)/settings/passkeys',page('viewer')],
  ['/(admin)/settings/passkeys/ceremony',endpoint({POST:'owner'})],
  ['/(admin)/settings/passkeys/member-ceremony',endpoint({POST:'viewer'})],
  ['/(admin)/settings/team',page('owner',{invite:'owner',revoke:'owner'})],
  ['/(admin)/settings/team/audit',page('owner')],
  ['/(admin)/settings/team/ownership',page('owner')],
  ['/(admin)/settings/team/ownership/ceremony',endpoint({POST:'owner'})],
  ['/(admin)/settings/team/reauth',endpoint({POST:'owner'})],
  ['/(admin)/settings/team/recovery',page('owner')],
  ['/(admin)/settings/team/recovery/approval',endpoint({POST:'owner'})],
  ['/(admin)/usage',page('viewer')],
  ['/api/v1/[collection]',workspaceRead],
  ['/api/v1/aws-cost-explorer-anomalies',workspaceRead],
  ['/api/v1/aws-cost-explorer-usage-forecast',workspaceRead],
  ['/api/v1/business-unit-costs',workspaceRead],
  ['/api/v1/connections/[id]',workspaceRead],
  ['/api/v1/health',workspaceRead],
  ['/api/v1/neon-compute-cycle',workspaceRead],
  ['/api/v1/neon-compute-estimate',workspaceRead],
  ['/api/v1/neon-free-compute',workspaceRead],
  ['/api/v1/neon-free-storage',workspaceRead],
  ['/api/v1/neon-storage-estimate',workspaceRead],
  ['/api/v1/neon-transfer-estimate',workspaceRead],
  ['/api/v1/neon-transfer-forecast',workspaceRead],
  ['/api/v1/openrouter-unit-costs',workspaceRead],
  ['/authorize',endpoint({GET:'owner',POST:'owner'})],
  ['/logout',endpoint({POST:'viewer'})],
  ['/mcp',endpoint({POST:'viewer'})],
  ['/oauth/callback/[provider]',oauthCallback],
  ['/oauth/callback/bird',oauthCallback],
  ['/oauth/callback/digitalocean',oauthCallback],
  ['/oauth/callback/github/install',oauthCallback],
  ['/oauth/callback/github/register',oauthCallback],
  ['/oauth/connect/[provider]',oauthConnect],
  ['/oauth/connect/bird',oauthConnect],
  ['/oauth/connect/github',oauthConnect]
]);

const authority: Record<WorkspaceRole,number> = {viewer:0,admin:1,owner:2};

export function hasWorkspacePermission(role: WorkspaceRole | undefined, required: WorkspaceRole) {
  return role !== undefined && authority[role] >= authority[required];
}

export function workspaceRouteAllowed(role: WorkspaceRole, routeId: string, method: string, params: URLSearchParams) {
  const policy = workspaceRoutePolicies.get(routeId);
  if (!policy) return false;
  let required: Permission | undefined;
  if (policy.kind === 'endpoint') {
    required = method==='HEAD' ? policy.methods.HEAD ?? policy.methods.GET : policy.methods[method];
  } else if (method==='GET' || method==='HEAD') {
    required = policy.view;
  } else if (method==='POST') {
    // SvelteKit selects the first query key that begins with a slash.
    const selector = [...params.keys()].find(name=>name.startsWith('/'));
    const action = selector ? selector.slice(1) : 'default';
    if (selector !== '/default' && Object.hasOwn(policy.actions,action)) required=policy.actions[action];
  }
  return required !== undefined && hasWorkspacePermission(role,required);
}
