/**
 * #868: `monomind init --setup-dir` keeps .monomind/ and .swarm/ outside the
 * project. Only the project named by MONOMIND_SETUP_PROJECT is redirected.
 */
import { realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function isSetupProject(root: string): boolean {
  const setup = process.env.MONOMIND_SETUP_DIR;
  const project = process.env.MONOMIND_SETUP_PROJECT;
  return Boolean(setup && project && isAbsolute(setup) && real(root) === real(project));
}

function place(root: string, name: string): string {
  return join(isSetupProject(root) ? (process.env.MONOMIND_SETUP_DIR as string) : root, name);
}

export function monomindDir(root: string): string {
  return place(root, '.monomind');
}

export function swarmDir(root: string): string {
  return place(root, '.swarm');
}

/** The assistant files monomind installed (skills, agents, helpers). */
export function claudeDir(root: string): string {
  return place(root, '.claude');
}
