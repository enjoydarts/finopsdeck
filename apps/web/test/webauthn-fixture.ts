import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest();

export function authenticator(origin: string) {
  const rpID = new URL(origin).hostname;
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = keys.publicKey.export({ format: 'jwk' });
  const coseKey = isoCBOR.encode(new Map<number, number | Uint8Array>([
    [1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x!, 'base64url')], [-3, Buffer.from(y!, 'base64url')]
  ]));
  const credentialID = randomBytes(32);
  const id = credentialID.toString('base64url');
  function authData(flags: number, counter: number, rp = rpID) {
    const suffix = Buffer.alloc(5);
    suffix[0] = flags;
    suffix.writeUInt32BE(counter, 1);
    return Buffer.concat([hash(rp), suffix]);
  }
  return {
    id,
    register(challenge: string) {
      const credentialLength = Buffer.alloc(2);
      credentialLength.writeUInt16BE(credentialID.length);
      const auth = Buffer.concat([authData(0x45, 0), Buffer.alloc(16), credentialLength, credentialID, coseKey]);
      const attestation = isoCBOR.encode(new Map<string, string | Uint8Array | Map<string, string>>([
        ['fmt', 'none'], ['attStmt', new Map()], ['authData', auth]
      ]));
      return {
        id, rawId: id, type: 'public-key',
        response: {
          clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.create', origin, challenge })).toString('base64url'),
          attestationObject: Buffer.from(attestation).toString('base64url')
        }
      };
    },
    authenticate(challenge: string, userHandle: string, counter: number, options: { origin?: string; flags?: number; rpID?: string } = {}) {
      const client = Buffer.from(JSON.stringify({ type: 'webauthn.get', origin: options.origin ?? origin, challenge }));
      const auth = authData(options.flags ?? 5, counter, options.rpID);
      const signature = sign('sha256', Buffer.concat([auth, hash(client)]), keys.privateKey);
      return {
        id, rawId: id, type: 'public-key',
        response: {
          userHandle, clientDataJSON: client.toString('base64url'), authenticatorData: auth.toString('base64url'),
          signature: signature.toString('base64url')
        }
      };
    }
  };
}
