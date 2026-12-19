// Lucide (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) icon nodes from the lucide-react package the Agent extension
// locks (apps/agent-extension/pnpm-lock.yaml), so every generated glyph comes from the version the pages ship.
import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {repoRoot} from './repo-root.mjs';

/** The extension's lucide-react, installed by `pnpm run setup`. */
export const lucideDir = path.join(repoRoot, 'apps/agent-extension/node_modules/lucide-react');

/** The icon's elements as [tag, attributes] with React's `key` left out. */
export function lucideNodes(name, dir = lucideDir) {
  // lucide-react before 1.0 ships icons/<name>.js with __iconNode; 1.x ships <name>.mjs with
  // __iconData, whose node is the same list, and a renamed icon as a re-export of its new name.
  const file = ['js', 'mjs'].map(ext => path.join(dir, 'dist/esm/icons', `${name}.${ext}`)).find(existsSync);
  if (!file) throw Error(`Lucide ${name}: not in ${dir} (run pnpm run setup)`);
  const text = readFileSync(file, 'utf8');
  const alias = /export \{ default \} from '\.\/([\w-]+)\.m?js';/.exec(text)?.[1];
  if (alias) return lucideNodes(alias, dir);
  const literal = /const __iconNode = (\[[\s\S]*?\]);\n/.exec(text)?.[1] ??
    /const __iconData = (\{[\s\S]*?\n\});\n/.exec(text)?.[1];
  if (!literal) throw Error(`Lucide ${name}: no icon nodes`);
  const nodes = Function(`return ${literal}`)();
  return (Array.isArray(nodes) ? nodes : nodes.node).map(([tag, {key, ...attributes}]) => [tag, attributes]);
}

