// Advisory skill quality linter (never blocks writes; ZERO heuristic safety blockers per AGENTS.md "Power, not nerfs").
// Detects structural bloat so procedural skills stay crisp and reusable:
// - `oversized-body`: SKILL.md body exceeds recommended line or byte thresholds
// - `incident-log-shape`: chronological diary/incident-log entries instead of distilled procedural rules
// - `references-sprawl`: too many or unreferenced/deeply nested files under `references/`
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';
import {readFrontmatter, skillBody} from './skills.ts';

export type SkillLintRule = 'oversized-body' | 'incident-log-shape' | 'references-sprawl' | 'missing-frontmatter';

export interface SkillLintIssue {
  rule: SkillLintRule;
  severity: 'warning' | 'info';
  message: string;
  suggestion: string;
}

export interface SkillLintResult {
  advisory: true;
  issues: SkillLintIssue[];
  stats: {
    bodyLines: number;
    bodyBytes: number;
    referenceCount: number;
    orphanReferenceCount: number;
  };
}

export interface SkillLintThresholds {
  maxBodyLines?: number;
  maxBodyBytes?: number;
  maxReferences?: number;
  maxReferenceDepth?: number;
}

export const DEFAULT_LINT_THRESHOLDS: Required<SkillLintThresholds> = {
  maxBodyLines: 400,
  maxBodyBytes: 18 * 1024,
  maxReferences: 10,
  maxReferenceDepth: 3,
};

const DATED_HEADING = /^#{1,4}\s+(?:20\d{2}[-/]\d{2}[-/]\d{2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2},?\s+20\d{2}|incident\s*#?\d+|session\s+log|changelog|history|postmortem)/im;
const DATED_LINE = /^(?:#{1,4}\s+|[-*]\s+)(?:\[?20\d{2}[-/]\d{2}[-/]\d{2}\]?|incident\s*#?\d+|on\s+20\d{2}[-/]\d{2}[-/]\d{2}\b)/i;

function listRelative(folder: string, prefix = '', depth = 1): {rel: string; depth: number}[] {
  if (!existsSync(folder)) return [];
  const results: {rel: string; depth: number}[] = [];
  for (const entry of readdirSync(folder, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.')) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) results.push(...listRelative(full, rel, depth + 1));
    else if (entry.isFile()) results.push({rel, depth});
  }
  return results;
}

/** Runs purely advisory structural checks on a skill folder or `SKILL.md` file. */
export function lintSkill(skillFolderOrFile: string, thresholds: SkillLintThresholds = {}): SkillLintResult {
  const limits = {...DEFAULT_LINT_THRESHOLDS, ...thresholds};
  const isFile = skillFolderOrFile.endsWith('.md');
  const skillFile = isFile ? skillFolderOrFile : path.join(skillFolderOrFile, 'SKILL.md');
  const skillFolder = isFile ? path.dirname(skillFolderOrFile) : skillFolderOrFile;
  const issues: SkillLintIssue[] = [];

  if (!existsSync(skillFile) || !statSync(skillFile).isFile()) {
    return {
      advisory: true,
      issues: [{
        rule: 'missing-frontmatter',
        severity: 'warning',
        message: 'SKILL.md was not found.',
        suggestion: 'Create SKILL.md with YAML front matter (`name` and `description`).',
      }],
      stats: {bodyLines: 0, bodyBytes: 0, referenceCount: 0, orphanReferenceCount: 0},
    };
  }

  const raw = readFileSync(skillFile, 'utf8');
  const meta = readFrontmatter(raw);
  if (!meta || typeof meta.description !== 'string' || !meta.description.trim()) {
    issues.push({
      rule: 'missing-frontmatter',
      severity: 'warning',
      message: 'Skill front matter is missing a valid `description`.',
      suggestion: 'Add YAML front matter with concise `name` and `description` fields.',
    });
  }

  const body = skillBody(raw);
  const lines = body.split('\n');
  const bodyLines = lines.length;
  const bodyBytes = Buffer.byteLength(body, 'utf8');

  if (bodyLines > limits.maxBodyLines || bodyBytes > limits.maxBodyBytes) {
    issues.push({
      rule: 'oversized-body',
      severity: 'warning',
      message: `SKILL.md body is ${bodyLines} lines (${(bodyBytes / 1024).toFixed(1)} KiB), exceeding the recommended ${limits.maxBodyLines} lines / ${(limits.maxBodyBytes / 1024).toFixed(0)} KiB.`,
      suggestion: 'Keep SKILL.md focused on reusable decision rules and move detailed examples, tables, or scripts into `references/` and `scripts/`.',
    });
  }

  const datedEntries = lines.filter(line => DATED_LINE.test(line.trim())).length;
  if (datedEntries >= 3 || (datedEntries >= 2 && DATED_HEADING.test(body))) {
    issues.push({
      rule: 'incident-log-shape',
      severity: 'warning',
      message: `SKILL.md reads like an append-only incident log (${datedEntries} dated entries).`,
      suggestion: 'Merge lessons into timeless procedural sections instead of appending per-incident diary entries.',
    });
  }

  const refsDir = path.join(skillFolder, 'references');
  const refFiles = isFile && path.basename(skillFile) !== 'SKILL.md' ? [] : listRelative(refsDir);
  const orphanRefs = refFiles.filter(({rel}) => !body.includes(rel) && !body.includes(path.basename(rel)));
  const tooDeep = refFiles.filter(({depth}) => depth > limits.maxReferenceDepth);

  if (refFiles.length > limits.maxReferences) {
    issues.push({
      rule: 'references-sprawl',
      severity: 'warning',
      message: `Skill has ${refFiles.length} files under references/ (recommended <= ${limits.maxReferences}).`,
      suggestion: 'Consolidate overlapping reference notes into fewer topic-oriented files linked from SKILL.md.',
    });
  } else if (orphanRefs.length > 0) {
    issues.push({
      rule: 'references-sprawl',
      severity: 'info',
      message: `${orphanRefs.length} reference file(s) are not linked from SKILL.md: ${orphanRefs.slice(0, 5).map(item => `references/${item.rel}`).join(', ')}.`,
      suggestion: 'Link useful references from SKILL.md or remove obsolete files with `remove_file`.',
    });
  }
  if (tooDeep.length > 0) {
    issues.push({
      rule: 'references-sprawl',
      severity: 'info',
      message: `${tooDeep.length} reference file(s) are nested deeper than ${limits.maxReferenceDepth} levels.`,
      suggestion: 'Flatten `references/` so files are easy to discover and maintain.',
    });
  }

  return {
    advisory: true,
    issues,
    stats: {
      bodyLines,
      bodyBytes,
      referenceCount: refFiles.length,
      orphanReferenceCount: orphanRefs.length,
    },
  };
}

export function formatLintAdvisories(result: SkillLintResult): string {
  if (!result.issues.length) return '';
  return [
    '[Skill lint advisories (non-blocking):]',
    ...result.issues.map(issue => `- [${issue.rule}] ${issue.message} ${issue.suggestion}`),
  ].join('\n');
}
