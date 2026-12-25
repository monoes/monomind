/**
 * Helper script generators: git hooks, session manager, agent router and
 * memory helper (fallback content for .claude/helpers/).
 */

import { monomindNpxArgs } from '../platform-adapters/renderers/mcp.js';

/**
 * Generate pre-commit hook script
 */
export function generatePreCommitHook(): string {
  return `#!/bin/bash
# Monomind Pre-Commit Hook
# Validates code quality before commit

set -e

echo "🔍 Running Monomind pre-commit checks..."

# Skip npx validation in offline mode (checks MONOMIND_OFFLINE env only)
_MONOMIND_OFFLINE_LC=$(printf '%s' "\${MONOMIND_OFFLINE:-}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')
if [ "$_MONOMIND_OFFLINE_LC" != "1" ] && [ "$_MONOMIND_OFFLINE_LC" != "true" ]; then
  # Get staged files
  STAGED_FILES=$(git diff --cached --name-only --diff-filter=ACM)

  # Run validation for each staged file
  for FILE in $STAGED_FILES; do
    if [[ "$FILE" =~ \\.(ts|js|tsx|jsx)$ ]]; then
      echo "  Validating: $FILE"
      npx @monomind/cli hooks pre-edit --file "$FILE" --validate-syntax 2>/dev/null || true
    fi
  done
fi

# Run tests if available
if [ -f "package.json" ] && grep -q '"test"' package.json; then
  echo "🧪 Running tests..."
  npm test --if-present 2>/dev/null || echo "  Tests skipped or failed"
fi

echo "✅ Pre-commit checks complete"
`;
}

/**
 * Generate post-commit hook script
 */
export function generatePostCommitHook(pin?: string): string {
  const npx = monomindNpxArgs(pin).join(' ');
  return `#!/bin/bash
# Monomind Post-Commit Hook
# Sends a commit notification (hooks notify)

COMMIT_HASH=$(git rev-parse HEAD)
COMMIT_MSG=$(git log -1 --pretty=%B)

echo "📊 Recording commit metrics..."

# Skip npx notification in offline mode (checks MONOMIND_OFFLINE env only)
_MONOMIND_OFFLINE_LC=$(printf '%s' "\${MONOMIND_OFFLINE:-}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')
if [ "$_MONOMIND_OFFLINE_LC" != "1" ] && [ "$_MONOMIND_OFFLINE_LC" != "true" ]; then
  # Notify monomind of commit
  ${npx} hooks notify \\
    --message "Commit: $COMMIT_MSG" \\
    --level info \\
    --metadata '{"hash": "'$COMMIT_HASH'"}' 2>/dev/null || true
fi

echo "✅ Commit recorded"
`;
}

/** The post-commit hook as releases before 2.35.0 wrote it, so an upgrade
 *  recognises an unedited copy. */
export function generatePostCommitHookBefore235(pin: string): string {
  return `#!/bin/bash
# Monomind Post-Commit Hook
# Sends a commit notification (hooks notify)

COMMIT_HASH=$(git rev-parse HEAD)
COMMIT_MSG=$(git log -1 --pretty=%B)

echo "📊 Recording commit metrics..."

# Notify monomind of commit
${monomindNpxArgs(pin).join(' ')} hooks notify \\
  --message "Commit: $COMMIT_MSG" \\
  --level info \\
  --metadata '{"hash": "'$COMMIT_HASH'"}' 2>/dev/null || true

echo "✅ Commit recorded"
`;
}

/**
 * Generate session manager script
 */
