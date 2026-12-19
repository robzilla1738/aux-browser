/** Multi-root `.code-workspace` JSONC parser and inspector for Project import. */
import {existsSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';

/** Strips `//` line comments, `/* ... *\/` block comments, and trailing commas outside JSON strings. */
export function stripJsonc(text) {
  const input = String(text ?? '');
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    const next = input[i + 1];

    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n' && input[i] !== '\r') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      i = Math.min(input.length, i + 2);
      continue;
    }

    out += ch;
    i += 1;
  }

  // Remove trailing commas before `}` or `]` outside strings.
  let cleaned = '';
  inString = false;
  escaped = false;
  for (let idx = 0; idx < out.length; idx += 1) {
    const ch = out[idx];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let look = idx + 1;
      while (look < out.length && /\s/.test(out[look])) look += 1;
      if (out[look] === '}' || out[look] === ']') continue;
    }
    cleaned += ch;
  }
  return cleaned;
}

function expandHome(rawPath) {
  if (rawPath === '~') return homedir();
  if (rawPath.startsWith('~/')) return path.join(homedir(), rawPath.slice(2));
  return rawPath;
}

function stemName(fileName) {
  const base = path.basename(fileName || '', '.code-workspace').trim();
  if (!base) return '';
  return base.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function slugifyProjectId(name) {
  const slug = String(name ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || 'workspace';
}

/**
 * Inspects a `.code-workspace` file (from disk `filePath` or inline `content`) and resolves all root folders.
 */
export function inspectCodeWorkspace({filePath, content, baseDir, fileName} = {}) {
  let rawText = content;
  let resolvedBase = baseDir ? expandHome(String(baseDir).trim()) : '';
  let labelSource = fileName ?? '';

  if (typeof filePath === 'string' && filePath.trim()) {
    const absFile = path.resolve(expandHome(filePath.trim()));
    if (!existsSync(absFile) || !statSync(absFile).isFile()) {
      throw Object.assign(new Error(`Workspace file not found: ${absFile}`), {code: 'NOT_FOUND'});
    }
    rawText = readFileSync(absFile, 'utf8');
    resolvedBase = path.dirname(absFile);
    labelSource = path.basename(absFile);
  }

  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw Object.assign(new Error('Provide a .code-workspace file or its contents.'), {code: 'BAD_REQUEST'});
  }

  let parsed;
  try {
    parsed = JSON.parse(stripJsonc(rawText));
  } catch (error) {
    throw Object.assign(new Error(`Could not parse .code-workspace: ${error.message}`), {code: 'BAD_REQUEST'});
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.folders) || parsed.folders.length === 0) {
    throw Object.assign(new Error('This .code-workspace file has no folders.'), {code: 'BAD_REQUEST'});
  }

  const seen = new Set();
  const folders = [];
  const missing = [];
  let hasAuxJson = false;

  for (const entry of parsed.folders) {
    const rawFolder = typeof entry === 'string' ? entry : typeof entry?.path === 'string' ? entry.path : '';
    const trimmed = rawFolder.trim();
    if (!trimmed) continue;
    const expanded = expandHome(trimmed);
    let resolved;
    if (path.isAbsolute(expanded)) {
      resolved = path.resolve(expanded);
    } else if (resolvedBase) {
      resolved = path.resolve(resolvedBase, expanded);
    } else {
      missing.push(trimmed);
      folders.push({path: trimmed, name: (typeof entry?.name === 'string' && entry.name.trim()) || path.basename(trimmed) || trimmed, exists: false});
      continue;
    }

    const exists = statSync(resolved, {throwIfNoEntry: false})?.isDirectory() === true;
    let canonical = resolved;
    if (exists) {
      try { canonical = realpathSync(resolved); } catch {}
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);

    const folderName = (typeof entry?.name === 'string' && entry.name.trim()) || path.basename(canonical) || canonical;
    folders.push({path: canonical, name: folderName, exists});
    if (!exists) missing.push(canonical);
    else if (existsSync(path.join(canonical, 'aux.json'))) hasAuxJson = true;
  }

  if (folders.length === 0) {
    throw Object.assign(new Error('This .code-workspace file has no usable folder entries.'), {code: 'BAD_REQUEST'});
  }

  const name = stemName(labelSource) || folders[0].name || 'Workspace';
  return {name, folders, missing, hasAuxJson};
}
