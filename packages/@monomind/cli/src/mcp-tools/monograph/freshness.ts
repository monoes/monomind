/**
 * The one freshness check behind every index-reading tool (#872): indexed
 * commit against HEAD, files that differ from what was indexed, source missing
 * from the graph and the last failed refresh, as a single line appended to any
 * answer that is not fresh. Routine parser warnings are left to
 * `monograph_health`.
 */

import { type IndexLocation, sourceRootOf } from './index-location.js';
import { readIndex } from './read-client.js';
import { triggerBackgroundBuild } from './shared.js';

/**
 * Null when the index is fresh, or when freshness cannot be examined at all.
 * With `refresh`, an index built from another commit than HEAD is rebuilt in
 * the background.
 */
export async function freshnessLine(
  repoPath: string,
  location: IndexLocation,
  refresh: boolean,
): Promise<string | null> {
  try {
    // Read by the read worker, off the event loop (#880).
    const { value: report } = await readIndex('staleness', {
      dbPath: location.dbPath,
      root: sourceRootOf(repoPath),
    });
    if (report.state === 'fresh') return null;

    const { indexedCommit, currentCommit } = report;
    const moved = Boolean(indexedCommit && currentCommit && indexedCommit !== currentCommit);
    const triggered =
      refresh && moved && !report.buildInProgress
        ? triggerBackgroundBuild(repoPath, currentCommit as string)
        : false;

    const facts = [`built at ${indexedCommit ?? 'an unrecorded commit'}`];
    if (moved) facts.push(`HEAD is ${currentCommit}`);
    if (report.unreflectedFileCount) {
      facts.push(
        `${report.unreflectedFileCount} path(s) changed since the build are not reflected`,
      );
    }
    if (report.missingSourceCount) {
      facts.push(
        `${report.missingSourceCount} source file(s) not indexed (e.g. ${report.missingSources[0]})`,
      );
    }
    if (report.lastRefreshError) facts.push(`last refresh failed: ${report.lastRefreshError}`);
    if (report.buildInProgress) facts.push('a rebuild is running');
    else if (triggered) facts.push('refresh triggered');
    if (report.state === 'unknown') facts.push(report.reason);
    return `Index not fresh (${report.state}): ${facts.join('; ')}.`;
  } catch {
    return null;
  }
}
