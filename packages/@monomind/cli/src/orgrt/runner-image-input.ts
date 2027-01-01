/**
 * Pictures of `agent exec --attach` for the runtimes that are handed them as
 * image parts of the turn's first message (capability
 * `agent-exec-attach-images`): pi, pi-rpc and opencode, which is how most
 * OpenRouter models are reached. Only the attached files are read, and no tool
 * or file access is added. A model that cannot take images is refused: both
 * CLIs would otherwise put a placeholder text in the picture's place and let
 * the model answer without having seen it.
 */
import { readFileSync } from 'node:fs';
import { sniffMediaType } from './agent-exec-attach.js';

/** The turn's model cannot take a picture (`agent exec`: `unsupported`). */
export class ImageInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageInputError';
  }
}

export interface ImagePart {
  mimeType: string;
  /** base64, without a data: prefix. */
  data: string;
}

/** Read the attached pictures (already sniffed as images by execPrompt). */
export function readImageParts(paths: string[]): ImagePart[] {
  return paths.map((path) => {
    const bytes = readFileSync(path);
    const mimeType = sniffMediaType(bytes);
    if (!mimeType?.startsWith('image/')) throw new Error(`not an image: ${path}`);
    return { mimeType, data: bytes.toString('base64') };
  });
}

/** Check pi's own `get_state` model before a picture is sent to it. */
export function assertPiModelTakesImages(model: unknown): void {
  const m = model as { provider?: string; id?: string; input?: unknown } | undefined;
  if (Array.isArray(m?.input) && m.input.includes('image')) return;
  const name = m?.id ? `model ${m.provider}/${m.id}` : "pi's current model";
  throw new ImageInputError(
    `${name} cannot take image input (pi does not list "image" among its inputs)`,
  );
}

/** opencode `file` parts (data: URLs) for the pictures, and the model they
 *  were checked against: `model`, else opencode's configured default. */
export async function opencodeImageParts(client: any, model: string | undefined, paths: string[]) {
  let name = model;
  if (!name) {
    const cfg = await client.config.get();
    name = (cfg?.data ?? cfg)?.model;
  }
  const [providerID, ...rest] = name?.split('/') ?? [];
  const modelID = rest.join('/');
  if (!providerID || !modelID) {
    throw new ImageInputError(
      'cannot tell whether the model takes image input: name it as --model provider/model',
    );
  }
  const res = await client.config.providers();
  const providers: any[] = (res?.data ?? res)?.providers ?? [];
  const info = providers.find((p) => p?.id === providerID)?.models?.[modelID];
  if (info?.capabilities?.input?.image !== true) {
    throw new ImageInputError(
      `model ${name} cannot take image input (opencode does not list it with image input)`,
    );
  }
  return {
    model: { providerID, modelID },
    parts: readImageParts(paths).map(({ mimeType, data }, i) => ({
      type: 'file' as const,
      mime: mimeType,
      filename: `image-${i + 1}.${mimeType.slice('image/'.length)}`,
      url: `data:${mimeType};base64,${data}`,
    })),
  };
}