export function generateSessionManager(): string {
  return `#!/usr/bin/env node
/**
 * Monomind Session Manager
 * Handles session lifecycle: start, restore, end
 */

const fs = require('fs');
const path = require('path');

const SESSION_DIR = path.join(process.cwd(), '.monomind', 'sessions');
const SESSION_FILE = path.join(SESSION_DIR, 'current.json');

const commands = {
  start: () => {
    const sessionId = \`session-\${Date.now()}\`;
    const session = {
      id: sessionId,
      startedAt: new Date().toISOString(),
      cwd: process.cwd(),
      context: {},
      metrics: {
        edits: 0,
        commands: 0,
        tasks: 0,
        errors: 0,
      },
    };

    fs.mkdirSync(SESSION_DIR, { recursive: true });
    fs.writeFileSync(SESSION_FILE, JSON.stringify(session, null, 2));

    console.log(\`Session started: \${sessionId}\`);
    return session;
  },

  restore: () => {
    if (!fs.existsSync(SESSION_FILE)) {
      console.log('No session to restore');
      return null;
    }

    const session = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf-8'));
    session.restoredAt = new Date().toISOString();
    fs.writeFileSync(SESSION_FILE, JSON.stringify(session, null, 2));

    console.log(\`Session restored: \${session.id}\`);
    return session;
  },

  end: () => {
    if (!fs.existsSync(SESSION_FILE)) {
      console.log('No active session');
      return null;
    }

    const session = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf-8'));
    session.endedAt = new Date().toISOString();
    session.duration = Date.now() - new Date(session.startedAt).getTime();

    // Archive session
    const archivePath = path.join(SESSION_DIR, \`\${session.id}.json\`);
    fs.writeFileSync(archivePath, JSON.stringify(session, null, 2));
    fs.unlinkSync(SESSION_FILE);

    console.log(\`Session ended: \${session.id}\`);
    console.log(\`Duration: \${Math.round(session.duration / 1000 / 60)} minutes\`);
    console.log(\`Metrics: \${JSON.stringify(session.metrics)}\`);

    return session;
  },

  status: () => {
    if (!fs.existsSync(SESSION_FILE)) {
      console.log('No active session');
      return null;
    }

    const session = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf-8'));
    const duration = Date.now() - new Date(session.startedAt).getTime();

    console.log(\`Session: \${session.id}\`);
    console.log(\`Started: \${session.startedAt}\`);
    console.log(\`Duration: \${Math.round(duration / 1000 / 60)} minutes\`);
    console.log(\`Metrics: \${JSON.stringify(session.metrics)}\`);

    return session;
  },

  update: (key, value) => {
    if (!fs.existsSync(SESSION_FILE)) {
      console.log('No active session');
      return null;
    }

    const session = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf-8'));
    session.context[key] = value;
    session.updatedAt = new Date().toISOString();
    fs.writeFileSync(SESSION_FILE, JSON.stringify(session, null, 2));

    return session;
  },

  metric: (name) => {
    if (!fs.existsSync(SESSION_FILE)) {
      return null;
    }

    const session = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf-8'));
    if (session.metrics[name] !== undefined) {
      session.metrics[name]++;
      fs.writeFileSync(SESSION_FILE, JSON.stringify(session, null, 2));
    }

    return session;
  },
};

// CLI
const [,, command, ...args] = process.argv;

if (command && commands[command]) {
  commands[command](...args);
} else {
  console.log('Usage: session.js <start|restore|end|status|update|metric> [args]');
}

module.exports = commands;
`;
}

/**
 * Generate memory helper script
 */
export function generateMemoryHelper(): string {
  return `#!/usr/bin/env node
/**
 * Monomind Memory Helper
 * Simple key-value memory for cross-session context
 */

const fs = require('fs');
const path = require('path');

const MEMORY_DIR = path.join(process.cwd(), '.monomind', 'data');
const MEMORY_FILE = path.join(MEMORY_DIR, 'memory.json');

function loadMemory() {
  try {
    if (fs.existsSync(MEMORY_FILE)) {
      return JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf-8'));
    }
  } catch (e) {
    // Ignore
  }
  return {};
}

function saveMemory(memory) {
  fs.mkdirSync(MEMORY_DIR, { recursive: true });
  fs.writeFileSync(MEMORY_FILE, JSON.stringify(memory, null, 2));
}

const commands = {
  get: (key) => {
    const memory = loadMemory();
    const value = key ? memory[key] : memory;
    console.log(JSON.stringify(value, null, 2));
    return value;
  },

  set: (key, value) => {
    if (!key) {
      console.error('Key required');
      return;
    }
    // Reject prototype-pollution keys: \`memory[key] = value\` with key='__proto__'
    // performs a prototype-set, polluting Object.prototype for the process.
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      console.error('Forbidden key');
      process.exit(2);
    }
    const memory = loadMemory();
    Object.defineProperty(memory, key, { value, enumerable: true, configurable: true, writable: true });
    memory._updated = new Date().toISOString();
    saveMemory(memory);
    console.log(\`Set: \${key}\`);
  },

  delete: (key) => {
    if (!key) {
      console.error('Key required');
      return;
    }
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      console.error('Forbidden key');
      process.exit(2);
    }
    const memory = loadMemory();
    delete memory[key];
    saveMemory(memory);
    console.log(\`Deleted: \${key}\`);
  },

  clear: () => {
    saveMemory({});
    console.log('Memory cleared');
  },

  keys: () => {
    const memory = loadMemory();
    const keys = Object.keys(memory).filter(k => !k.startsWith('_'));
    console.log(keys.join('\\n'));
    return keys;
  },
};

// CLI
const [,, command, key, ...valueParts] = process.argv;
const value = valueParts.join(' ');

if (command && commands[command]) {
  commands[command](key, value);
} else {
  console.log('Usage: memory.js <get|set|delete|clear|keys> [key] [value]');
}

module.exports = commands;
`;
}
