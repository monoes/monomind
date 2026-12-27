export interface BrowserConfig {
  /** CDP port. 0 lets Chrome bind a free one (requires `userDataDir`); the
   *  port it bound is launchBrowser's return value. */
  port?: number;
  /** Fail fast if `port` is occupied by anything other than an attachable
   *  Chrome, instead of scanning forward to the next free port. Default false
   *  (scan) — set true for callers that treat the occupied-port error as a
   *  signal rather than consuming launchBrowser's returned port. */
  strictPort?: boolean;
  headless?: boolean;
  executablePath?: string;
  userDataDir?: string;
  /** The caller created `userDataDir` for this launch alone (the CLI's
   *  session profile), so monobrowse deletes it when the browser closes,
   *  like the default profile. Only honoured for a directory that matches
   *  monobrowse's own tmpdir naming; any other `userDataDir` is never
   *  deleted. */
  ownsUserDataDir?: boolean;
  args?: string[];
  /** Milliseconds to wait for the launched Chrome to open its CDP port
   *  before giving up. Default 10000 — raise this for environments where
   *  process spawn is consistently slower (e.g. constrained CI runners). */
  launchTimeoutMs?: number;
}

export interface SessionState {
  targetId: string;
  sessionId: string;
  url: string;
  title: string;
  cookies: CdpCookie[];
  localStorage?: Record<string, string>;
  sessionStorage?: Record<string, string>;
}

export interface CdpCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

export interface ElementRef {
  ref: string;
  role: string;
  name: string;
  description?: string;
  placeholder?: string;
  value?: string;
  disabled?: boolean;
  checked?: boolean;
  expanded?: boolean;
  nodeId: number;
  backendDOMNodeId?: number;
  objectId?: string;
}

export interface SnapshotOptions {
  interactiveOnly?: boolean;
  compact?: boolean;
  maxDepth?: number;
  selector?: string;
}

export interface SnapshotResult {
  text: string;
  refs: Map<string, ElementRef>;
  url: string;
  title: string;
}

export interface ClickOptions {
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  modifiers?: number;
  force?: boolean;
}

export interface WaitOptions {
  timeout?: number;
  url?: string;
  text?: string;
  selector?: string;
  load?: 'load' | 'networkidle' | 'domcontentloaded';
}

export interface NetworkRoute {
  pattern: string;
  action: 'abort' | 'fulfill' | 'continue';
  response?: {
    status?: number;
    headers?: Record<string, string>;
    body?: string;
  };
}

export interface ViewportSize {
  width: number;
  height: number;
}

export interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

export interface CdpCommand {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

export interface CdpResponse {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
  sessionId?: string;
}

export interface BrowserSession {
  targetId: string;
  sessionId: string;
  refs: Map<string, ElementRef>;
  routes: NetworkRoute[];
  viewport: ViewportSize;
}

export const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'combobox',
  'listbox',
  'checkbox',
  'radio',
  'slider',
  'spinbutton',
  'searchbox',
  'option',
  'menuitem',
  'tab',
  'switch',
  'treeitem',
  'menuitemcheckbox',
  'menuitemradio',
  'row',
  'gridcell',
  'cell',
  'columnheader',
  'rowheader',
  'scrollbar',
]);

export const CHROME_EXECUTABLES = [
  // macOS — Chrome
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  // macOS — Edge
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  // Linux — Chrome
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
  // Linux — Edge
  '/usr/bin/microsoft-edge',
  '/usr/bin/microsoft-edge-stable',
  // Windows — Chrome
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  // Windows — Edge (pre-installed on all Windows 10/11 machines)
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
