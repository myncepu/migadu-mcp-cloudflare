import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';

const env = {
  MIGADU_EMAIL: 'owner@example.com', MIGADU_API_KEY: 'test-provider-key',
  MCP_AUTH_TOKEN: 'test-portal-token-with-at-least-32-characters', ALLOWED_ORIGINS: '',
};
const headers = {
  Authorization: `Bearer ${env.MCP_AUTH_TOKEN}`, 'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-03-26',
};
async function rpc(method: string, params: unknown = {}) {
  const response = await worker.fetch(new Request('https://mcp.example.com/mcp', {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), env);
  expect(response.status).toBe(200);
  return response.json();
}
const call = (name: string, args: Record<string, unknown> = {}) => rpc('tools/call', { name, arguments: args });
const result = (body: { result: { content: { text: string }[] } }) => JSON.parse(body.result.content[0].text);
afterEach(() => vi.unstubAllGlobals());

describe('remote Migadu MCP contract', () => {
  it('fails closed before provider access for missing secrets, invalid token and an untrusted origin', async () => {
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    for (const [bindings, overrides, status] of [
      [{ ...env, MCP_AUTH_TOKEN: '' }, {}, 503],
      [env, { Authorization: 'Bearer wrong' }, 401],
      [env, { Origin: 'https://untrusted.example' }, 403],
    ] as const) {
      const response = await worker.fetch(new Request('https://mcp.example.com/mcp', { method: 'POST', headers: { ...headers, ...overrides }, body: '{}' }), bindings);
      expect(response.status).toBe(status);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('negotiates MCP, exposes 35 tools and labels domain activation as a write', async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'portal-test', version: '1' } });
    expect(init.result.serverInfo.name).toBe('migadu-mcp-cloudflare');
    const listed = await rpc('tools/list');
    expect(listed.result.tools).toHaveLength(35);
    expect(listed.result.tools.find((tool: { name: string }) => tool.name === 'activate_domain').annotations.readOnlyHint).toBe(false);
    const prompt = await rpc('prompts/get', { name: 'domain_onboarding', arguments: { domain: 'example.com' } });
    expect(prompt.result.messages[0].content.text).toContain('get_domain_diagnostics');
  });

  it('maps the domain onboarding and mailbox invitation flow to the official API', async () => {
    const seen: { url: string; method: string; body: unknown }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      expect(new Headers(init.headers).get('Authorization')).toBe(`Basic ${btoa(`${env.MIGADU_EMAIL}:${env.MIGADU_API_KEY}`)}`);
      seen.push({ url, method: init.method!, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return Response.json({ state: 'active' });
    }));
    for (const [name, args] of [
      ['create_domain', { domain: 'Example.com' }],
      ['get_domain_records', { domain: 'example.com' }],
      ['get_domain_diagnostics', { domain: 'example.com' }],
      ['activate_domain', { domain: 'example.com' }],
      ['create_mailbox', { domain: 'example.com', local_part: 'support', name: 'Support', password_method: 'invitation', password_recovery_email: 'owner@example.com' }],
    ] as const) expect((await call(name, args)).result.isError).not.toBe(true);
    expect(seen).toEqual([
      { url: 'https://api.migadu.com/v1/domains', method: 'POST', body: { name: 'example.com', hosted_dns: false, create_default_addresses: true } },
      { url: 'https://api.migadu.com/v1/domains/example.com/records', method: 'GET', body: undefined },
      { url: 'https://api.migadu.com/v1/domains/example.com/diagnostics', method: 'GET', body: undefined },
      { url: 'https://api.migadu.com/v1/domains/example.com/activate', method: 'GET', body: undefined },
      { url: 'https://api.migadu.com/v1/domains/example.com/mailboxes', method: 'POST', body: { local_part: 'support', name: 'Support', password_method: 'invitation', password_recovery_email: 'owner@example.com', is_internal: false } },
    ]);
  });

  it('rejects malformed resource paths, missing invitation data, and cross-domain aliases before any write', async () => {
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    for (const [name, args] of [
      ['get_domain', { domain: '../mailboxes' }],
      ['get_mailbox', { domain: 'example.com', local_part: '..' }],
      ['create_mailbox', { domain: 'example.com', local_part: 'support', name: 'Support', password_method: 'invitation' }],
      ['create_alias', { domain: 'example.com', local_part: 'support', destinations: ['owner@elsewhere.com'] }],
    ] as const) expect((await call(name, args)).result.isError).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses PATCH for domains, PUT for mailbox changes, CSV for aliases, and encoded forwarding addresses', async () => {
    const seen: { method: string; url: string; body: unknown }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      seen.push({ url, method: init.method!, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return Response.json({ success: true });
    }));
    await call('update_domain', { domain: 'example.com', settings: { description: 'Test' } });
    await call('update_mailbox', { domain: 'example.com', local_part: 'support', settings: { may_send: false } });
    await call('create_alias', { domain: 'example.com', local_part: 'info', destinations: ['support@example.com'] });
    await call('get_forwarding', { domain: 'example.com', mailbox: 'support', address: 'owner+mail@external.com' });
    await call('create_identity', { domain: 'example.com', mailbox: 'support', local_part: 'billing', name: 'Billing' });
    await call('update_rewrite', { domain: 'example.com', name: 'sales', settings: { destinations: ['support@example.com'], order_num: 2 } });
    expect(seen).toEqual([
      { method: 'PATCH', url: 'https://api.migadu.com/v1/domains/example.com', body: { description: 'Test' } },
      { method: 'PUT', url: 'https://api.migadu.com/v1/domains/example.com/mailboxes/support', body: { may_send: false } },
      { method: 'POST', url: 'https://api.migadu.com/v1/domains/example.com/aliases', body: { local_part: 'info', destinations: 'support@example.com', is_internal: false } },
      { method: 'GET', url: 'https://api.migadu.com/v1/domains/example.com/mailboxes/support/forwardings/owner%2Bmail%40external.com', body: undefined },
      { method: 'POST', url: 'https://api.migadu.com/v1/domains/example.com/mailboxes/support/identities', body: { local_part: 'billing', name: 'Billing', password_use: 'none' } },
      { method: 'PUT', url: 'https://api.migadu.com/v1/domains/example.com/rewrites/sales', body: { destinations: 'support@example.com', order_num: 2 } },
    ]);
  });

  it('does not expose credentials or treat ambiguous DELETE failures as success', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ password: 'new-secret', detail: `new-secret ${env.MIGADU_API_KEY}` }))
      .mockResolvedValueOnce(new Response(`error: ${env.MIGADU_API_KEY}`, { status: 500 }));
    vi.stubGlobal('fetch', fetch);
    const reset = await call('reset_mailbox_password', { domain: 'example.com', local_part: 'support', new_password: 'new-secret' });
    expect(result(reset)).toEqual({ password: '[REDACTED]', detail: '[REDACTED] [REDACTED]' });
    const deleted = await call('delete_mailbox', { domain: 'example.com', local_part: 'support' });
    expect(deleted.result.isError).toBe(true);
    expect(deleted.result.content[0].text).toContain('Write not confirmed');
    expect(JSON.stringify(deleted)).not.toContain(env.MIGADU_API_KEY);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
