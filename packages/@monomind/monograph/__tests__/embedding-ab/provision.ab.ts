/**
 * The only step that uses the network: fetch the pinned model files into
 * `<MONOMIND_AB_DIR>/models`, check each large file against the repository's
 * checksum, and record the download size and licence metadata.
 */

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { expect, it } from 'vitest';
import { writeResult } from '../../../cli/src/__tests__/retrieval-ab/env.js';
import { MODELS, modelDir, spec } from './models.js';

const wanted = process.env.MG_AB_MODELS?.split(',') ?? Object.keys(MODELS);

interface Sibling {
  rfilename: string;
  size: number;
  lfs?: { sha256: string };
}

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

for (const key of wanted)
  it(`provisions ${key}`, async () => {
    const s = spec(key);
    const api = `https://huggingface.co/api/models/${s.id}/revision/${s.revision}?blobs=true`;
    const meta = (await (await fetch(api)).json()) as {
      cardData?: { license?: string };
      siblings: Sibling[];
    };
    let bytes = 0;
    for (const file of s.files) {
      const known = meta.siblings.find((f) => f.rfilename === file);
      expect(known, `${s.id} has no ${file}`).toBeDefined();
      const dest = join(modelDir(s), file);
      if (!existsSync(dest) || statSync(dest).size !== known!.size) {
        const res = await fetch(`https://huggingface.co/${s.id}/resolve/${s.revision}/${file}`);
        expect(res.ok, `${res.status} ${file}`).toBe(true);
        mkdirSync(dirname(dest), { recursive: true });
        await pipeline(Readable.fromWeb(res.body as never), createWriteStream(dest));
      }
      expect(statSync(dest).size, file).toBe(known!.size);
      if (known!.lfs) expect(await sha256(dest), file).toBe(known!.lfs.sha256);
      bytes += known!.size;
    }
    const result = { id: s.id, revision: s.revision, bytes, metadataLicense: meta.cardData?.license ?? null };
    console.log(key, result);
    writeResult(`provision-${key}`, result);
  });
