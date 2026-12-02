import { createHash, timingSafeEqual } from 'node:crypto';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { createServer } from './tools';

async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/health' && request.method === 'GET') return Response.json({ status: 'ok', service: 'migadu-mcp' });
  if (url.pathname !== '/mcp') return new Response('Not found', { status: 404 });
  if (!env.MCP_AUTH_TOKEN || env.MCP_AUTH_TOKEN.length < 32 || !env.MIGADU_EMAIL || !env.MIGADU_API_KEY) {
    return new Response('Service credentials are not configured', { status: 503 });
  }
  const supplied = request.headers.get('Authorization') ?? '';
  const hash = (value: string) => createHash('sha256').update(value).digest();
  if (!timingSafeEqual(hash(supplied), hash(`Bearer ${env.MCP_AUTH_TOKEN}`))) {
    return new Response('Unauthorized', { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="migadu-mcp"' } });
  }
  const origin = request.headers.get('Origin');
  const allowedOrigins = (env.ALLOWED_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean);
  if (origin && origin !== url.origin && !allowedOrigins.includes(origin)) {
    return new Response('Origin not allowed', { status: 403 });
  }
  // Stateless request/response MCP; no long-running server-initiated SSE stream.
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
  const server = createServer(env);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: 64 * 1024,
  });
  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    let response: Response;
    try {
      response = await handle(request, env);
    } catch {
      // Never log request bodies, Authorization headers, passwords or provider errors.
      console.error(JSON.stringify({ event: 'mcp_request_failed' }));
      response = new Response('Internal server error', { status: 500 });
    }
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('X-Robots-Tag', 'noindex, nofollow');
    return response;
  },
} satisfies ExportedHandler<Env>;
