import { beginDigitalOcean, collectDigitalOceanOAuth } from './digitalocean-oauth.ts';
export { ReauthorizationRequired } from './digitalocean-oauth.ts';

export const outboundProviders = new Map([
  ['digitalocean', { transport: 'digitalocean-mcp', authorize: beginDigitalOcean, collect: collectDigitalOceanOAuth }]
]);
