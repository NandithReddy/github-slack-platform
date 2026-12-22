import { describe, it, expect } from 'vitest';
import { createKmsClient } from '../src/client.js';
import { createVault } from '../src/vault.js';

const endpoint = process.env['AWS_ENDPOINT_URL'];
const suite = endpoint ? describe : describe.skip;

suite('token vault (LocalStack KMS)', () => {
  const kms = createKmsClient({
    region: process.env['AWS_REGION'] ?? 'us-east-1',
    endpoint,
    accessKeyId: process.env['AWS_ACCESS_KEY_ID'] ?? 'test',
    secretAccessKey: process.env['AWS_SECRET_ACCESS_KEY'] ?? 'test',
  });
  const vault = createVault({ kms, keyId: 'alias/ghsp-tenant' });

  it('round-trips a token through envelope encryption', async () => {
    const token = 'xoxb-super-secret-bot-token';
    const blob = await vault.encrypt(token);

    expect(blob).not.toContain(token);
    expect(blob.split('.')).toHaveLength(4);
    expect(await vault.decrypt(blob)).toBe(token);
  });

  it('produces distinct ciphertext for the same plaintext (random data key + IV)', async () => {
    const a = await vault.encrypt('same');
    const b = await vault.encrypt('same');
    expect(a).not.toBe(b);
    expect(await vault.decrypt(a)).toBe('same');
    expect(await vault.decrypt(b)).toBe('same');
  });
});
