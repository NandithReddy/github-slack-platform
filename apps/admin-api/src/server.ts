import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { handleRequest } from './router.js';
import { json, type HttpResponse } from './http.js';
import type { AdminDeps } from './deps.js';

const MAX_BODY_BYTES = 1024 * 1024;

export function createAdminServer(deps: AdminDeps): Server {
  return createServer((req, res) => {
    void onRequest(req, res, deps);
  });
}

async function onRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AdminDeps,
): Promise<void> {
  try {
    const method = req.method ?? 'GET';
    const url = req.url ?? '/';
    const qIndex = url.indexOf('?');
    const path = qIndex === -1 ? url : url.slice(0, qIndex);
    const query = qIndex === -1 ? '' : url.slice(qIndex + 1);

    const rawBody = method === 'POST' || method === 'PUT' ? await readBody(req) : Buffer.alloc(0);

    const headers: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      headers[key.toLowerCase()] = Array.isArray(value) ? value.join(',') : value;
    }

    send(res, await handleRequest({ method, path, query, headers, rawBody }, deps));
  } catch (err) {
    deps.logger.error({ err }, 'admin-api unhandled error');
    send(res, json(500, { error: 'internal_error' }));
  }
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function send(res: ServerResponse, response: HttpResponse): void {
  res.writeHead(response.status, response.headers ?? {});
  res.end(response.body ?? '');
}
