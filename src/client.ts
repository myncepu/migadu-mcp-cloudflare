const API = 'https://api.migadu.com/v1';
const MAX_RESPONSE_BYTES = 1024 * 1024;

export class MigaduError extends Error {}

export class MigaduClient {
  constructor(private readonly env: Pick<Env, 'MIGADU_EMAIL' | 'MIGADU_API_KEY'>) {}

  async request(method: string, segments: string[], body?: Record<string, unknown>): Promise<unknown> {
    // The host and route structure come from tools, never from user-supplied URLs.
    const path = segments.map(encodeURIComponent).join('/');
    const credentials = btoa(`${this.env.MIGADU_EMAIL}:${this.env.MIGADU_API_KEY}`);
    let response: Response;
    try {
      response = await fetch(`${API}/${path}`, {
        method,
        headers: { Authorization: `Basic ${credentials}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        // Workers before fetch_redirect_error reject the "error" mode itself.
        // Manual keeps credentials on this origin; all 3xx fail response.ok below.
        redirect: 'manual',
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new MigaduError('Migadu request failed or timed out. For a write, the outcome is unknown; query the resource before retrying.');
    }
    if (!response.ok) {
      await response.body?.cancel();
      // Do not echo upstream error bodies: they can contain submitted passwords.
      throw new MigaduError(`Migadu HTTP ${response.status}. ${response.status === 422 ? 'Check domain DNS diagnostics and input fields.' : 'Check credentials, resource state and input fields.'} ${method !== 'GET' || segments.at(-1) === 'activate' ? 'Write not confirmed; query the resource before retrying.' : ''}`.trim());
    }
    const reader = response.body?.getReader();
    if (!reader) return { success: true };
    const decoder = new TextDecoder();
    let text = '';
    let length = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > MAX_RESPONSE_BYTES) {
          await reader.cancel();
          throw new MigaduError('Migadu response exceeds 1 MiB. Use a get tool for a specific resource; a write may already have succeeded.');
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      reader.releaseLock();
    }
    if (!text.trim()) return { success: true };
    try {
      return redact(JSON.parse(text), [this.env.MIGADU_API_KEY, credentials, ...secretValues(body)]);
    } catch {
      throw new MigaduError('Migadu returned an invalid JSON response. Query the resource before retrying a write.');
    }
  }
}

function secretValues(value: unknown): string[] {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => /password|token|secret|api_key/i.test(key) && typeof item === 'string' ? [item] : []);
}

function redact(value: unknown, secrets: string[]): unknown {
  if (typeof value === 'string') {
    return secrets.filter(Boolean).reduce((result, secret) => result.split(secret).join('[REDACTED]'), value);
  }
  if (Array.isArray(value)) return value.map(item => redact(item, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
      /^(password|new_password|api_key|token|secret|authorization)$/i.test(key) ? '[REDACTED]' : redact(item, secrets),
    ]));
  }
  return value;
}
