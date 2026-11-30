import os from 'node:os';
import path from 'node:path';
import fs from './project-fs.mjs';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function readJSON(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function readJSONL(filePath, last) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    const slice = last != null ? lines.slice(-last) : lines;
    return slice
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function countJSONLLines(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw.split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

function _fileExists(filePath) {
  try {
    fs.accessSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function fileStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function listDir(dirPath) {
  try {
    return fs.readdirSync(dirPath);
  } catch {
    return [];
  }
}

// Claude Code's per-project directory: every non-alphanumeric character of the
// project path becomes '-' ('/home/u/.monoagent/ws_1' -> '-home-u--monoagent-ws-1'),
// under $CLAUDE_CONFIG_DIR or ~/.claude.
function claudeProjectDir(projectDir) {
  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(configDir, 'projects', String(projectDir).replace(/[^A-Za-z0-9]/g, '-'));
}

export { _fileExists, claudeProjectDir, countJSONLLines, fileStat, listDir, readJSON, readJSONL };
