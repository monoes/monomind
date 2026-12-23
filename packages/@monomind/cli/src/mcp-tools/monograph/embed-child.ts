/**
 * The background embedding job, started by embed-job.ts. A process of its own
 * at low priority: in the server it made every query wait behind it.
 */

import { setPriority } from 'node:os';
import { embedIndex } from './semantic.js';

try {
  setPriority(10);
} catch {
  // Not allowed here: the job still runs, only not as politely.
}
// The server went away: the job resumes from the last batch next time.
process.on('disconnect', () => process.exit(0));

embedIndex(process.argv[2]).then(
  () => process.exit(0),
  (error) => {
    process.stderr.write(String(error), () => process.exit(1));
  },
);
