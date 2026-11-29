const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function unbase64url(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replaceAll('-', '+').replaceAll('_', '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

export function isToken(value: unknown): value is string {
  return typeof value === 'string' && tokenPattern.test(value) && unbase64url(value).length === 32 && base64url(unbase64url(value)) === value;
}

export function createToken(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function digestToken(token: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(token))));
}

export async function sameToken(token: unknown, digest: string): Promise<boolean> {
  if (!isToken(token) || !isToken(digest)) return false;
  const candidate = await digestToken(token);
  let difference = 0;
  for (let index = 0; index < digest.length; index += 1) {
    difference |= digest.charCodeAt(index) ^ candidate.charCodeAt(index);
  }
  return difference === 0;
}

async function encryptionKey(key: string): Promise<CryptoKey> {
  if (!isToken(key)) throw new Error('Missing or invalid credential encryption key');
  return crypto.subtle.importKey('raw', unbase64url(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function credentialContext(connectionId: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(`finopsdeck:credentials:v1:${connectionId}`);
}

export async function encryptCredentials(key: string, connectionId: string, values: Record<string, string>): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: credentialContext(connectionId) },
    await encryptionKey(key),
    encoder.encode(JSON.stringify(values))
  );
  return `v1.${base64url(iv)}.${base64url(new Uint8Array(ciphertext))}`;
}

export async function decryptCredentials(key: string, connectionId: string, encrypted: string): Promise<Record<string, string>> {
  const [version, iv, ciphertext, extra] = encrypted.split('.');
  if (version !== 'v1' || !iv || !ciphertext || extra !== undefined) throw new Error('Invalid credential envelope');
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: unbase64url(iv), additionalData: credentialContext(connectionId) },
    await encryptionKey(key),
    unbase64url(ciphertext)
  );
  const result: unknown = JSON.parse(decoder.decode(plaintext));
  if (typeof result !== 'object' || result === null || Array.isArray(result) ||
    Object.values(result).some((value) => typeof value !== 'string')) {
    throw new Error('Invalid credentials');
  }
  return result as Record<string, string>;
}
