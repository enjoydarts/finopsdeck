import {isQstashResourceId} from '../../../../../packages/providers/src/upstash-qstash.ts';
import {isUpstashIndexResource} from '../../../../../packages/providers/src/upstash-index-resources.ts';

export function providerResourceKey(providerId: string, connectionId: string, resourceId: string): string {
  // Upstash uses stable resource IDs across connections.
  const shared = providerId === 'upstash' &&
    (/^redis\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(resourceId) || isQstashResourceId(resourceId) || isUpstashIndexResource(resourceId));
  return JSON.stringify([shared ? null : connectionId,resourceId]);
}
