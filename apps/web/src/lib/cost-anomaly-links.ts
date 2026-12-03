export function openRouterAnomalyEvidenceHref(connectionId: string, openedDay: string): string {
  const query = new URLSearchParams({
    openrouterAnomaly: '1', openrouterConnection: connectionId, openrouterDate: openedDay
  });
  return '/costs?' + query + '#openrouter-cost-anomaly-title';
}

export function moonshotAnomalyEvidenceHref(connectionId: string, openedDay: string): string {
  const query = new URLSearchParams({
    moonshotAnomaly: '1', moonshotConnection: connectionId, moonshotDate: openedDay
  });
  return '/costs?' + query + '#moonshot-cost-anomaly-title';
}
