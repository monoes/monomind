// packages/@monomind/cli/__tests__/orgrt/auth-label-fatal-table.test.ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyAgentError } from '../../src/orgrt/agent-error-classify.js';
import {
  classifiedText,
  type ExecErrorCode,
  execErrorCode,
  UNCLASSIFIED_MARKER,
} from '../../src/orgrt/agent-exec-errors.js';
import { classifyStderr, isOrgFatalError } from '../../src/orgrt/kimicode-runner-parse.js';

const FAKE_KEY = ['sk', 'bad', '0000'].join('-');
const PI_429_LINE = readFileSync(
  join(__dirname, 'fixtures/pi-0.87/json-openrouter-429-retries.jsonl'),
  'utf8',
)
  .split('\n')
  .find((l) => l.includes('finalError'))!;

/** Exact replica of origin/main's execErrorCode + classifyStderr + classifyProviderLimit,
 *  used to verify that the table's recorded origin/main column is accurate. */
function originMainExecCode(fullMessage: string): ExecErrorCode {
  const msg = classifiedText(fullMessage);
  if (
    /\bmissing api key\b|\bno api key (?:found|configured)\b|\bno inference provider configured\b|\bno api keys or providers found\b/i.test(
      msg,
    )
  ) {
    return 'auth';
  }
  if (/auth_error|401|403/i.test(msg)) return 'auth';
  const rate =
    /rate[-_ ]?limit|too many requests|RateLimitError|resource[_ ]exhausted|\b(?:status|code|HTTP|error)\W{0,3}429\b|\b429\s*(?::|Too Many)|\(429\)|"code"\s*:\s*429/i.test(
      msg,
    );
  const quota =
    /usage limit|quota|billing|insufficient.*(?:balance|credit|funds)|payment required|out of credits|credits? (?:exhausted|depleted)|per[-_ ]day\b|daily (?:limit|quota|cap)/i.test(
      msg,
    );
  const perMin = /per[-_ ]?min(?:ute)?\b|PerMinute|\b[RT]PM\b/i.test(msg);
  if (rate && (!quota || perMin)) return 'rate-limited';
  if (quota) return 'quota';
  return 'runner-error';
}

interface TableRow {
  source: string;
  text: string;
  originMain: ExecErrorCode;
  expectedCode: ExecErrorCode;
  orgFatal: boolean;
  /** True when origin/main falsely matched 401/403 inside a longer number, address, or port. */
  embeddedDigits?: boolean;
}

