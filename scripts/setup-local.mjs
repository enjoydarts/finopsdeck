import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';

const directory = new URL('../.finopsdeck/', import.meta.url);
const secrets = new URL('../apps/web/.dev.vars', import.meta.url);
const key = new URL('local-admin-key', directory);
const token = () => randomBytes(32).toString('base64url');

await mkdir(directory, { recursive: true, mode: 0o700 });
try {
  await writeFile(secrets, `SETUP_TOKEN="${token()}"\nDATA_ENCRYPTION_KEY_V1="${token()}"\n`, { flag: 'wx', mode: 0o600 });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
try {
  await writeFile(key, token() + '\n', { flag: 'wx', mode: 0o600 });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
console.log('Setup token: apps/web/.dev.vars');
console.log('Administrator access key: .finopsdeck/local-admin-key');
