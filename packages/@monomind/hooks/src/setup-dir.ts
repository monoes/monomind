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

function place(root: string, name: string): string {
  const setup = process.env.MONOMIND_SETUP_DIR;
  const project = process.env.MONOMIND_SETUP_PROJECT;
  const redirected = setup && project && isAbsolute(setup) && real(root) === real(project);
  return join(redirected ? setup : root, name);
}

export function monomindDir(root: string): string {
  return place(root, '.monomind');
}

export function swarmDir(root: string): string {
  return place(root, '.swarm');
}