const TABLE: TableRow[] = [
  // review2-org.md (Finding 3, Finding 4, Later)
  {
    source: 'review2: file ENOENT',
    text: "ENOENT: no such file or directory, open '/tmp/x/schema.json'",
    originMain: 'runner-error',
    expectedCode: 'runner-error',
    orgFatal: false,
  },
  {
    source: 'review2: codex stream disconnected + MCP not logged in',
    text: 'codex exec failed: stream disconnected before completion\nstderr: The linear MCP server is not logged in. Run `codex mcp login linear`',
    originMain: 'runner-error',
    expectedCode: 'runner-error',
    orgFatal: false,
  },
  {
    source: 'review2: 401 status code (no body)',
    text: '401 status code (no body)',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: false,
  },
  {
    source: 'review2: 401 No auth credentials found',
    text: '401 No auth credentials found',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: false,
  },
  {
    source: 'review2: 401 User not found.',
    text: '401 User not found.',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: false,
  },
  {
    source: 'review2: status_code=401',
    text: 'request failed with status_code=401',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: false,
  },
  {
    source: 'review2: statusCode: 401',
    text: 'ProviderError: statusCode: 401',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: false,
  },
  {
    source: 'review2: You are not logged into Antigravity.',
    text: 'You are not logged into Antigravity.',
    originMain: 'runner-error',
    expectedCode: 'auth',
    orgFatal: true,
  },

  // review1-org.md
  {
    source: 'review1: codex 429 retry limit',
    text: 'exceeded retry limit, last status: 429 Too Many Requests',
    originMain: 'rate-limited',
    expectedCode: 'rate-limited',
    orgFatal: false,
  },
  {
    source: 'review1: 401 token expired',
    text: '401 Unauthorized: token expired',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: false,
  },
  {
    source: 'review1: 3-hour usage window',
    text: "You've hit your usage limit. Try again in 3 hours.",
    originMain: 'quota',
    expectedCode: 'quota',
    orgFatal: false,
  },
  {
    source: 'review1: 401 inside 214013 token count',
    text: 'prompt is too long: 214013 tokens > 200000',
    originMain: 'auth',
    expectedCode: 'runner-error',
    orgFatal: false,
    embeddedDigits: true,
  },
  {
    source: 'review1: 403 inside port 4031',
    text: 'ETIMEDOUT 10.0.0.1:4031',
    originMain: 'auth',
    expectedCode: 'runner-error',
    orgFatal: false,
    embeddedDigits: true,
  },

  // agent-exec-error-code.test.ts
  {
    source: 'agent-exec-error-code: PiRpc missing API key',
    text: 'PiRpcAgentRunner: missing API key: set OPENAI_API_KEY for provider openai, or run `pi` then /login.',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: true,
  },
  {
    source: 'agent-exec-error-code: pi no API key found',
    text: 'pi reported an error: No API key found for the selected model.',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: true,
  },
  {
    source: 'agent-exec-error-code: no API key configured',
    text: 'Error: no API key configured for this provider',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: true,
  },
  {
    source: 'agent-exec-error-code: hermes no inference provider',
    text: "HermesAgentRunner: hermes chat failed (exit 1): No inference provider configured. Run 'hermes model' to choose a provider and model, or set an API key (OPENROUTER_API_KEY, OPENAI_API_KEY, etc.) in ~/.hermes/.env.",
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: true,
  },
  {
    source: 'agent-exec-error-code: hermes not configured yet',
    text: "HermesAgentRunner: hermes chat failed (exit 1): It looks like Hermes isn't configured yet -- no API keys or providers found.",
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: true,
  },
  {
    source: 'agent-exec-error-code: unclassified marker tail ignored',
    text: `X: turn failed${UNCLASSIFIED_MARKER}model said: 401 unauthorized, missing API key, 429`,
    originMain: 'runner-error',
    expectedCode: 'runner-error',
    orgFatal: false,
  },
  {
    source: 'agent-exec-error-code: cline 401 Unauthorized',
    text: 'ClineAgentRunner: cline failed (exit 1): 401 Unauthorized',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: false,
  },

  // agent-error-classify.test.ts
  {
    source: 'agent-error-classify: claude invalid API key',
    text: 'Invalid API key · Please run /login',
    originMain: 'runner-error',
    expectedCode: 'auth',
    orgFatal: true,
  },
  {
    source: 'agent-error-classify: claude not logged in',
    text: 'Not logged in · Please run /login',
    originMain: 'runner-error',
    expectedCode: 'auth',
    orgFatal: true,
  },
  {
    source: 'agent-error-classify: grok not signed in',
    text: 'Error: Not signed in. To authenticate without a browser, run:\n  grok login --device-code',
    originMain: 'runner-error',
    expectedCode: 'auth',
    orgFatal: true,
  },
  {
    source: 'agent-error-classify: codex 401 Unauthorized',
    text: 'CodexAgentRunner: codex exec failed (exit 1): 401 Unauthorized',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: false,
  },
  {
    source: 'agent-error-classify: crush no providers configured',
    text: "CrushAgentRunner: crush run failed (exit 1)\nstderr: No providers configured - please run 'crush' to set up a provider interactively.",
    originMain: 'runner-error',
    expectedCode: 'auth',
    orgFatal: true,
  },
  {
    source: 'agent-error-classify: HTTP 403 model unavailable on plan',
    text: 'HTTP 403: model claude-opus-5 is not available on your plan',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: false,
  },

  // provider-limit.test.ts
  {
    source: 'provider-limit: pi OpenRouter 429 fixture',
    text: PI_429_LINE,
    originMain: 'rate-limited',
    expectedCode: 'rate-limited',
    orgFatal: false,
  },
  {
    source: 'provider-limit: OpenRouter per-minute cap',
    text: 'Rate limit exceeded: free-models-per-min.',
    originMain: 'rate-limited',
    expectedCode: 'rate-limited',
    orgFatal: false,
  },
  {
    source: 'provider-limit: OpenRouter daily cap',
    text: 'Rate limit exceeded: free-models-per-day. Add 10 credits to unlock',
    originMain: 'quota',
    expectedCode: 'quota',
    orgFatal: false,
  },
  {
    source: 'provider-limit: OpenAI insufficient_quota',
    text: '429 insufficient_quota: You exceeded your current quota',
    originMain: 'quota',
    expectedCode: 'quota',
    orgFatal: false,
  },
  {
    source: 'provider-limit: auth_error 401',
    text: 'auth_error 401',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: false,
  },
  {
    source: 'provider-limit: bare 429 in counts',
    text: 'Tokens: 429 sent, 12 received. id 14290',
    originMain: 'runner-error',
    expectedCode: 'runner-error',
    orgFatal: false,
  },

  // CLI runner suites + daemon.test.ts + lifecycle-matrix.test.ts
  {
    source: 'cli-runners: auth_error: 401 Unauthorized',
    text: 'auth_error: 401 Unauthorized',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: false,
  },
  {
    source: 'hermes-runner: 401 unauthorized — run hermes setup',
    text: '401 unauthorized — run hermes setup',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: false,
  },
  {
    source: 'aider-runner: invalid x-api-key',
    text: 'AuthenticationError: litellm.AuthenticationError: AuthenticationError: invalid x-api-key',
    originMain: 'runner-error',
    expectedCode: 'auth',
    orgFatal: true,
  },
  {
    source: 'dsh-runner: MISSING_CREDENTIAL',
    text: 'dsh failed: MISSING_CREDENTIAL — export DEEPSEEK_API_KEY',
    originMain: 'runner-error',
    expectedCode: 'auth',
    orgFatal: true,
  },
  {
    source: 'daemon.test: simulated provider outage: 401 invalid api key',
    text: 'simulated provider outage: 401 invalid api key',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: false,
  },
  {
    source: 'lifecycle-matrix: invalid credentials, run login',
    text: 'Authentication failed: invalid credentials, run login',
    originMain: 'runner-error',
    expectedCode: 'auth',
    orgFatal: true,
  },

  // boss-fatal-classify.test.ts cases
  {
    source: 'boss-fatal-classify: claude missing CLI binary',
    text: 'Error: Claude Code executable not found at /usr/local/bin/claude',
    originMain: 'runner-error',
    expectedCode: 'runner-error',
    orgFatal: true,
  },
  {
    source: 'boss-fatal-classify: claude expired OAuth token (401)',
    text: 'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired. Please obtain a new token or refresh your existing token."}}',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: false,
  },
  {
    source: 'boss-fatal-classify: claude 529 overloaded',
    text: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    originMain: 'runner-error',
    expectedCode: 'runner-error',
    orgFatal: false,
  },
  {
    source: 'boss-fatal-classify: codex invalid API key (401)',
    text: `Incorrect API key provided: ${FAKE_KEY}. You can find your API key at https://platform.openai.com/account/api-keys. (code: invalid_api_key, status: 401)`,
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: true,
  },
  {
    source: 'boss-fatal-classify: codex revoked API key (401)',
    text: 'HTTP 401: This API key has been revoked.',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: true,
  },
  {
    source: 'boss-fatal-classify: antigravity not signed in',
    text: 'Error: not signed in — run `agy auth login` first',
    originMain: 'runner-error',
    expectedCode: 'auth',
    orgFatal: true,
  },
  {
    source: 'boss-fatal-classify: antigravity API_KEY_INVALID',
    text: 'API key not valid. Please pass a valid API key. (API_KEY_INVALID)',
    originMain: 'runner-error',
    expectedCode: 'auth',
    orgFatal: true,
  },
  {
    source: 'boss-fatal-classify: antigravity expired access token (HTTP 401)',
    text: 'UNAUTHENTICATED: Request had invalid authentication credentials. Access token expired. (HTTP 401)',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: false,
  },
  {
    source: 'boss-fatal-classify: kimi 401 invalid_authentication_error',
    text: "Error code: 401 - {'error': {'message': 'Invalid Authentication', 'type': 'invalid_authentication_error'}}",
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: true,
  },
  {
    source: 'boss-fatal-classify: kimi 214013 embedded digits',
    text: "Error code: 400 - {'error': {'message': 'Invalid request: Your request exceeded model token limit: 131072 (requested: 214013)', 'type': 'invalid_request_error'}}",
    originMain: 'auth',
    expectedCode: 'runner-error',
    orgFatal: false,
    embeddedDigits: true,
  },
  {
    source: 'boss-fatal-classify: vercel missing API key',
    text: 'VercelAgentRunner: missing API key for vendor "openai": set OPENAI_API_KEY or run `monomind providers configure -p openai`.',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: true,
  },
  {
    source: 'boss-fatal-classify: vercel 4010 embedded digits in 429 TPM',
    text: 'Rate limit reached for gpt-4o on tokens per min (TPM): Limit 30000, Requested 4010. Please try again in 4s. (HTTP 429)',
    originMain: 'auth',
    expectedCode: 'rate-limited',
    orgFatal: false,
    embeddedDigits: true,
  },
  {
    source: 'boss-fatal-classify: vercel 140300 embedded digits in 400 context limit',
    text: "This model's maximum context length is 128000 tokens. However, your messages resulted in 140300 tokens. (HTTP 400)",
    originMain: 'auth',
    expectedCode: 'runner-error',
    orgFatal: false,
    embeddedDigits: true,
  },
  {
    source: 'boss-fatal-classify: vercel bare HTTP 403 Forbidden',
    text: 'Upstream gateway returned HTTP 403 Forbidden',
    originMain: 'auth',
    expectedCode: 'auth',
    orgFatal: false,
  },
  // Colon-prefixed status tags, unspaced HTTP401, oauth_error, and address/port exclusions
  { source: 'colon prefix: server:401', text: 'server:401', originMain: 'auth', expectedCode: 'auth', orgFatal: false },
  { source: 'colon prefix: response:403', text: 'response:403', originMain: 'auth', expectedCode: 'auth', orgFatal: false },
  { source: 'colon prefix: failed:401 Unauthorized', text: 'failed:401 Unauthorized', originMain: 'auth', expectedCode: 'auth', orgFatal: false },
  { source: 'unspaced prefix: HTTP401', text: 'HTTP401', originMain: 'auth', expectedCode: 'auth', orgFatal: false },
  { source: 'prefixed tag: oauth_error', text: 'oauth_error', originMain: 'auth', expectedCode: 'auth', orgFatal: false },
  { source: 'address: IPv4 octet 401', text: 'EHOSTUNREACH 10.401.0.1:8080', originMain: 'auth', expectedCode: 'runner-error', orgFatal: false, embeddedDigits: true },
  { source: 'address: URL authority port 401', text: 'ECONNREFUSED http://server:401', originMain: 'auth', expectedCode: 'runner-error', orgFatal: false, embeddedDigits: true },
  { source: 'address: dotted host port 403', text: 'ECONNREFUSED api.example.com:403', originMain: 'auth', expectedCode: 'runner-error', orgFatal: false, embeddedDigits: true },
  { source: 'address: localhost port 401', text: 'ECONNREFUSED localhost:401', originMain: 'auth', expectedCode: 'runner-error', orgFatal: false, embeddedDigits: true },
  { source: 'address: IPv6 loopback port 401', text: 'ECONNREFUSED [::1]:401', originMain: 'auth', expectedCode: 'runner-error', orgFatal: false, embeddedDigits: true },
  { source: 'port: keyword port 403', text: 'listen EACCES: permission denied on port 403', originMain: 'auth', expectedCode: 'runner-error', orgFatal: false, embeddedDigits: true },
  { source: 'port: colon port:401', text: 'listen EACCES on port:401', originMain: 'auth', expectedCode: 'runner-error', orgFatal: false, embeddedDigits: true },
];

describe('auth label vs fatal flag parity table across existing tests and both reviews', () => {
  it.each(TABLE)(
    '$source -> originMain=$originMain, code=$expectedCode, orgFatal=$orgFatal',
    (row) => {
      expect(originMainExecCode(row.text)).toBe(row.originMain);
      const actualCode = execErrorCode(new Error(row.text), row.text).code;
      expect(actualCode).toBe(row.expectedCode);
      expect(isOrgFatalError(new Error(row.text), row.text)).toBe(row.orgFatal);

      if (row.originMain === 'auth' && !row.embeddedDigits) {
        expect(actualCode).toBe('auth');
      }
      if (row.expectedCode === 'auth') {
        const agentCls = classifyAgentError({ code: 'runner-error', message: row.text });
        expect(['auth', 'model_unavailable']).toContain(agentCls.status);
      }
      if (row.text.includes('outage') || row.text.includes('expired')) {
        expect(classifyStderr(row.text).fatal).toBe(false);
      }
    },
  );
});
