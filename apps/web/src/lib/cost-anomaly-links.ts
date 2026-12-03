export function openRouterAnomalyEvidenceHref(connectionId: string, openedDay: string): string {
  const query = new URLSearchParams({
    openrouterAnomaly: '1', openrouterConnection: connectionId, openrouterDate: openedDay
  });
  return '/costs?' + query + '#openrouter-cost-anomaly-title';
}
