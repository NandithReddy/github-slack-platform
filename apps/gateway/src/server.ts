import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { readRawBody, contentTypeAllowed, BodyError } from './raw-body.js';
import { handleRequest } from './router.js';
import { json, type HttpResponse } from './http.js';
import type { GatewayDeps } from './deps.js';

export function createGatewayServer(deps: GatewayDeps): Server {
  return createServer((req, res) => {
    void onRequest(req, res, deps);
  });
}

async function onRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: GatewayDeps,
): Promise<void> {
  try {
    const method = req.method ?? 'GET';
    const path = (req.url ?? '/').split('?')[0] ?? '/';

    let rawBody = Buffer.alloc(0);
    if (method === 'POST') {
      if (!contentTypeAllowed(req.headers['content-type'])) {
        send(res, json(415, { error: 'unsupported_media_type' }));
        return;
      }
      rawBody = await readRawBody(req);
    }

    const headers: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      headers[key.toLowerCase()] = Array.isArray(value) ? value.join(',') : value;
    }

    send(res, await handleRequest({ method, path, headers, rawBody }, deps));
  } catch (err) {
    if (err instanceof BodyError) {
      send(res, json(err.status, { error: 'bad_body' }));
      return;
    }
    deps.logger.error({ err }, 'gateway unhandled error');
    send(res, json(500, { error: 'internal_error' }));
  }
}

function send(res: ServerResponse, response: HttpResponse): void {
  res.writeHead(response.status, response.headers ?? {});
  res.end(response.body ?? '');
}
