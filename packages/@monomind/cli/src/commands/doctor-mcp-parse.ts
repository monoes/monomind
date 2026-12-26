/**
 * MCP config parsing helpers for doctor and `mcp verify`:
 * JSONC stripping (for opencode.json), Codex TOML `[mcp_servers.*]` parsing,
 * enabled/remote checks, and OpenCode array-command / environment normalization.
 */

/** Strip `//`, `/* ... *\/` comments and trailing commas outside JSON strings. */
export function stripJsonc(text: string): string {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
    } else if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      if (i < text.length) out += '\n';
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
    } else {
      out += ch;
    }
  }
  // Remove trailing commas before `}` or `]` outside strings.
  let clean = '';
  inStr = false;
  esc = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inStr) {
      clean += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      clean += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === '}' || out[j] === ']') continue;
    }
    clean += ch;
  }
  return clean;
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let esc = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && esc) {
        esc = false;
      } else if (quote === '"' && ch === '\\') {
        esc = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function parseTomlString(raw: string): string | undefined {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s) as string;
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  return undefined;
}

function parseTomlStringArray(raw: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'/g;
  for (const m of raw.matchAll(re)) {
    if (m[1] !== undefined) {
      try {
        out.push(JSON.parse(`"${m[1]}"`) as string);
      } catch {
        out.push(m[1]);
      }
    } else if (m[2] !== undefined) {
      out.push(m[2]);
    }
  }
  return out;
}

function splitTomlKeyPath(raw: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '.') {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/** Parse `[mcp_servers.<name>]` (and nested `[mcp_servers.<name>.env]` etc.) from TOML. */
export function parseCodexTomlMcp(
  text: string,
): Record<string, Record<string, unknown>> | undefined {
  const servers: Record<string, Record<string, unknown>> = {};
  const lines = text.split(/\r?\n/);
  let current: { name: string; subTable?: string } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const stripped = stripTomlComment(lines[i]).trim();
    if (!stripped) continue;

    if (stripped.startsWith('[') && !stripped.startsWith('[[')) {
      const endIdx = stripped.lastIndexOf(']');
      if (endIdx > 0) {
        const header = stripped.slice(1, endIdx).trim();
        const segments = splitTomlKeyPath(header);
        if (segments[0] === 'mcp_servers' && segments.length >= 2) {
          const name = segments[1];
          const subTable = segments[2];
          if (!servers[name]) servers[name] = {};
          current = { name, subTable };
        } else {
          current = null;
        }
      }
      continue;
    }

    if (!current) continue;
    const eq = stripped.indexOf('=');
    if (eq === -1) continue;
    const key = stripped
      .slice(0, eq)
      .trim()
      .replace(/^["']|["']$/g, '');
    let valRaw = stripped.slice(eq + 1).trim();

    // Support multiline arrays like `args = [\n  "-y",\n  "monomind"\n]`.
    if (valRaw.startsWith('[') && !valRaw.includes(']')) {
      while (i + 1 < lines.length && !valRaw.includes(']')) {
        i++;
        valRaw += ` ${stripTomlComment(lines[i]).trim()}`;
      }
    }

    const target = servers[current.name];
    if (current.subTable === 'env' || current.subTable === 'environment') {
      const str = parseTomlString(valRaw);
      if (str !== undefined) {
        const env = (target.env as Record<string, string> | undefined) ?? {};
        env[key] = str;
        target.env = env;
      }
      continue;
    }
    if (current.subTable) continue; // Ignore other nested subtables (e.g. headers)

    if (key === 'enabled') {
      if (valRaw === 'false') target.enabled = false;
      else if (valRaw === 'true') target.enabled = true;
    } else if (key === 'args' && valRaw.startsWith('[')) {
      target.args = parseTomlStringArray(valRaw);
    } else if (key === 'command' || key === 'url' || key === 'type') {
      const str = parseTomlString(valRaw);
      if (str !== undefined) target[key] = str;
    }
  }

  return Object.keys(servers).length > 0 ? servers : undefined;
}

export function isServerEnabled(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  return (entry as { enabled?: unknown }).enabled !== false;
}

export function findEnabledMonomindEntry(
  servers: unknown,
): { key: string; entry: Record<string, unknown> } | undefined {
  if (!servers || typeof servers !== 'object') return undefined;
  const map = servers as Record<string, unknown>;
  for (const key of ['monomind', 'monomind_alpha']) {
    if (key in map && isServerEnabled(map[key])) {
      return { key, entry: map[key] as Record<string, unknown> };
    }
  }
  return undefined;
}

export function hasDisabledMonomindEntry(servers: unknown): boolean {
  if (!servers || typeof servers !== 'object') return false;
  const map = servers as Record<string, unknown>;
  return ['monomind', 'monomind_alpha'].some((key) => key in map && !isServerEnabled(map[key]));
}

export function extractServerExec(entry: unknown): {
  command?: string;
  args: string[];
  env?: Record<string, string>;
  remote: boolean;
} {
  const server = (entry ?? {}) as {
    command?: unknown;
    args?: unknown;
    env?: unknown;
    environment?: unknown;
    type?: unknown;
    url?: unknown;
  };
  const rawEnv = server.env ?? server.environment;
  const env =
    rawEnv && typeof rawEnv === 'object' && !Array.isArray(rawEnv)
      ? (rawEnv as Record<string, string>)
      : undefined;

  if (Array.isArray(server.command) && server.command.length > 0) {
    const parts = server.command.map(String);
    return { command: parts[0], args: parts.slice(1), env, remote: false };
  }
  if (typeof server.command === 'string' && server.command.length > 0) {
    const args = Array.isArray(server.args) ? server.args.map(String) : [];
    return { command: server.command, args, env, remote: false };
  }
  const remote = server.type === 'remote' || typeof server.url === 'string';
  return { args: [], env, remote };
}
