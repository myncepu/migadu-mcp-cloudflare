import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { MigaduClient, MigaduError } from './client';

const domain = z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i, 'Use a DNS domain, with IDNs in punycode').transform(value => value.toLowerCase());
const localPart = z.string().min(1).max(64).regex(/^[a-zA-Z0-9.!#$&'*+=?^_`{|}~-]+$/).refine(value => !value.startsWith('.') && !value.endsWith('.') && !value.includes('..'), 'Invalid local part');
const slug = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/);
const email = z.email();
const text = z.string().max(16_384);
const password = z.string().min(1).max(1024);
const destinations = z.array(email).min(1).max(100).describe('Destination mailbox addresses on the same domain; use forwarding for external domains');
const expiry = z.iso.date().refine(value => value > new Date().toISOString().slice(0, 10), 'Expiration must be in the future');
const optionalBool = z.boolean().optional();
const accessSettings = {
  name: text.optional(), may_send: optionalBool, may_receive: optionalBool,
  may_access_imap: optionalBool, may_access_pop3: optionalBool, may_access_managesieve: optionalBool,
};
const mailboxSettings = z.strictObject({
  ...accessSettings,
  spam_action: z.enum(['folder', 'reject', 'none']).optional(),
  spam_aggressiveness: z.enum(['default', 'low', 'normal', 'high', 'very_high']).optional(),
  sender_allowlist: text.optional(), sender_denylist: text.optional(), recipient_denylist: text.optional(),
}).refine(value => Object.keys(value).length > 0, 'Provide at least one setting');
const domainPath = (d: string) => ['domains', d];
const mailboxPath = (d: string, mailbox: string) => [...domainPath(d), 'mailboxes', mailbox];

export function createServer(env: Env): McpServer {
  const api = new MigaduClient(env);
  const server = new McpServer({ name: 'migadu-mcp-cloudflare', version: '0.1.0' }, {
    instructions: 'Manage Migadu hosting configuration. Every tool uses an explicit domain. DNS writes require a separate DNS provider tool. Mailbox invitations and forwardings can send emails. Do not retry an uncertain write before reading its current state. This server cannot read or send mailbox messages.',
  });

  function tool<S extends z.ZodRawShape>(name: string, description: string, shape: S,
    run: (args: z.output<z.ZodObject<S>>) => Promise<unknown>, mode: 'read' | 'create' | 'update' | 'delete' = 'read') {
    const schema = z.strictObject(shape);
    server.registerTool<z.ZodRawShape, typeof schema>(name, {
      description, inputSchema: schema,
      annotations: { readOnlyHint: mode === 'read', destructiveHint: mode === 'update' || mode === 'delete', idempotentHint: mode === 'read' || mode === 'delete', openWorldHint: true },
    }, async raw => {
      try {
        const result = await run(schema.parse(raw));
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error instanceof MigaduError ? error.message : 'Operation failed. Read the resource before retrying a write.' }] };
      }
    });
  }

  tool('list_domains', 'List domains accessible to the configured Migadu account.', {}, () => api.request('GET', ['domains']));
  tool('get_domain', 'Get a domain and its activation state.', { domain }, a => api.request('GET', domainPath(a.domain)));
  for (const suffix of ['records', 'diagnostics', 'usage'] as const) {
    const descriptions = {
      records: 'Get required MX, SPF, DKIM, DMARC and verification DNS records. Does not modify DNS.',
      diagnostics: 'Check domain DNS configuration and propagation before activation.',
      usage: 'Get domain message and storage usage; domain storage is reported in GB.',
    };
    tool(`get_domain_${suffix}`, descriptions[suffix], { domain }, a => api.request('GET', [...domainPath(a.domain), suffix]));
  }
  tool('create_domain', 'Add a domain to Migadu with external DNS (Cloudflare). Does not configure DNS.', {
    domain, create_default_addresses: z.boolean().default(true),
  }, a => api.request('POST', ['domains'], { name: a.domain, hosted_dns: false, create_default_addresses: a.create_default_addresses }), 'create');
  tool('update_domain', 'Update domain description or tags.', {
    domain, settings: z.strictObject({ description: text.optional(), tags: z.array(z.string().max(100)).max(100).optional() }).refine(value => Object.keys(value).length > 0),
  }, a => api.request('PATCH', domainPath(a.domain), a.settings), 'update');
  tool('activate_domain', 'WRITE operation: activate a domain after DNS diagnostics pass. Migadu uses GET for this mutation.', { domain },
    a => api.request('GET', [...domainPath(a.domain), 'activate']), 'update');

  tool('list_mailboxes', 'List mailboxes in a domain.', { domain }, a => api.request('GET', [...domainPath(a.domain), 'mailboxes']));
  tool('get_mailbox', 'Get mailbox configuration, not email messages.', { domain, local_part: localPart }, a => api.request('GET', mailboxPath(a.domain, a.local_part)));
  tool('create_mailbox', 'Create a mailbox. Invitation mode emails the owner a password setup link; password mode requires password.', {
    domain, local_part: localPart, name: text,
    password_method: z.enum(['password', 'invitation']), password: password.optional(), password_recovery_email: email.optional(),
    is_internal: z.boolean().default(false), forwarding_to: email.optional(),
  }, a => {
    if (a.password_method === 'invitation' ? !a.password_recovery_email || !!a.password : !a.password) {
      throw new MigaduError('Provide password for password mode, or password_recovery_email without password for invitation mode.');
    }
    const { domain: d, ...body } = a;
    return api.request('POST', [...domainPath(d), 'mailboxes'], body);
  }, 'create');
  tool('update_mailbox', 'Update mailbox access and spam settings.', { domain, local_part: localPart, settings: mailboxSettings },
    a => api.request('PUT', mailboxPath(a.domain, a.local_part), a.settings), 'update');
  tool('delete_mailbox', 'Permanently delete a mailbox and its contents.', { domain, local_part: localPart },
    a => api.request('DELETE', mailboxPath(a.domain, a.local_part)), 'delete');
  tool('reset_mailbox_password', 'Replace the mailbox login password.', { domain, local_part: localPart, new_password: password },
    a => api.request('PUT', mailboxPath(a.domain, a.local_part), { password: a.new_password }), 'update');
  tool('set_autoresponder', 'Configure automatic replies. Uses fields from the upstream community implementation; live support must be verified.', {
    domain, local_part: localPart, active: z.boolean(), subject: text.optional(), body: text.optional(), expires_on: expiry.optional(),
  }, a => api.request('PUT', mailboxPath(a.domain, a.local_part), {
    autorespond_active: a.active, autorespond_subject: a.subject, autorespond_body: a.body, autorespond_expires_on: a.expires_on,
  }), 'update');

  tool('list_aliases', 'List aliases (addresses without their own mailbox storage).', { domain }, a => api.request('GET', [...domainPath(a.domain), 'aliases']));
  tool('get_alias', 'Get one alias.', { domain, local_part: localPart }, a => api.request('GET', [...domainPath(a.domain), 'aliases', a.local_part]));
  tool('create_alias', 'Create an alias pointing to mailboxes in the same domain.', { domain, local_part: localPart, destinations, is_internal: z.boolean().default(false) }, a => {
    checkDestinations(a.domain, a.destinations);
    return api.request('POST', [...domainPath(a.domain), 'aliases'], { local_part: a.local_part, destinations: a.destinations.join(','), is_internal: a.is_internal });
  }, 'create');
  tool('update_alias', 'Replace the destinations of an alias.', { domain, local_part: localPart, destinations }, a => {
    checkDestinations(a.domain, a.destinations);
    return api.request('PUT', [...domainPath(a.domain), 'aliases', a.local_part], { destinations: a.destinations.join(',') });
  }, 'update');
  tool('delete_alias', 'Delete an alias and stop delivery through it.', { domain, local_part: localPart }, a => api.request('DELETE', [...domainPath(a.domain), 'aliases', a.local_part]), 'delete');

  const identityBase = { domain, mailbox: localPart };
  const identityPath = (a: { domain: string; mailbox: string }) => [...mailboxPath(a.domain, a.mailbox), 'identities'];
  tool('list_identities', 'List send-as identities on a mailbox.', identityBase, a => api.request('GET', identityPath(a)));
  tool('get_identity', 'Get one send-as identity.', { ...identityBase, local_part: localPart }, a => api.request('GET', [...identityPath(a), a.local_part]));
  tool('create_identity', 'Create a send-as identity. none = no login, mailbox = parent password, custom = own password.', {
    ...identityBase, local_part: localPart, name: text, password_use: z.enum(['none', 'mailbox', 'custom']).default('none'), password: password.optional(),
  }, a => {
    if ((a.password_use === 'custom') !== !!a.password) throw new MigaduError('Supply password exactly when password_use is custom.');
    const { domain: _domain, mailbox: _mailbox, ...body } = a;
    return api.request('POST', identityPath(a), body);
  }, 'create');
  tool('update_identity', 'Update send-as identity access or footer settings.', {
    ...identityBase, local_part: localPart, settings: z.strictObject({ ...accessSettings, footer_active: optionalBool, footer_plain_body: text.optional(), footer_html_body: text.optional() }).refine(value => Object.keys(value).length > 0),
  }, a => api.request('PUT', [...identityPath(a), a.local_part], a.settings), 'update');
  tool('delete_identity', 'Delete one send-as identity.', { ...identityBase, local_part: localPart }, a => api.request('DELETE', [...identityPath(a), a.local_part]), 'delete');

  const forwardingBase = { domain, mailbox: localPart };
  const forwardingPath = (a: { domain: string; mailbox: string }) => [...mailboxPath(a.domain, a.mailbox), 'forwardings'];
  tool('list_forwardings', 'List external delivery copies and their confirmation status.', forwardingBase, a => api.request('GET', forwardingPath(a)));
  tool('get_forwarding', 'Get one external forwarding.', { ...forwardingBase, address: email }, a => api.request('GET', [...forwardingPath(a), a.address]));
  tool('create_forwarding', 'Create an external delivery copy. Migadu can send a confirmation email to the destination.', {
    ...forwardingBase, address: email, expires_on: expiry.optional(), remove_upon_expiry: optionalBool,
  }, a => {
    const { domain: _domain, mailbox: _mailbox, ...body } = a;
    return api.request('POST', forwardingPath(a), body);
  }, 'create');
  tool('update_forwarding', 'Update external forwarding activation or expiry.', {
    ...forwardingBase, address: email, settings: z.strictObject({ is_active: optionalBool, expires_on: expiry.optional(), remove_upon_expiry: optionalBool }).refine(value => Object.keys(value).length > 0),
  }, a => api.request('PUT', [...forwardingPath(a), a.address], a.settings), 'update');
  tool('delete_forwarding', 'Delete an external forwarding.', { ...forwardingBase, address: email }, a => api.request('DELETE', [...forwardingPath(a), a.address]), 'delete');

  const rewritePath = (d: string) => [...domainPath(d), 'rewrites'];
  tool('list_rewrites', 'List pattern-based routing rules.', { domain }, a => api.request('GET', rewritePath(a.domain)));
  tool('get_rewrite', 'Get a routing rule by slug.', { domain, name: slug }, a => api.request('GET', [...rewritePath(a.domain), a.name]));
  tool('create_rewrite', 'Create a pattern routing rule, with destinations in the same domain.', { domain, name: slug, local_part_rule: text, destinations }, a => {
    checkDestinations(a.domain, a.destinations);
    return api.request('POST', rewritePath(a.domain), { name: a.name, local_part_rule: a.local_part_rule, destinations: a.destinations.join(',') });
  }, 'create');
  tool('update_rewrite', 'Update or rename a pattern routing rule.', {
    domain, name: slug, settings: z.strictObject({ name: slug.optional(), local_part_rule: text.optional(), destinations: destinations.optional(), order_num: z.number().int().min(0).optional() }).refine(value => Object.keys(value).length > 0),
  }, a => {
    if (a.settings.destinations) checkDestinations(a.domain, a.settings.destinations);
    return api.request('PUT', [...rewritePath(a.domain), a.name], { ...a.settings, destinations: a.settings.destinations?.join(',') });
  }, 'update');
  tool('delete_rewrite', 'Delete a pattern routing rule.', { domain, name: slug }, a => api.request('DELETE', [...rewritePath(a.domain), a.name]), 'delete');

  server.registerPrompt('domain_onboarding', {
    description: 'Steps to configure a new domain with Migadu and an external DNS provider.', argsSchema: { domain },
  }, ({ domain: d }) => ({ messages: [{ role: 'user', content: { type: 'text', text:
    `Set up ${d}: inspect existing DNS and mail hosting first; create_domain; get_domain_records; apply the returned records through the DNS provider without blindly replacing existing MX/SPF/DMARC; get_domain_diagnostics; activate_domain after checks pass; create the requested mailbox or alias. Invitations and external forwardings can email recipients. Report DNS activation separately from actual send/receive delivery verification.`,
  } }] }));
  return server;
}

function checkDestinations(d: string, addresses: string[]): void {
  if (addresses.some(address => address.slice(address.lastIndexOf('@') + 1).toLowerCase() !== d)) {
    throw new MigaduError('Aliases and rewrite destinations must be in the same domain. Use mailbox forwarding for external delivery.');
  }
}
