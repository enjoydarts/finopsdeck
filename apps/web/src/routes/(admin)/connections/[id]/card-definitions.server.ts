import { findProviderContract } from '$lib/providers';

export function cardDefinitions(providerId: string, rows: readonly { metricId: string }[]) {
  const measured = new Set(rows.map(({ metricId }) => metricId));
  return (findProviderContract(providerId)?.metrics ?? []).filter((metric) => measured.has(metric.key))
    .map(({ key, display, serviceKey, capabilities }) => ({ key, display, serviceKey, history: capabilities.history }));
}
