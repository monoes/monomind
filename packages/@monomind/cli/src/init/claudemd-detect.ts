/**
 * CLAUDE.md generator support: stack-convention detection used by the section generators.
 */

import { monomindDir } from '../utils/setup-dir.mjs';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { detectProjectProfile } from './shared-instructions-generator.js';

/** Build/test/lint commands and layout for the stack actually in the repo. */
export interface StackConventions {
  build: string;
  test: string;
  lint: string;
  srcDir: string;
  testDir: string;
}

/** The placeholder `npm init` writes for `scripts.test` — always fails. */
const NPM_INIT_TEST_STUB = /no test specified/;

function readPackageScripts(targetDir: string): Record<string, string> {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf-8'));
    const scripts = pkg?.scripts;
    return scripts && typeof scripts === 'object' ? scripts : {};
  } catch {
    return {};
  }
}

/** True when `.monomind/capabilities.json` lists `name` as active. */
export function isCapabilityActive(targetDir: string, name: string): boolean {
  try {
    const caps = JSON.parse(
      fs.readFileSync(path.join(monomindDir(targetDir), 'capabilities.json'), 'utf-8'),
    );
    return Array.isArray(caps?.active) && caps.active.includes(name);
  } catch {
    return false;
  }
}

/**
 * The File Organization and Build & Test sections used to prescribe `/src`
 * and npm unconditionally, which is wrong in every non-Node repo — GH #278
 * hit a Go project that got told to run `npm run build`. Reuse init's own
 * project detection, the same one that already labels
 * `.agents/shared_instructions.md` with "Stack: Go", instead of guessing.
 * A directory that isn't there is dropped rather than invented.
 */
export function detectStackConventions(targetDir: string): StackConventions {
  const profile = detectProjectProfile(targetDir);
  const layout = { srcDir: profile.srcDir, testDir: profile.testDir };
  switch (profile.language) {
    case 'go':
      return { build: 'go build ./...', test: 'go test ./...', lint: 'go vet ./...', ...layout };
    case 'rust':
      return { build: 'cargo build', test: 'cargo test', lint: 'cargo clippy', ...layout };
    case 'python':
      return { build: '', test: 'pytest', lint: 'ruff check .', ...layout };
    default: {
      const run =
        profile.packageManager === 'pnpm'
          ? 'pnpm'
          : profile.packageManager === 'yarn'
            ? 'yarn'
            : profile.packageManager === 'bun'
              ? 'bun'
              : 'npm';
      // GH #412: only name scripts package.json actually defines — `npm run
      // lint` in a project without a lint script is a command that fails.
      const scripts = readPackageScripts(targetDir);
      return {
        build: scripts.build ? `${run} run build` : '',
        test: scripts.test && !NPM_INIT_TEST_STUB.test(scripts.test) ? `${run} test` : '',
        lint: scripts.lint ? `${run} run lint` : '',
        ...layout,
      };
    }
  }
}
