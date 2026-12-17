'use strict';
// #868: `monomind init --setup-dir` keeps .monomind/ and .swarm/ outside the
// project. Only the project named by MONOMIND_SETUP_PROJECT is redirected.
const fs = require('fs');
const path = require('path');

function real(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

function isSetupProject(root) {
  const setup = process.env.MONOMIND_SETUP_DIR;
  const project = process.env.MONOMIND_SETUP_PROJECT;
  return Boolean(setup && project && path.isAbsolute(setup) && real(root) === real(project));
}

function place(root, name) {
  return path.join(isSetupProject(root) ? process.env.MONOMIND_SETUP_DIR : root, name);
}

module.exports = {
  claudeDir: (root) => place(root, '.claude'),
  isSetupProject,
  monomindDir: (root) => place(root, '.monomind'),
  swarmDir: (root) => place(root, '.swarm'),
};
