import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { type KMSClient, GenerateDataKeyCommand, DecryptCommand } from '@aws-sdk/client-kms';

/**
 * Token vault (ARCHITECTURE §6, ADR 0006): envelope encryption. A per-operation AES-256-GCM data
 * key is minted and wrapped by KMS; only the wrapped key, IV, auth tag and ciphertext are stored.
 * The plaintext data key is zeroed after use and never persisted.
 */
export interface Vault {
  encrypt(plaintext: string): Promise<string>;
  decrypt(blob: string): Promise<string>;
}

const ALGO = 'aes-256-gcm';

export function createVault(opts: { kms: KMSClient; keyId: string }): Vault {
  return {
    async encrypt(plaintext) {
      const dk = await opts.kms.send(
        new GenerateDataKeyCommand({ KeyId: opts.keyId, KeySpec: 'AES_256' }),
      );
      if (!dk.Plaintext || !dk.CiphertextBlob) {
        throw new Error('KMS GenerateDataKey returned no key material');
      }
      const key = Buffer.from(dk.Plaintext);
      try {
        const iv = randomBytes(12);
        const cipher = createCipheriv(ALGO, key, iv);
        const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
        const tag = cipher.getAuthTag();
        return [
          Buffer.from(dk.CiphertextBlob).toString('base64'),
          iv.toString('base64'),
          tag.toString('base64'),
          ciphertext.toString('base64'),
        ].join('.');
      } finally {
        key.fill(0);
      }
    },

    async decrypt(blob) {
      const parts = blob.split('.');
      if (parts.length !== 4) throw new Error('malformed vault blob');
      const wrappedKey = Buffer.from(parts[0] as string, 'base64');
      const iv = Buffer.from(parts[1] as string, 'base64');
      const tag = Buffer.from(parts[2] as string, 'base64');
      const ciphertext = Buffer.from(parts[3] as string, 'base64');

      const dec = await opts.kms.send(new DecryptCommand({ CiphertextBlob: wrappedKey }));
      if (!dec.Plaintext) throw new Error('KMS Decrypt returned no key material');
      const key = Buffer.from(dec.Plaintext);
      try {
        const decipher = createDecipheriv(ALGO, key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      } finally {
        key.fill(0);
      }
    },
  };
}
