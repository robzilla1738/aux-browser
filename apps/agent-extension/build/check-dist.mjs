#!/usr/bin/env node
import {createHash} from 'node:crypto';
import {existsSync, readFileSync, readdirSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const RECORD = 'aux/pages.json';
/** Pages the manifest lists in sandbox.pages: their own policy allows inline script, so theirs is not refused. */
export const SANDBOX_PAGES = ['aux-visual-frame.html', 'aux-mcp-frame.html'];

export function pageProblems(html, isSandboxed = false) {
  const problems = [];
  for (const [tag] of html.matchAll(/<script\b[^>]*>/gi)) if (!isSandboxed && !/\ssrc=/.test(tag)) problems.push(`inline script: ${tag}`);
  for (const [attribute] of html.matchAll(/\son[a-z]+\s*=/gi)) problems.push(`inline handler:${attribute}`);
  for (const [reference] of html.matchAll(/(?:src|href)="(?:[a-z]+:)?\/\/[^"]*"/gi)) problems.push(`remote reference: ${reference}`);
  return problems;
}

export const pageFiles = html => [...html.matchAll(/(?:src|href)="\.\/([^"]+)"/g)].map(([, file]) => file);

/** The files a stylesheet names with url(), as paths from the dist root. */
export const sheetFiles = (file, css) => [...css.matchAll(/url\(\s*['"]?(?!data:)([^'")]+)['"]?\s*\)/g)].map(([, reference]) => path.join(path.dirname(file), reference));

/** Files the build must write besides the pages: main.html's route table. */
export const REQUIRED = ['aux/routes.json'];
/** Dynamic-import closures loaded immediately on page open (New Tab's page.tsx, Setup's Steps.tsx). Keeps cross-page
 * static-group bloat (JS or unrelated stylesheets) from silently regressing behind static-only page budgets. */
export const DYNAMIC_BUDGETS = [
  {page: 'aux-newtab.html', prefix: 'page-', jsBytes: 560_000, cssBytes: 130_000},
  {page: 'aux-setup.html', prefix: 'Steps-', jsBytes: 580_000, cssBytes: 135_000},
];

const staticImportsOf = source => {
  const imports = new Set();
  for (const [, target] of source.matchAll(/\b(?:import|export)\b[^"'`]*?\bfrom\s*["'`]\.\/([^"'`]+\.js)["'`]/g)) imports.add(target);
  for (const [, target] of source.matchAll(/\bimport\s*["'`]\.\/([^"'`]+\.js)["'`]/g)) imports.add(target);
  return [...imports];
};

/** Returns any static JS import cycle edges inside `aux/*.js` (empty when the chunk graph is acyclic). */
export function findStaticCycles(dist, files) {
  const jsFiles = files.filter(file => file.startsWith('aux/') && file.endsWith('.js')).map(file => file.slice(4));
  const graph = new Map(jsFiles.map(file => [file, staticImportsOf(readFileSync(path.join(dist, 'aux', file), 'utf8'))]));
  const state = new Map();
  const cycles = [];
  const visit = node => {
    state.set(node, 1);
    for (const next of graph.get(node) ?? []) {
      const nextState = state.get(next) ?? 0;
      if (nextState === 1) cycles.push(`${node} -> ${next}`);
      else if (nextState === 0 && graph.has(next)) visit(next);
    }
    state.set(node, 2);
  };
  for (const file of jsFiles) if (!state.get(file)) visit(file);
  return cycles;
}

/** Measures the static JS closure and preloaded CSS bytes pulled by a page's dynamic import matching `prefix`. */
export function dynamicClosureOf(dist, hostFiles, prefix) {
  let target;
  const css = new Set();
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const preloadRe = new RegExp(`\\(\\)\\s*=>\\s*import\\(["'\`]\\.\\/(${escaped}[^"'\`]+\\.js)["'\`]\\)[^,]*,__vite__mapDeps\\(\\[([0-9,]*)\\]\\)`, 'g');
  const bareRe = new RegExp(`import\\(["'\`]\\.\\/(${escaped}[^"'\`]+\\.js)["'\`]\\)`, 'g');
  for (const rel of hostFiles) {
    if (!rel.startsWith('aux/') || !rel.endsWith('.js')) continue;
    const source = readFileSync(path.join(dist, rel), 'utf8');
    const mapMatch = source.match(/__vite__mapDeps=.*?m\.f=\[([^\]]+)\]/);
    const deps = mapMatch ? [...mapMatch[1].matchAll(/["'`]\.\/([^"'`]+)["'`]/g)].map(([, dep]) => dep) : [];
    for (const [, found, indices] of source.matchAll(preloadRe)) {
      target ??= found;
      for (const index of indices ? indices.split(',').map(Number) : []) {
        const dep = deps[index];
        if (dep?.endsWith('.css')) css.add(dep);
      }
    }
    if (!target) {
      const bare = bareRe.exec(source);
      if (bare) target = bare[1];
    }
  }
  if (!target) return null;
  const seen = new Set();
  const stack = [target];
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    const full = path.join(dist, 'aux', file);
    if (!existsSync(full)) continue;
    seen.add(file);
    for (const next of staticImportsOf(readFileSync(full, 'utf8'))) stack.push(next);
  }
  const jsBytes = [...seen].reduce((sum, file) => sum + statSync(path.join(dist, 'aux', file)).size, 0);
  const cssBytes = [...css].filter(file => existsSync(path.join(dist, 'aux', file))).reduce((sum, file) => sum + statSync(path.join(dist, 'aux', file)).size, 0);
  return {target, jsCount: seen.size, jsBytes, cssFiles: [...css].sort(), cssBytes};
}

export function checkDist(dist, budgets = {}, required = [], dynamicBudgets = []) {
  const files = readdirSync(dist, {recursive: true, withFileTypes: true})
    .filter(entry => entry.isFile())
    .map(entry => path.relative(dist, path.join(entry.parentPath, entry.name)))
    .filter(file => file !== RECORD)
    .sort();
  const pages = files.filter(file => !file.includes(path.sep));
  const problems = [
    ...pages.filter(file => !/^aux-[a-z0-9-]+\.html$/.test(file)).map(file => `${file}: only aux-<name>.html may sit at the root`),
    ...files.filter(file => file.includes(path.sep) && !/^aux(-[a-z0-9-]+)?\//.test(file)).map(file => `${file}: not under aux/ or an aux-<name>/ folder`),
    ...required.filter(file => !files.includes(file)).map(file => `${file} is missing`),
  ];
  for (const sheet of files.filter(file => file.endsWith('.css')))
    problems.push(...sheetFiles(sheet, readFileSync(path.join(dist, sheet), 'utf8')).filter(file => !existsSync(path.join(dist, file))).map(file => `${sheet}: ${file} is missing`));
  const loads = {};
  const scriptBytes = {};
  for (const page of pages) {
    const html = readFileSync(path.join(dist, page), 'utf8');
    loads[page] = pageFiles(html);
    problems.push(...pageProblems(html, SANDBOX_PAGES.includes(page)).map(problem => `${page}: ${problem}`));
    const missing = loads[page].filter(file => !existsSync(path.join(dist, file)));
    problems.push(...missing.map(file => `${page}: ${file} is missing`));
    if (missing.length) continue;
    scriptBytes[page] = loads[page].filter(file => file.endsWith('.js')).reduce((bytes, file) => bytes + statSync(path.join(dist, file)).size, 0);
    if (scriptBytes[page] > (budgets[page] ?? Infinity)) problems.push(`${page}: ${scriptBytes[page]} bytes of script before first paint, over its budget of ${budgets[page]}`);
  }
  for (const cycle of findStaticCycles(dist, files)) problems.push(`static JS import cycle: ${cycle}`);
  for (const rule of dynamicBudgets) {
    const closure = dynamicClosureOf(dist, loads[rule.page] ?? [], rule.prefix);
    if (!closure) {
      problems.push(`${rule.page}: dynamic import ${rule.prefix}*.js is missing`);
      continue;
    }
    if (closure.jsBytes > rule.jsBytes)
      problems.push(`${rule.page}: dynamic ${closure.target} loads ${closure.jsBytes} bytes of JS, over its budget of ${rule.jsBytes}`);
    if (closure.cssBytes > rule.cssBytes)
      problems.push(`${rule.page}: dynamic ${closure.target} loads ${closure.cssBytes} bytes of CSS (${closure.cssFiles.join(', ')}), over its budget of ${rule.cssBytes}`);
  }
  if (problems.length) throw new Error(`dist cannot ship beside the extension:\n  ${problems.join('\n  ')}`);
  const sha256 = Object.fromEntries(files.map(file => [file, createHash('sha256').update(readFileSync(path.join(dist, file))).digest('hex')]));
  return {pages: loads, scriptBytes, sha256};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dist = process.argv[2];
  const budgets = JSON.parse(readFileSync(new URL('./budgets.json', import.meta.url), 'utf8'));
  const record = checkDist(dist, budgets, REQUIRED, DYNAMIC_BUDGETS);
  writeFileSync(path.join(dist, RECORD), `${JSON.stringify(record, null, 2)}\n`);
  for (const [page, bytes] of Object.entries(record.scriptBytes)) console.log(`ok: ${page} loads ${bytes} bytes of script before first paint${budgets[page] ? ` (budget ${budgets[page]})` : ''}`);
  for (const rule of DYNAMIC_BUDGETS) {
    const closure = dynamicClosureOf(dist, record.pages[rule.page] ?? [], rule.prefix);
    if (closure) console.log(`ok: ${rule.page} dynamic ${closure.target} loads ${closure.jsBytes} B JS (${closure.jsCount} files, budget ${rule.jsBytes}) + ${closure.cssBytes} B CSS (${closure.cssFiles.length} files, budget ${rule.cssBytes})`);
  }
  console.log(`ok: ${Object.keys(record.sha256).length} files`);
}
