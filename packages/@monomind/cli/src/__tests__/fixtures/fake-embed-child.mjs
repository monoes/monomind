// Speaks the embedding child protocol (memory/embed-child.ts) without a model:
// texts about the same topic get the same vector. A text containing CRASH kills
// the process, as a native onnxruntime abort would.
import { createInterface } from 'node:readline';

const TOPICS = [/ship|release|deploy/i, /refund|money back/i, /pricing|report/i];

function vectorFor(text) {
  const vector = new Float32Array(TOPICS.length + 1);
  const topic = TOPICS.findIndex((t) => t.test(text));
  vector[topic === -1 ? TOPICS.length : topic] = 1;
  return vector;
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, text } = JSON.parse(line);
  // SIGKILL: the same sudden death, without leaving a core dump behind.
  if (text.includes('CRASH')) process.kill(process.pid, 'SIGKILL');
  const { buffer } = vectorFor(text);
  process.stdout.write(
    `__EMBED__${JSON.stringify({ id, vector: Buffer.from(buffer).toString('base64') })}\n`,
  );
});
