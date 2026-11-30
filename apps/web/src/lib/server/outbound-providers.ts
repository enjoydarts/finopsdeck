import { beginDigitalOcean, collectDigitalOceanOAuth } from './digitalocean-oauth.ts';
import { issuer as digitalOceanIssuer } from './digitalocean-http.ts';
import { collectGitHubApp, githubReadCredentials } from './github-app.ts';
export { ReauthorizationRequired } from './digitalocean-oauth.ts';

interface OutboundProvider {
  transport: string;
  authorize?: { readonly origin: string; readonly start: typeof beginDigitalOcean };
  setupAction?: string;
  setupFields?: readonly string[];
  setupDescriptionKey: 'connections.oauthPermissions' | 'connections.githubRegisterExplanation';
  failureKey: 'connections.oauthFailed' | 'connections.githubRegisterFailed';
  canceledKey: 'connections.oauthCanceled' | 'connections.githubRegisterCanceled';
  collect: typeof collectDigitalOceanOAuth | typeof collectGitHubApp;
  historyCredentials?: typeof githubReadCredentials;
}

export const outboundProviders = new Map<string, OutboundProvider>([
  ['digitalocean', {
    transport: 'digitalocean-mcp',
    authorize: { origin: digitalOceanIssuer, start: beginDigitalOcean },
    collect: collectDigitalOceanOAuth,
    setupDescriptionKey: 'connections.oauthPermissions',
    failureKey: 'connections.oauthFailed', canceledKey: 'connections.oauthCanceled'
  }],
  ['github', {
    transport: 'github-app', setupAction: '/oauth/connect/github', collect: collectGitHubApp,
    historyCredentials: githubReadCredentials,
    setupFields: ['organization'], setupDescriptionKey: 'connections.githubRegisterExplanation',
    failureKey: 'connections.githubRegisterFailed', canceledKey: 'connections.githubRegisterCanceled'
  }]
]);
