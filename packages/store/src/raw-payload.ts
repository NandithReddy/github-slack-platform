import { type S3Client, PutObjectCommand } from '@aws-sdk/client-s3';

/**
 * Raw-payload persistence (ADR 0004). Small payloads stay inline (carried in the SQS message,
 * which is itself durable); payloads over the threshold are written to S3 *before* the gateway
 * acks, and the envelope carries an `s3://` reference.
 */
export const INLINE_MAX_BYTES = 200 * 1024;

export interface OffloadResult {
  /** `inline` or `s3://<bucket>/<key>`. */
  payloadRef: string;
  inline: boolean;
}

export interface RawPayloadStore {
  offloadIfLarge(key: string, bytes: Buffer): Promise<OffloadResult>;
}

export function createRawPayloadStore(opts: {
  client: S3Client;
  bucket: string;
  inlineMaxBytes?: number;
  keyPrefix?: string;
}): RawPayloadStore {
  const max = opts.inlineMaxBytes ?? INLINE_MAX_BYTES;
  const prefix = opts.keyPrefix ?? 'raw';

  return {
    async offloadIfLarge(key, bytes) {
      if (bytes.length <= max) {
        return { payloadRef: 'inline', inline: true };
      }
      const objectKey = `${prefix}/${key}`;
      await opts.client.send(
        new PutObjectCommand({
          Bucket: opts.bucket,
          Key: objectKey,
          Body: bytes,
          ContentType: 'application/json',
        }),
      );
      return { payloadRef: `s3://${opts.bucket}/${objectKey}`, inline: false };
    },
  };
}
