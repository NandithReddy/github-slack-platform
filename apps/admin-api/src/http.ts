export interface HttpRequest {
  method: string;
  path: string;
  /** Raw query string (without the leading `?`). */
  query: string;
  headers: Record<string, string | undefined>;
  rawBody: Buffer;
}

export interface HttpResponse {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

export function json(status: number, body: unknown): HttpResponse {
  return { status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

export function redirect(location: string): HttpResponse {
  return { status: 302, headers: { location } };
}
