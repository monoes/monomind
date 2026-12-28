/** monograph_detect_changes: what changed, what it reaches and what to run. */

import type { MonographDetectChangesResult, TestCommands } from '@monoes/monograph';
import type { MCPTool } from '../types.js';
import { getProjectCwd } from '../types.js';
import { sourceRootOf } from './index-location.js';
import { getDbPath, text } from './shared.js';
import {
  dependentLines,
  omittedDistantLines,
  runLines,
  testLine,
  tierCounts,
  tierLines,
} from './test-lines.js';

/** Entries of each list on one page. */
const PAGE = { files: 30, symbols: 40, callers: 20, tests: 20, processes: 10 };

type Symbols = MonographDetectChangesResult['affectedSymbols'];

/** One row per symbol, but a single one for each agent instruction file. */
function symbolRows(symbols: Symbols, isInstructionFile: (path: string) => boolean): string[] {
  const rows: string[] = [];
  const sections = new Map<string, number>();
  for (const s of symbols) {
    if (isInstructionFile(s.filePath)) {
      sections.set(s.filePath, (sections.get(s.filePath) ?? 0) + 1);
      continue;
    }
    const at = s.startLine != null ? `${s.filePath}:${s.startLine}` : s.filePath;
    const state = s.removed ? '  (removed)' : s.indexed ? '' : '  (not in the index)';
    rows.push(`[${s.label}] ${s.name}  ${at}${state}`);
  }
  for (const [file, count] of sections) {
    rows.push(`${file}  (${count} sections of an agent instruction file)`);
  }
  return rows;
}

/** Render a change report for direct LLM navigation instead of raw JSON. */
function renderChanges(
  r: MonographDetectChangesResult,
  symbols: string[],
  run: (files: string[]) => TestCommands,
  offset: number,
  allTests: boolean,
): string {
  const leftOut = r.assetFiles.length
    ? [
        `${r.assetFiles.length} untracked agent/tool asset file(s) not in the index are left out (.claude/, .agents/ and the like).`,
      ]
    : [];
  if (r.changedFiles.length === 0) {
    return [`No changes. Compared: ${r.comparison}.`, ...leftOut].join('\n');
  }
  const lines: string[] = [`Compared: ${r.comparison}.`, ...leftOut];
  const section = <T>(
    title: string,
    items: T[],
    size: number,
    line: (item: T) => string,
    more = (rest: T[], next: number) => `${rest.length} more (offset=${next})`,
  ) => {
    if (items.length === 0) return;
    if (offset >= items.length) {
      lines.push('', `${title} (${items.length}): none from offset ${offset}.`);
      return;
    }
    const from = offset > 0 ? `, from ${offset + 1}` : '';
    lines.push('', `${title} (${items.length}${from}):`);
    for (const item of items.slice(offset, offset + size)) lines.push(`  ${line(item)}`);
    const rest = items.slice(offset + size);
    if (rest.length > 0) lines.push(`  … ${more(rest, offset + size)}`);
  };
  const at = (n: { filePath: string | null; startLine: number | null }) =>
    n.filePath ? (n.startLine != null ? `${n.filePath}:${n.startLine}` : n.filePath) : '';
  const untracked = new Set(r.untrackedFiles);
  section('Changed files', [...r.changedFiles, ...r.unanalysedFiles], PAGE.files, (f) =>
    untracked.has(f) ? `${f}  (untracked)` : f,
  );
  if (r.omittedFiles > 0) {
    lines.push(`  The last ${r.omittedFiles} file(s) of this list were not analysed.`);
  }
  section('Affected symbols', symbols, PAGE.symbols, (row) => row);
  section('Direct callers', r.affectedCallers, PAGE.callers, (n) => {
    return `[${n.label}] ${n.name}  ${at(n)}`;
  });
  const testRows = allTests ? r.rankedTests.length : PAGE.tests;
  section(
    'Tests to run',
    r.rankedTests,
    testRows,
    (t) => testLine(t).trimStart(),
    (rest, next) =>
      `${rest.length} more (${tierCounts(rest)}): offset=${next}, or allTests=true for all`,
  );
  lines.push(...tierLines(r.rankedTests));
  const listed = r.rankedTests.slice(offset, offset + testRows).map((t) => t.filePath);
  if (listed.length > 0) lines.push(...runLines(run(listed)));
  if (r.rankedTests.length === 0) {
    const mentioned = r.mentionedTests ?? [];
    if (mentioned.length > 0) {
      lines.push('', 'Tests that mention it (text match, not traced):');
      for (const f of mentioned) lines.push(`  ${f}`);
    } else {
      lines.push('', 'Tests to run: none found by static analysis.');
    }
  }
  lines.push(
    ...omittedDistantLines(r.omittedDistantTests ?? 0, 'pass includeDistant=true to include'),
  );
  lines.push(...dependentLines(r.uneditedDependents, offset));
  section('Affected processes', r.affectedProcesses, PAGE.processes, (p) => p.name);
  return lines.join('\n');
}

export const monographDetectChangesTool: MCPTool = {
  name: 'monograph_detect_changes',
  description:
    'Run after editing: changes since the merge-base with the default branch, uncommitted and untracked included → changed symbols, their callers and the tests to run.',
  inputSchema: {
    type: 'object',
    properties: {
      baseBranch: { type: 'string', description: "Default: the repo's default branch" },
      includeTests: { type: 'boolean', description: 'Include changed tests (default true)' },
      offset: { type: 'number', description: 'Skip this many entries per list' },
      allTests: { type: 'boolean', description: 'List all tests' },
      includeDistant: {
        type: 'boolean',
      },
    },
  },
  handler: async (input) => {
    const { openDb, closeDb, detectMonographChanges, isInstructionFile, testCommands } =
      await import('@monoes/monograph');
    const db = openDb(getDbPath(), { fileMustExist: true });
    try {
      const source = sourceRootOf(getProjectCwd());
      const result = await detectMonographChanges(
        db,
        {
          baseBranch: (input.baseBranch as string | undefined) || undefined,
          includeTests: input.includeTests as boolean | undefined,
          includeDistant: input.includeDistant === true,
        },
        source,
      );
      if (result.error) {
        return { ...text(`monograph_detect_changes failed: ${result.error}`), isError: true };
      }
      const offset = Math.floor((input.offset as number | undefined) ?? 0);
      const symbols = symbolRows(result.affectedSymbols, isInstructionFile);
      return text(
        renderChanges(
          result,
          symbols,
          (files) => testCommands(source, files),
          offset,
          input.allTests === true,
        ),
      );
    } finally {
      closeDb(db);
    }
  },
};
