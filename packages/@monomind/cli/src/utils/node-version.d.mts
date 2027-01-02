export interface ParsedNodeVersion {
  major: number;
  minor: number;
  patch: number;
}

export interface NodeEngineFloorCheck {
  ok: boolean;
  current: string;
  required: string;
  range: string;
  napi?: number;
}

export declare const MIN_NAPI_VERSION: number;
export declare const NODE_ENGINES_RANGE: string;
export declare const MIN_NODE_VERSION: string;
export declare const NODE_VERSION_FIX: string;

export declare function parseNodeVersion(version: string): ParsedNodeVersion | null;
export declare function checkNodeEngineFloor(
  version?: string,
  range?: string,
  napiVersion?: string | number,
): NodeEngineFloorCheck;
export declare function formatNodeVersionMessage(
  check: NodeEngineFloorCheck,
  context?: string,
): string;
export declare function assertNodeFloorForNativeSqlite(
  context?: string,
  version?: string,
  napiVersion?: string | number,
): void;
export declare function commandRequiresNativeSqlite(cliArgs: string[]): boolean;
