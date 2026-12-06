export function openRouterAnomalyEvidenceHref(connectionId: string, openedDay: string): string {
  const query = new URLSearchParams({
    openrouterAnomaly: '1', openrouterConnection: connectionId, openrouterDate: openedDay
  });
  return '/costs?' + query + '#openrouter-cost-anomaly-title';
}

export function isMoonshotProductId(value:string):boolean {
  return value.length<=1738 && /^product(?:\/(?:[A-Za-z0-9_!~*'().-]|%[A-F0-9]{2})+){3}$/.test(value);
}

export function moonshotAnomalyEvidenceHref(connectionId: string, openedDay: string, productId?:string): string {
  const query = new URLSearchParams({
    moonshotAnomaly: '1', moonshotConnection: connectionId, moonshotDate: openedDay
  });
  if (productId && isMoonshotProductId(productId)) query.set('moonshotProduct',productId);
  return '/costs?' + query + '#moonshot-cost-anomaly-title';
}

export function isVercelProductId(value:string):boolean {
  return value.length<=2308 && /^sku\/(?:[A-Za-z0-9_!~*'().-]|%[A-F0-9]{2})+$/.test(value);
}

export function vercelAnomalyEvidenceHref(connectionId:string,openedDay:string,productId?:string):string {
  const query = new URLSearchParams({
    vercelAnomaly:'1',vercelConnection:connectionId,vercelDate:openedDay
  });
  if (productId && isVercelProductId(productId)) query.set('vercelProduct',productId);
  return '/costs?' + query + '#vercel-cost-anomaly-title';
}

export function aimlapiAnomalyEvidenceHref(connectionId:string,openedDay:string,incidentId?:string):string {
  const query=new URLSearchParams({
    aimlapiAnomaly:'1',aimlapiAnomalyConnection:connectionId,aimlapiAnomalyDate:openedDay
  });
  if (incidentId) query.set('incident',incidentId);
  return '/costs?' + query + (incidentId ? '#cost-anomaly-' + encodeURIComponent(incidentId) : '#aimlapi-cost-anomaly-title');
}

export function isGitHubProductFocusId(value: string): boolean {
  return value.length <= 2048 && /^product\/(?:[A-Za-z0-9_!~*'().-]|%[A-F0-9]{2})+$/.test(value);
}

export function githubAnomalyEvidenceHref(connectionId: string, openedDay: string, productId?: string): string {
  const query = new URLSearchParams({
    githubAnomaly: '1', githubConnection: connectionId, githubDate: openedDay
  });
  if (productId && isGitHubProductFocusId(productId)) query.set('githubProduct',productId);
  return '/costs?' + query + '#github-cost-anomaly-title';
}

export function openAIAnomalyEvidenceHref(connectionId: string, openedDay: string): string {
  return '/costs/openai-review?' + new URLSearchParams({connectionId,date:openedDay}) + '#openai-cost-anomaly-title';
}
