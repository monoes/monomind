/**
 * Pictures of `agent exec --attach` for the runtimes that are handed them as
 * image parts of the turn's first message (capability
 * `agent-exec-attach-images`): pi, pi-rpc and opencode, which is how most
 * OpenRouter models are reached. Only the attached files are read, and no tool
 * or file access is added. When the active model cannot take images (or cannot
 * be determined) or a file is not a valid image, no image part is sent and the
 * turn proceeds with the file path in the prompt text, just as before.
 */
import { readFileSync } from 'node:fs';
import { isValidImageBytes, sniffMediaType } from './agent-exec-attach.js';

export interface ImagePart {
  mimeType: string;
  /** base64, without a data: prefix. */
  data: string;
}

export interface OpencodeFilePart {
  type: 'file';
  mime: string;
  filename: string;
  url: string;
}

interface ModelRef {
  providerID: string;
  modelID: string;
}

/** Read and validate attached pictures, skipping unreadable or corrupt files. */
export function readImageParts(paths: string[]): ImagePart[] {
  const parts: ImagePart[] = [];
  for (const path of paths) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(path);
    } catch {
      continue;
    }
    if (!isValidImageBytes(bytes)) continue;
    const mimeType = sniffMediaType(bytes);
    if (!mimeType?.startsWith('image/')) continue;
    parts.push({ mimeType, data: bytes.toString('base64') });
  }
  return parts;
}

/** Whether pi's own `get_state` model takes image input. Returns false for
 *  text-only models, missing state, or provider `unknown` (e.g. no creds). */
export function piModelTakesImages(model: unknown): boolean {
  const m = model as { provider?: string; id?: string; input?: unknown } | undefined;
  if (!m || m.provider === 'unknown') return false;
  return Array.isArray(m.input) && m.input.includes('image');
}

function parseModelRef(raw: unknown): ModelRef | undefined {
  if (typeof raw === 'string') {
    const slash = raw.indexOf('/');
    if (slash <= 0 || slash === raw.length - 1) return undefined;
    return { providerID: raw.slice(0, slash), modelID: raw.slice(slash + 1) };
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as { providerID?: unknown; modelID?: unknown };
    if (
      typeof obj.providerID === 'string' &&
      obj.providerID &&
      typeof obj.modelID === 'string' &&
      obj.modelID
    ) {
      return { providerID: obj.providerID, modelID: obj.modelID };
    }
  }
  return undefined;
}

/** Resolve the model opencode will use for this turn without pinning it:
 *  explicit `--model`, else the default agent's model (config or
 *  `app.agents()`), else the resumed session's last message model, else
 *  `config.model`. */
async function resolveOpencodeModel(
  client: any,
  opts: { model?: string; resumedSessionId?: string },
): Promise<ModelRef | undefined> {
  const explicit = parseModelRef(opts.model);
  if (explicit) return explicit;

  let cfg: any;
  try {
    const res = await client.config?.get?.();
    cfg = res?.data ?? res;
  } catch {
    cfg = undefined;
  }

  const agentName: string =
    typeof cfg?.default_agent === 'string' && cfg.default_agent ? cfg.default_agent : 'build';
  const cfgAgentModel = parseModelRef(
    cfg?.agent?.[agentName]?.model ?? cfg?.mode?.[agentName]?.model,
  );
  if (cfgAgentModel) return cfgAgentModel;

  if (typeof client.app?.agents === 'function') {
    try {
      const res = await client.app.agents();
      const agents: any[] = res?.data ?? res ?? [];
      if (Array.isArray(agents)) {
        const agent = agents.find((a) => a?.name === agentName);
        const agentModel = parseModelRef(agent?.model);
        if (agentModel) return agentModel;
      }
    } catch {
      /* fall through to session / config model */
    }
  }

  if (opts.resumedSessionId && typeof client.session?.messages === 'function') {
    try {
      const res = await client.session.messages({ path: { id: opts.resumedSessionId } });
      const list: any[] = res?.data ?? res ?? [];
      if (Array.isArray(list)) {
        for (let i = list.length - 1; i >= 0; i--) {
          const info = list[i]?.info;
          const ref = parseModelRef(info?.model) ?? parseModelRef(info);
          if (ref) return ref;
        }
      }
    } catch {
      /* fall through to config.model */
    }
  }

  return parseModelRef(cfg?.model);
}

/** opencode `file` parts (data: URLs) for valid pictures when the turn's
 *  resolved model takes image input; otherwise an empty list so the turn
 *  proceeds with the file paths in the prompt text. */
export async function opencodeImageParts(
  client: any,
  opts: { model?: string; resumedSessionId?: string; paths: string[] },
): Promise<OpencodeFilePart[]> {
  const ref = await resolveOpencodeModel(client, opts);
  if (!ref) return [];
  let providers: any[];
  try {
    const res = await client.config.providers();
    providers = (res?.data ?? res)?.providers ?? [];
  } catch {
    return [];
  }
  const info = providers.find((p) => p?.id === ref.providerID)?.models?.[ref.modelID];
  if (info?.capabilities?.input?.image !== true) return [];
  return readImageParts(opts.paths).map(({ mimeType, data }, i) => ({
    type: 'file' as const,
    mime: mimeType,
    filename: `image-${i + 1}.${mimeType.slice('image/'.length)}`,
    url: `data:${mimeType};base64,${data}`,
  }));
}
