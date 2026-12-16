/**
 * CLAUDE.md Generator
 * Generates enforceable, analyzer-optimized Claude Code configuration
 * with template variants for different usage patterns.
 *
 * Templates: minimal | standard | full | security | performance | solo
 * All templates use bullet-format rules; booster words are kept for safety rules.
 */

import {
  behavioralRules,
  codingPrinciples,
  executionRules,
  fileOrganization,
  projectArchitecture,
} from './claudemd-sections-core.js';
import {
  agentPicking,
  buildAndTest,
  monographSection,
  performanceSection,
  secondBrainSection,
  securityRulesLight,
  securitySection,
  setupAndBoundary,
} from './claudemd-sections-reference.js';
import type { ClaudeMdTemplate, InitOptions } from './types.js';

// --- Template Composers ---

/** The [PICK] line comes from the UserPromptSubmit route hook; without that
 * hook installed, rules about following it are dead text. */
function pickingRules(opts: InitOptions): string {
  const hooked = opts.components.settings && opts.components.helpers && opts.hooks.userPromptSubmit;
  return hooked ? agentPicking() : '';
}

// The generated file is a map (commands, gotchas, pointers): it is sent with
// every request, so repository overviews, CLI tables and agent lists stay out.
const LEAN_SECTIONS: Array<(opts: InitOptions) => string> = [
  behavioralRules,
  fileOrganization,
  buildAndTest,
  (_opts) => securityRulesLight(),
  pickingRules,
  secondBrainSection,
  (_opts) => monographSection(),
];

/**
 * Template section map — defines which sections are included per template.
 */
const TEMPLATE_SECTIONS: Record<ClaudeMdTemplate, Array<(opts: InitOptions) => string>> = {
  minimal: LEAN_SECTIONS,
  standard: LEAN_SECTIONS,
  full: [
    ...LEAN_SECTIONS,
    (_opts) => codingPrinciples(),
    (_opts) => projectArchitecture(),
    (_opts) => executionRules(),
    setupAndBoundary,
  ],
  security: [
    behavioralRules,
    fileOrganization,
    buildAndTest,
    (_opts) => securitySection(),
    pickingRules,
    secondBrainSection,
    (_opts) => monographSection(),
    setupAndBoundary,
  ],
  performance: [...LEAN_SECTIONS, (_opts) => performanceSection(), setupAndBoundary],
  solo: [...LEAN_SECTIONS, (_opts) => executionRules()],
};

// --- Public API ---

/**
 * Generate CLAUDE.md content based on init options and template.
 * Template is determined by: options.runtime.claudeMdTemplate > explicit param > 'standard'
 */
export function generateClaudeMd(options: InitOptions, template?: ClaudeMdTemplate): string {
  const tmpl = template ?? options.runtime.claudeMdTemplate ?? 'standard';
  const sections = TEMPLATE_SECTIONS[tmpl] ?? TEMPLATE_SECTIONS.standard;

  const header = `# Claude Code Configuration - Monomind\n`;
  // A conditional section returns '' when it does not apply to this project.
  const body = sections
    .map((fn) => fn(options))
    .filter(Boolean)
    .join('\n\n');

  return `${header}\n${body}\n`;
}

/**
 * Generate minimal CLAUDE.md content (backward-compatible alias).
 */
export function generateMinimalClaudeMd(options: InitOptions): string {
  return generateClaudeMd(options, 'minimal');
}

/** Available template names for CLI wizard */
export const CLAUDE_MD_TEMPLATES: Array<{ name: ClaudeMdTemplate; description: string }> = [
  { name: 'minimal', description: 'Quick start — same lean rules as standard' },
  {
    name: 'standard',
    description: 'Recommended — build and test commands, project rules, pointers',
  },
  { name: 'full', description: 'Standard plus coding principles, agent execution rules and setup' },
  { name: 'security', description: 'Security-focused — adds security rules and scanning commands' },
  {
    name: 'performance',
    description: 'Performance-focused — adds benchmarking and profiling guidance',
  },
  {
    name: 'solo',
    description: 'Solo developer — lean rules plus background-agent execution rules',
  },
];

export default generateClaudeMd;
