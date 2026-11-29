/** An embedding model as one function: text to a unit vector. */

import type { Transformers } from '../../utils/transformers-loader.js';
import { type EmbedderSpec, loadOptions, modelSource } from './models.js';

export type Embed = (text: string) => Promise<Float32Array>;

function unit(data: ArrayLike<number>): Float32Array {
  const v = new Float32Array(data);
  const norm = Math.hypot(...v);
  for (let i = 0; i < v.length; i++) v[i] /= norm;
  return v;
}

export async function loadEmbed(
  hf: Transformers,
  spec: EmbedderSpec,
  download = false,
): Promise<Embed> {
  const { name, from } = modelSource(spec, download);
  const options = { ...from, ...loadOptions(spec) };
  if (!spec.textOnly) {
    // The pipeline the product builds.
    const extract = await hf.pipeline('feature-extraction', name, options);
    return async (text) =>
      new Float32Array((await extract(text, { pooling: spec.pooling, normalize: true })).data);
  }
  // A multimodal model loaded as its card says for text only: without the
  // vision and audio configs their encoders are neither fetched nor loaded.
  const config = await hf.AutoConfig.from_pretrained(name, from);
  config.vision_config = null;
  config.audio_config = null;
  const model = await hf.AutoModel.from_pretrained(name, { ...options, config });
  const tokenizer = await hf.AutoTokenizer.from_pretrained(name, from);
  return async (text) => {
    const output = await model(await tokenizer([text], { truncation: true }));
    return unit(output.sentence_embedding.data);
  };
}
