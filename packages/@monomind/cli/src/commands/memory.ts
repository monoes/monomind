/**
 * CLI Memory Command
 * Memory operations — SQLite-backed (better-sqlite3, sql.js WASM fallback)
 *
 * Split into sub-modules:
 *   memory-crud.ts     — store, retrieve, search
 *   memory-list.ts     — list, edit, templates
 *   memory-admin.ts    — delete, stats, configure
 *   memory-transfer.ts — compress, export, import
 *   memory-backfill.ts — backfill
 *   memory-cleanup.ts  — cleanup
 */

import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { configureCommand, deleteCommand, statsCommand } from './memory-admin.js';
import { backfillCommand } from './memory-backfill.js';
import { cleanupMemoryCommand } from './memory-cleanup.js';
import { retrieveCommand, searchCommand, storeCommand } from './memory-crud.js';
import { kgCleanupMemoryCommand } from './memory-kg-cleanup.js';
import { editCommand, listCommand, templatesCommand } from './memory-list.js';
import { relinkCommand } from './memory-relink.js';
import { exportCommand, importCommand } from './memory-transfer.js';

// Init subcommand - initialize memory database using sql.js
const initMemoryCommand: Command = {
  name: 'init',
  description:
    'Create the legacy fallback database (.swarm/memory.db), used only when @monoes/memory cannot load. The normal memory store needs no init',
  options: [
    {
      name: 'backend',
      short: 'b',
      description: 'Backend type: hybrid (default), sqlite, or lancedb',
      type: 'string',
      default: 'hybrid',
    },
    {
      name: 'path',
      short: 'p',
      description: 'Database path',
      type: 'string',
    },
    {
      name: 'force',
      short: 'f',
      description: 'Overwrite existing database',
      type: 'boolean',
      default: false,
    },
    {
      name: 'verbose',
      description: 'Show detailed initialization output',
      type: 'boolean',
      default: false,
    },
    {
      name: 'verify',
      description: 'Run verification tests after initialization',
      type: 'boolean',
      default: true,
    },
    {
      name: 'load-embeddings',
      description: 'Pre-load ONNX embedding model (lazy by default)',
      type: 'boolean',
      default: false,
    },
  ],
  examples: [
    { command: 'monomind memory init', description: 'Create the legacy fallback database' },
    {
      command: 'monomind memory init -b lancedb',
      description: 'Initialize memory backend (legacy "lancedb" alias, now SQLite-backed)',
    },
    {
      command: 'monomind memory init -p ./data/memory.db --force',
      description: 'Reinitialize at custom path',
    },
    {
      command: 'monomind memory init --verbose --verify',
      description: 'Initialize with full verification',
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const backend = (ctx.flags.backend as string) || 'hybrid';
    const customPath = ctx.flags.path as string;
    const force = ctx.flags.force as boolean;
    const verbose = ctx.flags.verbose as boolean;
    const verify = ctx.flags.verify !== false; // Default true
    const loadEmbeddings = ctx.flags['load-embeddings'] as boolean;

    output.writeln();
    output.writeln(output.bold('Initializing Memory Database'));
    output.writeln(output.dim('─'.repeat(50)));

    const spinner = output.createSpinner({ text: 'Initializing schema...', spinner: 'dots' });
    spinner.start();

    try {
      // Import the memory initializer
      const { initializeMemoryDatabase, loadEmbeddingModel, verifyMemoryInit } = await import(
        '../memory/memory-initializer.js'
      );

      const result = await initializeMemoryDatabase({
        backend,
        dbPath: customPath,
        force,
        verbose,
      });

      if (!result.success) {
        spinner.fail('Initialization failed');
        output.printError(result.error || 'Unknown error');
        return { success: false, exitCode: 1 };
      }

      spinner.succeed('Schema initialized');

      // Lazy load or pre-load embedding model
      if (loadEmbeddings) {
        const embeddingSpinner = output.createSpinner({
          text: 'Loading embedding model...',
          spinner: 'dots',
        });
        embeddingSpinner.start();

        const embeddingResult = await loadEmbeddingModel({ verbose });

        if (embeddingResult.success) {
          embeddingSpinner.succeed(
            `Embedding model loaded: ${embeddingResult.modelName} (${embeddingResult.dimensions}-dim, ${embeddingResult.loadTime}ms)`,
          );
        } else {
          embeddingSpinner.stop(
            output.warning(`Embedding model: ${embeddingResult.error || 'Using fallback'}`),
          );
        }
      }

      output.writeln();

      // Show features enabled with detailed capabilities
      const featureLines = [
        `Backend:           ${result.backend}`,
        `Schema Version:    ${result.schemaVersion}`,
        `Database Path:     ${result.dbPath}`,
        '',
        output.bold('Legacy fallback schema features (used only when @monoes/memory cannot load):'),
        `  Vector Embeddings: ${result.features.vectorEmbeddings ? output.success('✓ Enabled') : output.dim('✗ Disabled')}`,
        `  Pattern Learning:  ${result.features.patternLearning ? output.success('✓ Enabled') : output.dim('✗ Disabled')}`,
        `  Temporal Decay:    ${result.features.temporalDecay ? output.success('✓ Enabled') : output.dim('✗ Disabled')}`,
        `  HNSW Indexing:     ${result.features.hnswIndexing ? output.success('✓ Enabled') : output.dim('✗ Disabled')}`,
        `  Migration Tracking: ${result.features.migrationTracking ? output.success('✓ Enabled') : output.dim('✗ Disabled')}`,
      ];

      if (verbose) {
        featureLines.push(
          '',
          output.bold('HNSW Configuration:'),
          `  M (connections):     16`,
          `  ef (construction):   200`,
          `  ef (search):         100`,
          `  Metric:              cosine`,
          '',
          output.bold('Pattern Learning:'),
          `  Confidence scoring:  0.0 - 1.0`,
          `  Temporal decay:      Half-life 30 days`,
          `  Pattern versioning:  Enabled`,
          `  Types: task-routing, error-recovery, optimization, coordination, prediction`,
        );
      }

      output.printBox(featureLines.join('\n'), 'Configuration');
      output.writeln();

      // Show memory controller activation results
      if (result.controllers) {
        const { activated, failed, initTimeMs } = result.controllers;
        if (activated.length > 0 || failed.length > 0) {
          const controllerLines = [
            output.bold('Memory Controllers:'),
            `  Activated: ${activated.length}  Failed: ${failed.length}  Init: ${Math.round(initTimeMs)}ms`,
          ];
          if (verbose && activated.length > 0) {
            controllerLines.push('');
            for (const name of activated) {
              controllerLines.push(`  ${output.success('✓')} ${name}`);
            }
          }
          if (failed.length > 0 && verbose) {
            controllerLines.push('');
            for (const name of failed) {
              controllerLines.push(`  ${output.dim('✗')} ${name}`);
            }
          }
          output.printBox(controllerLines.join('\n'), 'Controller Registry (ADR-053)');
          output.writeln();
        }
      }

      // Show tables created
      if (verbose && result.tablesCreated.length > 0) {
        output.writeln(output.bold('Tables Created:'));
        output.printTable({
          columns: [
            { key: 'table', header: 'Table', width: 22 },
            { key: 'purpose', header: 'Purpose', width: 38 },
          ],
          data: [
            { table: 'memory_entries', purpose: 'Core memory storage with embeddings' },
            { table: 'patterns', purpose: 'Learned patterns with confidence scores' },
            { table: 'pattern_history', purpose: 'Pattern versioning and evolution' },
            { table: 'trajectories', purpose: 'Logged execution trajectories' },
            { table: 'trajectory_steps', purpose: 'Individual trajectory steps' },
            { table: 'migration_state', purpose: 'Migration progress tracking' },
            { table: 'sessions', purpose: 'Context persistence' },
            { table: 'vector_indexes', purpose: 'HNSW index configuration' },
            { table: 'metadata', purpose: 'System metadata' },
          ],
        });
        output.writeln();

        output.writeln(output.bold('Indexes Created:'));
        output.printList(result.indexesCreated.slice(0, 8).map((idx) => output.dim(idx)));
        if (result.indexesCreated.length > 8) {
          output.writeln(output.dim(`  ... and ${result.indexesCreated.length - 8} more`));
        }
        output.writeln();
      }

      // Run verification if enabled
      if (verify) {
        const verifySpinner = output.createSpinner({
          text: 'Verifying initialization...',
          spinner: 'dots',
        });
        verifySpinner.start();

        const verification = await verifyMemoryInit(result.dbPath, { verbose });

        if (verification.success) {
          verifySpinner.succeed(
            `Verification passed (${verification.summary.passed}/${verification.summary.total} tests)`,
          );
        } else {
          verifySpinner.fail(
            `Verification failed (${verification.summary.failed}/${verification.summary.total} tests failed)`,
          );
        }

        if (verbose || !verification.success) {
          output.writeln();
          output.writeln(output.bold('Verification Results:'));
          output.printTable({
            columns: [
              { key: 'status', header: '', width: 3 },
              { key: 'name', header: 'Test', width: 22 },
              { key: 'details', header: 'Details', width: 30 },
              { key: 'duration', header: 'Time', width: 8, align: 'right' },
            ],
            data: verification.tests.map((t) => ({
              status: t.passed ? output.success('✓') : output.error('✗'),
              name: t.name,
              details: t.details || '',
              duration: t.duration ? `${t.duration}ms` : '-',
            })),
          });
        }

        output.writeln();
      }

      // Show next steps
      output.writeln(output.bold('Next Steps:'));
      output.printList([
        `Store data: ${output.highlight('monomind memory store -k "key" --value "data"')}`,
        `Search: ${output.highlight('monomind memory search -q "query"')}`,
        `View stats: ${output.highlight('monomind memory stats')}`,
      ]);

      // Also sync to .claude directory
      const fs = await import('node:fs');
      const path = await import('node:path');
      const claudeDir = path.join(process.cwd(), '.claude');
      const claudeDbPath = path.join(claudeDir, 'memory.db');

      if (!fs.existsSync(claudeDir)) {
        fs.mkdirSync(claudeDir, { recursive: true });
      }

      if (fs.existsSync(result.dbPath) && (!fs.existsSync(claudeDbPath) || force)) {
        fs.copyFileSync(result.dbPath, claudeDbPath);
        output.writeln();
        output.writeln(output.dim(`Synced to: ${claudeDbPath}`));
      }

      // Fix #1428: ONNX worker threads keep the event loop alive after init.
      // Only force-exit when embeddings were actually loaded (ONNX threads spun up).
      if (loadEmbeddings && typeof globalThis !== 'undefined') {
        setTimeout(() => {
          process.exit(0);
        }, 500);
      }

      return {
        success: true,
        data: result,
      };
    } catch (error) {
      spinner.fail('Initialization failed');
      output.printError(
        `Failed to initialize memory: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { success: false, exitCode: 1 };
    }
  },
};

// Main memory command
export const memoryCommand: Command = {
  name: 'memory',
  description: 'Memory management commands',
  groupOnly: true,
  subcommands: [
    initMemoryCommand,
    storeCommand,
    editCommand,
    retrieveCommand,
    searchCommand,
    listCommand,
    deleteCommand,
    templatesCommand,
    statsCommand,
    backfillCommand,
    cleanupMemoryCommand,
    kgCleanupMemoryCommand,
    relinkCommand,
    configureCommand,
    exportCommand,
    importCommand,
  ],
  options: [],
  examples: [
    { command: 'monomind memory store -k "key" --value "value"', description: 'Store data' },
    { command: 'monomind memory search -q "auth patterns"', description: 'Search memory' },
    { command: 'monomind memory stats', description: 'Show statistics' },
  ],
  action: async (_ctx: CommandContext): Promise<CommandResult> => {
    output.writeln();
    output.writeln(output.bold('Memory Management Commands'));
    output.writeln();
    output.writeln('Usage: monomind memory <subcommand> [options]');
    output.writeln();
    output.writeln('Subcommands:');
    output.printList([
      `${output.highlight('init')}        - Initialize memory database (sql.js)`,
      `${output.highlight('store')}       - Store data in memory`,
      `${output.highlight('edit')}        - Edit an entry (SQLite-backed, palace, knowledge)`,
      `${output.highlight('retrieve')}    - Retrieve data from memory`,
      `${output.highlight('search')}      - Semantic/vector search`,
      `${output.highlight('list')}        - List memory entries`,
      `${output.highlight('delete')}      - Delete an entry (SQLite-backed, palace, knowledge)`,
      `${output.highlight('templates')}   - Show best-practice entry templates`,
      `${output.highlight('stats')}       - Show statistics`,
      `${output.highlight('backfill')}    - Embed entries stored without a vector`,
      `${output.highlight('cleanup')}     - List or delete rows left by tests`,
      `${output.highlight('kg-cleanup')}  - Roll back heuristic knowledge-graph claims`,
      `${output.highlight('relink')}      - Give a renamed or moved project its store back`,
      `${output.highlight('configure')}   - Configure backend`,
      `${output.highlight('export')}      - Export memory to file`,
      `${output.highlight('import')}      - Import from file`,
    ]);

    return { success: true };
  },
};

export default memoryCommand;
