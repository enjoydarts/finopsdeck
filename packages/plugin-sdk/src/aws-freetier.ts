import { ProviderError } from './types.ts';
import { awsCostExplorerBody, awsCostExplorerEndpoint, type AwsCostExplorerInput } from './aws-cost-explorer.ts';

const encoder = new TextEncoder();
const region = 'us-east-1';
export const awsFreeTierOrigin = 'https://freetier.us-east-1.api.aws';

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function hash(text: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}

async function hmac(key: BufferSource, message: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(message));
}

/** Pure SigV4 calculation, exercised against AWS's published post-vanilla test vector. */
export async function awsSignature(
  secret: string,
  serviceName: string,
  timestamp: string,
  canonicalRequest: string
): Promise<string> {
  const day = timestamp.slice(0, 8);
  const scope = [day, region, serviceName, 'aws4_request'].join('/');
  const stringToSign = ['AWS4-HMAC-SHA256', timestamp, scope, await hash(canonicalRequest)].join('\n');
  const dateKey = await hmac(encoder.encode('AWS4' + secret), day);
  const regionKey = await hmac(dateKey, region);
  const serviceKey = await hmac(regionKey, serviceName);
  const signingKey = await hmac(serviceKey, 'aws4_request');
  return hex(await hmac(signingKey, stringToSign));
}

export async function awsAccountPlanRequest(
  url: URL,
  credentials: Record<string, string>,
  now = new Date(),
  operation: 'GetAccountPlanState' | 'GetFreeTierUsage' = 'GetAccountPlanState',
  nextToken?: string
): Promise<RequestInit> {
  if (url.href !== awsFreeTierOrigin + '/') throw new ProviderError('invalid_manifest');
  if (operation !== 'GetAccountPlanState' && operation !== 'GetFreeTierUsage') throw new ProviderError('invalid_manifest');
  if (nextToken !== undefined) {
    if (operation !== 'GetFreeTierUsage') throw new ProviderError('invalid_manifest');
    if (typeof nextToken !== 'string' || !nextToken.isWellFormed() || !nextToken.length || [...nextToken].length > 8192) {
      throw new ProviderError('unsupported_cursor');
    }
  }
  const target = 'AWSFreeTierService.' + operation;
  const body = operation === 'GetFreeTierUsage' ? JSON.stringify({maxResults:1000,nextToken}) : '{}';
  return signedJsonRequest(url,credentials,now,'freetier',target,'application/x-amz-json-1.0',body);
}

export function awsCostExplorerRequest(credentials: Record<string,string>, input: AwsCostExplorerInput, now: Date, token?: string) {
  return signedJsonRequest(new URL(awsCostExplorerEndpoint),credentials,now,'ce','AWSInsightsIndexService.GetCostAndUsage',
    'application/x-amz-json-1.1',awsCostExplorerBody(input,now,token));
}

async function signedJsonRequest(url: URL, credentials: Record<string,string>, now: Date, service: string,
  target: string, contentType: string, body: string): Promise<RequestInit> {
  if (!validAwsCredentials(credentials)) throw new ProviderError('invalid_credentials');
  const { accessKeyId, secretAccessKey, sessionToken } = credentials;
  // Sign at dispatch time. A delayed queue job retains its original observation timestamp.
  const timestamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  const headers: Record<string, string> = {
    'content-type': contentType,
    host: url.host,
    'x-amz-date': timestamp,
    'x-amz-target': target
  };
  if (sessionToken) headers['x-amz-security-token'] = sessionToken;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((name) => name + ':' + headers[name] + '\n').join('');
  const signedHeaders = names.join(';');
  const canonical = ['POST', '/', '', canonicalHeaders, signedHeaders, await hash(body)].join('\n');
  const signature = await awsSignature(secretAccessKey, service, timestamp, canonical);
  const scope = [timestamp.slice(0, 8), region, service, 'aws4_request'].join('/');
  headers.authorization =
    'AWS4-HMAC-SHA256 Credential=' +
    accessKeyId +
    '/' +
    scope +
    ', SignedHeaders=' +
    signedHeaders +
    ', Signature=' +
    signature;
  return { method: 'POST', body, headers };
}

export function validAwsCredentials({accessKeyId,secretAccessKey,sessionToken}:Record<string,string>):boolean {
  return typeof accessKeyId === 'string' && /^(?:AKIA|ASIA)[A-Z0-9]{16}(?![\s\S])/.test(accessKeyId)
    && typeof secretAccessKey === 'string' && /^[A-Za-z0-9+/=]{40}(?![\s\S])/.test(secretAccessKey)
    && (accessKeyId.startsWith('ASIA') === Boolean(sessionToken))
    && (sessionToken === undefined || (typeof sessionToken === 'string' && /^[\x21-\x7e]{1,4096}(?![\s\S])/.test(sessionToken)));
}

export function awsFreeTierError(type: unknown): ProviderError {
  const code = typeof type === 'string' ? type.split('#').at(-1)?.split(':')[0] : undefined;
  if (code === 'ThrottlingException') return new ProviderError('rate_limited');
  if (code && ['AccessDeniedException', 'ExpiredTokenException', 'InvalidSignatureException',
      'MissingAuthenticationTokenException', 'UnrecognizedClientException'].includes(code)) {
    return new ProviderError('unauthorized');
  }
  return new ProviderError('upstream_error');
}
