/** The repository import-resolution.test.ts (#875) builds. */

const fn = (name: string, extra = ''): string => `export function ${name}() {${extra}}\n`;

export const RESOLUTION_REPO: Record<string, string> = {
  'package.json': '{ "name": "repo", "private": true, "workspaces": ["apps/*"] }',
  'pnpm-workspace.yaml': "packages:\n  # libraries\n  - 'modules/*'\n  - '!modules/skipped'\n",
  'src/impl.ts': `${fn('viaBarrel')}${fn('viaStar')}${fn('viaAlias')}export default function viaDefault() {}
`,
  'src/barrel.ts': "export { viaBarrel } from './impl.js';\n",
  // A module that exports nothing must not make the star export beside it ambiguous.
  'src/star.ts': "export * from './effects.js';\nexport * from './impl.js';\n",
  'src/effects.ts': 'register();\nfunction register() {}\n',
  'src/api-object.ts': 'export const version = 1;\nexport default { send() {} };\n',
  'src/main.ts': `import { viaBarrel } from './barrel.js';
import { viaStar } from './star.js';
import { viaAlias as renamed } from './impl.js';
import fallback from './impl.js';
import api from './api-object.js';

export function main() {
  viaBarrel();
  viaStar();
  renamed();
  fallback();
  api.send();
}
`,
  'src/barrel2.ts': `export { viaBarrel as twice } from './barrel.js';
import { viaAlias } from './impl.js';
export { viaAlias as listed };
export { default as chosen } from './impl.js';
export * as grouped from './star.js';
export * from './loop.js';
`,
  'src/loop.ts': "export * from './barrel2.js';\n",
  'src/chain.ts': "export * from './loop.js';\n",
  'src/chain-caller.ts': `import { chosen, grouped, listed, twice } from './chain.js';

export function chain() {
  twice();
  listed();
  chosen();
  grouped.viaStar();
}
`,
  'src/other.ts': fn('pick') + fn('viaStar') + fn('join'),
  'src/dynamic.ts': `export async function destructured() {
  const { viaBarrel, viaAlias: renamed } = await import('./barrel2-direct.js');
  viaBarrel();
  renamed();
}
export async function namespace() {
  const loaded = await import('./star.js');
  loaded.viaStar();
}
export async function inline() {
  (await import('./barrel.js')).viaBarrel();
  const pick = (await import('./other.js')).pick;
  pick();
}
export function thenned() {
  import('./impl.js').then(({ viaAlias }) => viaAlias());
  return import('./impl.js').then((m) => m.viaStar());
}
export async function together() {
  const [{ viaBarrel }, other] = await Promise.all([import('./impl.js'), import('./other.js')]);
  viaBarrel();
  other.pick();
}
let lazy: typeof import('./impl.js') | undefined;
export async function assigned() {
  lazy ??= await import('./impl.js');
  lazy.default();
}
export async function caught() {
  const safe = await import('./impl.js').catch(() => null);
  safe.viaStar();
}
`,
  'src/barrel2-direct.ts': "export * from './impl.js';\n",
  'src/scoped.ts': `export async function fromImpl() {
  const { viaStar } = await import('./impl.js');
  viaStar();
}
export async function fromOther() {
  const { viaStar } = await import('./other.js');
  viaStar();
}
export function unbound() {
  viaStar();
}
`,
  'src/common.cjs': `function helper() {}
function other() {}
module.exports = { helper, other };
`,
  'src/legacy.cjs': `const { helper } = require('./common.cjs');
const common = require('./common.cjs');

function legacy() {
  helper();
  common.other();
}
`,
  'src/external.ts': `import { join } from 'node:path';
import path from 'node:path';
import { pick } from './other.js';

export function useExternal() {
  join('a', 'b');
  path.pick();
  pick();
}
`,
  'src/types-only.ts': `import type { pick } from './other.js';
export let loaded: typeof import('./impl.js') | undefined;
export let value: import('./star.js').Missing;
`,
  'src/untraced.ts': fn('asCallback'),
  'src/escaped.ts': fn('hidden'),
  'src/passes.ts': `import { asCallback } from './untraced.js';

export async function passes(items: string[]) {
  items.map(asCallback);
  register(await import('./escaped.js'));
}
function register(module: unknown) {}
`,
  'tests/dynamic.test.ts': `import { twice } from '../src/chain.js';
vi.mock('../src/other.js', () => ({}));

export async function check() {
  const { viaStar } = await import('../src/impl.js');
  viaStar();
  twice();
}
`,
  'modules/lib/package.json':
    '{ "name": "@repo/lib", "exports": { ".": "./lib/main.ts", "./more/*": "./lib/more/*.ts" } }',
  'modules/lib/lib/main.ts': fn('greet'),
  'modules/lib/lib/more/wave.ts': fn('wave'),
  'modules/built/package.json': `{
  "name": "@repo/built",
  "main": "dist/src/index.js",
  "exports": {
    ".": { "types": "./dist/src/index.d.ts", "import": "./dist/src/index.js" },
    "./tool": { "import": "./dist/src/extra/tool.js" }
  }
}`,
  'modules/built/src/index.ts': fn('built'),
  'modules/built/src/extra/tool.ts': fn('tool'),
  'tsconfig.base.json': `{
  // shared aliases
  "compilerOptions": { "baseUrl": ".", "paths": { "~lib/*": ["apps/web/src/lib/*"], }, },
}`,
  'apps/web/package.json': '{ "name": "web", "private": true }',
  'apps/web/tsconfig.json': '{ "extends": "../../tsconfig.base.json", "include": ["src/**/*"] }',
  'apps/web/src/lib/debounce.ts': fn('debounce'),
  'apps/web/src/main.ts': `import { built } from '@repo/built';
import { tool } from '@repo/built/tool';
import { greet } from '@repo/lib';
import { wave } from '@repo/lib/more/wave';
import { debounce } from '~lib/debounce';

export function boot() {
  built();
  tool();
  greet();
  wave();
  debounce();
}
`,
};
