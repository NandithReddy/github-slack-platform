import type { IncomingMessage } from 'node:http';

/**
 * Capture the raw request bytes before any parsing — re-encoding would break signature
 * verification (RESEARCH §1/§5). Enforce an edge size cap and a content-type allow-list
 * (ARCHITECTURE §6).
 */
export const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB edge cap
export const ALLOWED_CONTENT_TYPES = ['application/json', 'application/x-www-form-urlencoded'];

export class BodyError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'BodyError';
    this.status = status;
  }
}

export function contentTypeAllowed(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const base = contentType.split(';')[0]?.trim().toLowerCase();
  return base !== undefined && ALLOWED_CONTENT_TYPES.includes(base);
}

export async function readRawBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new BodyError(413, 'payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', (err: Error) => reject(new BodyError(400, err.message)));
  });
}
