// Where the CLI's dashboard clients may send anything, and how. There is one
// implementation, the hook helpers' utils/token-files.cjs and
// utils/dashboard-link.cjs, loaded here from the copy this package ships.
import { existsSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

type Signalled = { signal?: AbortSignal };

export interface DashboardRequest extends Signalled {
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}

/** One connection to a dashboard that proved itself on it (dashboard-link.cjs). */
export interface DashboardSession {
  origin: string;
  token: string;
  identity: { pid?: number; dir?: string };
  send(request: DashboardRequest): Promise<IncomingMessage>;
  request(request: DashboardRequest): Promise<{ status: number; text: string }>;
  close(): void;
}

export interface DashboardPoster {
  /** The status code, or null when nothing was delivered. Never rejects. */
  post(path: string, body?: string, options?: Signalled): Promise<number | null>;
  close(): void;
}

interface DashboardLink {
  dashboardTokens(dirs: string[], origin: string): string[];
  openDashboard(
    origin: string,
    tokens: string[],
    options?: Signalled,
  ): Promise<DashboardSession | null>;
  dashboardPoster(dirs: string[], url: string): DashboardPoster;
  isOwnDashboard(origin: string, options?: Signalled): Promise<boolean>;
}

interface TokenFiles {
  loopbackOrigin(raw: unknown): string;
}

const HERE = dirname(fileURLToPath(import.meta.url));
/** src/utils → ../.. is the package root; dist/src/utils → ../../.. */
const ROOTS = [join(HERE, '..', '..'), join(HERE, '..', '..', '..')];

function helper<T>(name: string): T {
  const file = ROOTS.map((root) => join(root, '.claude', 'helpers', 'utils', name)).find((f) =>
    existsSync(f),
  );
  if (!file) throw new Error(`${name} not found in the monomind package`);
  return createRequire(import.meta.url)(file) as T;
}

const link = () => helper<DashboardLink>('dashboard-link.cjs');

/** The origin of `raw` when it is an http(s) address of this machine's loopback
 *  interface without credentials, else ''. */
export const loopbackOrigin = (raw: unknown): string =>
  helper<TokenFiles>('token-files.cjs').loopbackOrigin(raw);

/** The tokens for `origin`'s port held in the `.monomind` directories `dirs`. */
export const dashboardTokens = (dirs: string[], origin: string): string[] =>
  link().dashboardTokens(dirs, origin);

/** A session with the dashboard at `origin` once it has proven itself, or null
 *  (nothing but a challenge sent). Rejects when nothing answers. */
export const openDashboard: DashboardLink['openDashboard'] = (origin, tokens, options) =>
  link().openDashboard(origin, tokens, options);

/** Whether `origin` proves it is this user's dashboard, of any project.
 *  Rejects when nothing answers. */
export const isOwnDashboard: DashboardLink['isOwnDashboard'] = (origin, options) =>
  link().isOwnDashboard(origin, options);

/** Posts to the proven dashboard at `url` paired with `dirs`. */
export const dashboardPoster = (dirs: string[], url: string): DashboardPoster =>
  link().dashboardPoster(dirs, url);
