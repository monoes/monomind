/**
 * #868: `monomind init --setup-dir` keeps .monomind/ and .swarm/ outside the
 * project. Only the project named by MONOMIND_SETUP_PROJECT is redirected.
 *
 * This is the CLI's one resolver; a .mjs so the dashboard's .mjs files can
 * import it too. Never join '.monomind' or '.swarm' onto a project path by hand
 * (tests/repo/setup-dir-joins.test.ts).
 */
import { realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

function real(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function isSetupProject(root) {
  const setup = process.env.MONOMIND_SETUP_DIR;
  const project = process.env.MONOMIND_SETUP_PROJECT;
  return Boolean(setup && project && isAbsolute(setup) && real(root) === real(project));
}

function place(root, name) {
  return join(isSetupProject(root) ? process.env.MONOMIND_SETUP_DIR : root, name);
}

export function monomindDir(root) {
  return place(root, '.monomind');
}

export function swarmDir(root) {
  return place(root, '.swarm');
}

/** The assistant files monomind installed (skills, agents, helpers). */
export function claudeDir(root) {
  return place(root, '.claude');
}
