import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decryptCredentials, digestToken, encryptCredentials, createToken, isToken, sameToken } from '../src/security.ts';
import { validatePreferences, actionOriginAccepted } from '../src/preferences.ts';

test('generates unique 256-bit tokens and compares their digests', async () => {
  const first = createToken();
  const second = createToken();
  assert.notEqual(first, second);
  assert.equal(isToken(first), true);
  assert.equal(isToken('password123'), false);
  assert.equal(await sameToken(first, await digestToken(first)), true);
  assert.equal(await sameToken(second, await digestToken(first)), false);
});

test('binds encrypted credentials to the connection and authenticates ciphertext', async () => {
  const key = createToken();
  const values = { apiKey: 'test-only example' };
  const first = await encryptCredentials(key, 'abc', values);
  const second = await encryptCredentials(key, 'abc', values);
  assert.notEqual(first, second);
  assert.equal(first.includes(values.apiKey), false);
  assert.deepEqual(await decryptCredentials(key, 'abc', first), values);
  await assert.rejects(decryptCredentials(key, 'different', first));
  await assert.rejects(decryptCredentials(createToken(), 'abc', first));
});

test('reads the existing v1 envelope wire format with native base64', async () => {
  const key = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
  const legacy = 'v1.KissLS4vMDEyMzQ1.kI05uk2gxc983LpgeJawfIevCe6nm7Cxai98cpzKmZdkPbAPc6K0RrVworcYaw';
  assert.equal(isToken(key), true);
  assert.deepEqual(await decryptCredentials(key, 'fixture', legacy), { apiKey: 'test-only fixture' });
});

test('independently validates locale, time zone and display currency', () => {
  assert.deepEqual(validatePreferences('ja', 'America/New_York', 'EUR'), {
    locale: 'ja', timeZone: 'America/New_York', displayCurrency: 'EUR'
  });
  assert.equal(validatePreferences('pt-BR', 'UTC', 'USD'), null);
  assert.equal(validatePreferences('pt', '+00:00', 'USD'), null);
  assert.equal(validatePreferences('en', 'UTC', 'ZZZ'), null);
});

test('rejects unsafe action origins and honors the configured origin', () => {
  assert.equal(actionOriginAccepted('https://app.example', 'https://app.example', 'https://app.example'), true);
  assert.equal(actionOriginAccepted('https://app.example', 'https://other.example', 'https://app.example'), false);
  assert.equal(actionOriginAccepted('https://other.example', 'https://other.example', 'https://app.example'), false);
  assert.equal(actionOriginAccepted(null, 'http://127.0.0.1:8787'), false);
});
