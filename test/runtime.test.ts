import { expect, it } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

it('can issue a Migadu request in the configured Workers runtime', async () => {
  const token = 'runtime-test-portal-token-at-least-32-chars';
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, scriptPath: 'dist/index.js', compatibilityDate: '2026-11-29', compatibilityFlags: ['nodejs_compat'],
    bindings: { MIGADU_EMAIL: 'test@example.com', MIGADU_API_KEY: 'fake-provider-key', MCP_AUTH_TOKEN: token, ALLOWED_ORIGINS: '' },
    outboundService: () => Response.json({ domains: [{ name: 'example.com', state: 'active' }] }),
  }));
  try {
    const response = await mf.dispatchFetch('https://mcp.example/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_domains', arguments: {} } }),
    });
    const body = await response.json();
    expect(body.result.isError).not.toBe(true);
    expect(JSON.parse(body.result.content[0].text)).toEqual({ domains: [{ name: 'example.com', state: 'active' }] });
  } finally {
    await mf.dispose();
  }
}, 20_000);
