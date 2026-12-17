/**
 * Doctor — the Stop hook's once-per-session request to record what the session
 * learned (#903). Mirrors the decision in .claude/helpers/handlers/
 * kg-distill-handler.cjs; a test runs both over the same environments.
 */

import type { HealthCheck } from './doctor-env-checks.js';

export interface KgNudgeState {
  on: boolean;
  /** Why, as the user would act on it. */
  reason: string;
}

const OFF_VALUES = new Set(['0', 'false', 'off', 'no']);

/** What the hook does in a session started with `env`. */
export function kgNudgeState(env: NodeJS.ProcessEnv = process.env): KgNudgeState {
  const setting = String(env.MONOMIND_KG_NUDGE ?? '')
    .trim()
    .toLowerCase();
  if (OFF_VALUES.has(setting)) return { on: false, reason: 'MONOMIND_KG_NUDGE=0 turns it off' };
  const ci = String(env.CI ?? '')
    .trim()
    .toLowerCase();
  const unattended = [
    env.MONOMIND_ORG_ROLE && 'MONOMIND_ORG_ROLE is set (an org role)',
    env.MONOMIND_ORG_NAME && 'MONOMIND_ORG_NAME is set (an org run)',
    env.MONOMIND_SDK_AGENT && 'MONOMIND_SDK_AGENT is set (an SDK agent)',
    env.MONOMIND_AGENT_EXEC && 'MONOMIND_AGENT_EXEC is set (an exec’d agent)',
    /^sdk/.test(env.CLAUDE_CODE_ENTRYPOINT ?? '') && 'a headless SDK session',
    ci !== '' && ci !== '0' && ci !== 'false' && 'CI is set',
  ].find(Boolean);
  if (unattended) return { on: false, reason: `unattended here: ${unattended}` };
  return {
    on: true,
    reason: setting ? 'MONOMIND_KG_NUDGE is set' : 'the default for interactive sessions',
  };
}

/** The state as one clause, e.g. for a doctor message. */
export function describeKgNudge(state: KgNudgeState = kgNudgeState()): string {
  return `once-per-session distil request is ${state.on ? 'on' : 'off'} (${state.reason})`;
}

export async function checkKgNudge(): Promise<HealthCheck> {
  const state = kgNudgeState();
  return {
    name: 'Session Distil Request',
    status: 'pass',
    message:
      `${describeKgNudge(state)}; costs one extra model turn at the end of a substantive ` +
      'interactive session, asked once',
  };
}
