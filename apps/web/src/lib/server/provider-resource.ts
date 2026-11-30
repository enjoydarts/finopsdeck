export function providerResourceKey(providerId: string, connectionId: string, resourceId: string): string {
  // Upstash inventories and historical connections both use the API's Redis database ID.
  const shared = providerId === 'upstash' && /^redis\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(resourceId);
  return JSON.stringify([shared ? null : connectionId,resourceId]);
}
