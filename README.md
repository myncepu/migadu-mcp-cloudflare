# Migadu MCP for Cloudflare Workers

**English** | [简体中文](README.zh-CN.md)

A TypeScript / Cloudflare Workers port of the mailbox management capabilities in [Michaelzag/migadu-mcp](https://github.com/Michaelzag/migadu-mcp). No Python, containers, database, or Durable Objects required. Based on upstream commit `7b61cb83331003335337dbb40a96e821a33765c0`; the original MIT license is preserved in [LICENSE](LICENSE).

## Features and verification status

- 35 mailbox management tools and one domain onboarding prompt. `/mcp` uses stateless Streamable HTTP with Bearer authentication.
- `/health` reports that the service is running; it does not validate Migadu credentials.
- TypeScript checks, protocol/API mapping tests, and outbound requests in the actual workerd runtime have been verified. Local tests use mocked responses and fake credentials.
- A private deployment has been tested against the real API, including temporary mailbox creation, updates, deletion, bidirectional email delivery, and tool calls through a Cloudflare MCP portal. Not every tool's write operations have been tested. Autoresponder and identity footer fields still need live verification.
- This repository provides self-hosting code and configuration examples. Deploy it to your own Cloudflare account with your own Migadu credentials. It does not include a shared service, real credentials, or private acceptance records.

## Differences from the Python upstream

This is a Workers port, not a drop-in replacement for the original Python package. It retains the 35 tool names, but parameters use an explicit `domain` and a single resource, such as `local_part` or `mailbox`. Implicit default domains, `target` address parsing, and batch `items` are not supported. Update fields are grouped under `settings`; agents should process batches one resource at a time and record each result.

The `domain_onboarding` prompt is retained. The original resource URIs, two other prompts, and output summarizer are not ported. Responses larger than 1 MiB produce an explicit error; query a specific resource instead.

| Category | Tools |
| --- | --- |
| Domains (8) | `list_domains`, `get_domain`, `create_domain`, `update_domain`, `get_domain_records`, `get_domain_diagnostics`, `activate_domain`, `get_domain_usage` |
| Mailboxes (7) | `list_mailboxes`, `get_mailbox`, `create_mailbox`, `update_mailbox`, `delete_mailbox`, `reset_mailbox_password`, `set_autoresponder` |
| Aliases (5) | `list_aliases`, `get_alias`, `create_alias`, `update_alias`, `delete_alias` |
| Send-as identities (5) | `list_identities`, `get_identity`, `create_identity`, `update_identity`, `delete_identity` |
| External forwarding (5) | `list_forwardings`, `get_forwarding`, `create_forwarding`, `update_forwarding`, `delete_forwarding` |
| Routing rules (5) | `list_rewrites`, `get_rewrite`, `create_rewrite`, `update_rewrite`, `delete_rewrite` |

API methods and fields were checked against the [official Migadu documentation](https://www.migadu.com/api/). Autoresponder and identity footer fields come from the community project and are not fully documented on the official page; verify them with a real account before enabling those features. This server does not read email messages, send email over SMTP, or write Cloudflare DNS records.

## Local development

Requires Node.js 22.12 or later. Dependency versions are pinned in the lockfile.

```sh
npm ci
cp .dev.vars.example .dev.vars
# Edit .dev.vars locally to add your credentials. This file is ignored by Git.
npm run dev
```

The local endpoint is `http://localhost:8787/mcp`. MCP clients must send `Authorization: Bearer <MCP_AUTH_TOKEN>`. Use the parameter schemas returned by `tools/list`. Server-to-server requests usually have no `Origin` header. Requests with an `Origin` must be same-origin or match an exact origin in the comma-separated `ALLOWED_ORIGINS` setting; wildcard CORS is not enabled.

```sh
npm run types
npm run typecheck
npm test
npm run build
```

`build` only runs `wrangler deploy --dry-run`; it does not deploy. The compatibility date is pinned to `2026-11-29`, which the installed workerd version supports, rather than derived from the local date or timezone.

## Deploy to Cloudflare

Before deploying, check that the Worker name `migadu-mcp` in `wrangler.jsonc` does not conflict with an existing service and that Wrangler is using the intended account.

Configure these three Worker secrets:

| Secret | Purpose |
| --- | --- |
| `MIGADU_EMAIL` | Email address of the Migadu administrator account |
| `MIGADU_API_KEY` | Dedicated API key created under Migadu My Account → API Keys |
| `MCP_AUTH_TOKEN` | Separate random token used by the portal to access this Worker; at least 32 characters. Do not reuse the Migadu API key. |

```sh
npx wrangler whoami
npx wrangler secret put MIGADU_EMAIL
npx wrangler secret put MIGADU_API_KEY
npx wrangler secret put MCP_AUTH_TOKEN
npm run deploy
```

Enter secrets at the interactive prompts, not in command arguments, Git, or chat. The Worker does not store mailbox passwords. Password-setting requests are passed directly to Migadu, and passwords and credentials are redacted from responses. `/mcp` returns 503 when credentials are not configured and 401 for an invalid access token.

After deployment, use the URL printed by Wrangler, such as `https://migadu-mcp.<your-subdomain>.workers.dev/mcp`. Bearer authentication is required; opening the URL in a regular browser is not an MCP call.

## Connect to a Cloudflare MCP portal

Follow the [Cloudflare MCP Portals documentation](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/):

1. Under Zero Trust → Access controls → MCP Portals → MCP servers, add an upstream server named Migadu with server ID `migadu` and the actual Worker `/mcp` URL.
2. Select Bearer authentication and enter `MCP_AUTH_TOKEN`. If using a custom header, set `Authorization: Bearer <MCP_AUTH_TOKEN>`. Keep the Migadu API key exclusively in Worker secrets.
3. Retain an access policy restricted to yourself and add the Ready upstream server to your existing portal. There is no need to create another portal or implement OAuth separately; clients continue to use the portal's existing sign-in flow.
4. Select the tools to expose through the portal. Anyone holding the Worker token can directly call all of its tools. Portal tool filtering is not per-tool authorization at the Worker. This version is intended for personal account administration, not multitenant hosting.
5. Reconnect or refresh tools in your client, then call `list_domains`, `get_domain`, and `get_domain_records` for read-only verification. Test writes afterward using an explicitly designated test domain and mailbox.

## Domain email setup workflow for agents

1. Inspect the domain and DNS to determine whether email hosting is already configured.
2. Call `create_domain({"domain":"example.com"})`; external DNS is used by default.
3. Call `get_domain_records({"domain":"example.com"})`.
4. Apply the returned verification, MX, SPF, DKIM, and DMARC records through your DNS management tools. This requires separate DNS write permissions. Inspect existing MX/SPF/DMARC records before making changes; do not blindly overwrite them.
5. Call `get_domain_diagnostics({"domain":"example.com"})`, then `activate_domain({"domain":"example.com"})` once DNS is ready. Although Migadu uses GET for activation, this tool is explicitly marked as a write operation.
6. Create the mailbox. For example, the following call sends a password setup invitation email and should only be made when the user has authorized that invitation:

```json
{
  "domain": "example.com",
  "local_part": "support",
  "name": "Customer Support",
  "password_method": "invitation",
  "password_recovery_email": "owner@example.com"
}
```

7. Verify the configuration with `get_mailbox`. Actual delivery requires a separate email test; domain activation alone does not prove that sending and receiving work.

Alias and rewrite destinations must be within the same domain. Use forwarding for external destinations. Creating a forwarding rule may send a confirmation email.

## Errors and access boundaries

- No automatic retries. A timeout or HTTP 500 can occur after a write has taken effect. Read the current state before deciding whether to retry. In particular, this port does not treat DELETE responses with HTTP 500 as success, unlike the upstream behavior.
- API requests have a 20-second timeout. MCP request bodies are limited to 64 KiB and upstream responses to 1 MiB. Error messages do not include raw upstream response bodies.
- Logs do not include request bodies, passwords, or authentication headers. Tool responses use `no-store` and prohibit search engine indexing.
- Deleting an entire domain is not supported because the official Migadu API does not provide that operation.
- Worker requests are billed to your Cloudflare account; Migadu usage counts toward your existing plan. Check your account plans and usage allowances.

## Sources

- [Community upstream and MIT license](https://github.com/Michaelzag/migadu-mcp/tree/7b61cb83331003335337dbb40a96e821a33765c0)
- [Migadu API](https://www.migadu.com/api/)
- [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)
- [Workers best practices](https://developers.cloudflare.com/workers/best-practices/)
