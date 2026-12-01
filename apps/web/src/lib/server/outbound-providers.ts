import { collectBirdOAuth } from './bird-oauth.ts';
import { beginDigitalOcean, collectDigitalOceanOAuth } from './digitalocean-oauth.ts';
import { issuer as digitalOceanIssuer } from './digitalocean-http.ts';
import type { CollectionPage } from '../../../../../packages/plugin-sdk/src/index.ts';
import { collectGitHubApp, collectGitHubAppHistory } from './github-app.ts';
export { ReauthorizationRequired } from './digitalocean-oauth.ts';

interface OutboundProvider {
  transport: string;
  authorize?: { readonly origin: string; readonly start: typeof beginDigitalOcean };
  setupAction?: string;
  setupFields?: readonly string[];
  setupDescriptionKey: 'connections.birdPermissions' | 'connections.oauthPermissions' | 'connections.githubRegisterExplanation';
  failureKey: 'connections.birdFailed' | 'connections.oauthFailed' | 'connections.githubRegisterFailed';
  canceledKey: 'connections.birdCanceled' | 'connections.oauthCanceled' | 'connections.githubRegisterCanceled';
  collect(...args: Parameters<typeof collectDigitalOceanOAuth>): Promise<CollectionPage>;
  collectHistory?: typeof collectGitHubAppHistory;
}

export const outboundProviders = new Map<string, OutboundProvider>([
  ['digitalocean', {
    transport: 'digitalocean-mcp',
    authorize: { origin: digitalOceanIssuer, start: beginDigitalOcean },
    collect: async (...args) => ({observations:await collectDigitalOceanOAuth(...args)}),
    setupDescriptionKey: 'connections.oauthPermissions',
    failureKey: 'connections.oauthFailed', canceledKey: 'connections.oauthCanceled'
  }],
  ['bird', {
    transport: 'bird-oauth',
    setupAction: '/oauth/connect/bird', collect: collectBirdOAuth,
    setupDescriptionKey: 'connections.birdPermissions', failureKey: 'connections.birdFailed',
    canceledKey: 'connections.birdCanceled'
  }],
  ['github', {
    transport: 'github-app', setupAction: '/oauth/connect/github', collect: collectGitHubApp,
    collectHistory: collectGitHubAppHistory,
    setupFields: ['organization'], setupDescriptionKey: 'connections.githubRegisterExplanation',
    failureKey: 'connections.githubRegisterFailed', canceledKey: 'connections.githubRegisterCanceled'
  }]
]);
