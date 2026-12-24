// packages/@monomind/cli/src/orgrt/vercel-session-store.ts
/**
 * VercelSessionStore — persists Vercel conversation history for resume.
 *
 * The Vercel AI SDK is stateless: streamText/generateText don't persist
 * conversation history server-side (unlike Claude Agent SDK's session ID).
 * To support checkpoint/resume, we serialize the message array to disk and
 * reload it on the next run when a session ID is provided.
 *
 * Session IDs are role-scoped and stable: a new UUID is minted per role per
 * org (not per result), persisted in the filename, and reused across restarts
 * via the `resume` argument. This matches the AgentRunner contract where
 * session.ts carries `resumeSessionId` across maxTurns restarts and
 * checkpoint-ops.ts persists it to `runtime.json`.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeJsonFileAtomic } from '../shared/json-file.js';
import type { VercelMessage } from './vercel-history.js';

export type { VercelMessage };

export interface VercelSessionScope {
  profile?: string;
  conversation?: string;
}

export class VercelSessionStore {
  readonly sessionId: string;
  private readonly filePath: string;

  constructor(orgDir: string, roleId: string, sessionId?: string, scope?: VercelSessionScope) {
    this.sessionId = sessionId ?? `${roleId}-${crypto.randomUUID()}`;
    const hasScope = Boolean(scope?.profile || scope?.conversation);
    const sessionsDir = hasScope
      ? path.join(
          orgDir,
          'sessions',
          'serve',
          crypto
            .createHash('sha256')
            .update(JSON.stringify([scope?.profile ?? '', scope?.conversation ?? '']))
            .digest('hex')
            .slice(0, 16),
        )
      : path.join(orgDir, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const safeId = this.sessionId.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '_');
    this.filePath = path.join(sessionsDir, `${safeId || 'session'}.json`);
  }

  async load(): Promise<VercelMessage[]> {
    try {
      const data = await fs.promises.readFile(this.filePath, 'utf8');
      return JSON.parse(data) as VercelMessage[];
    } catch {
      return [];
    }
  }

  /** Saved whole: growth is bounded by compaction (vercel-history.ts), which
   *  cuts only where no tool call loses its result. Atomic (temp file and
   *  rename): it is saved after every step, and a file cut off by a kill
   *  would load as an empty history. */
  async save(messages: VercelMessage[]): Promise<void> {
    writeJsonFileAtomic(this.filePath, messages);
  }
}
