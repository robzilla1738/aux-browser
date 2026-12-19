/* See THIRD_PARTY.md for applicable source credits. */

/** Common files with no extension. Anything else needs a `.` or `/` to look like a file. */
const FILE_NAMES = new Set(['CHANGELOG', 'CODEOWNERS', 'Containerfile', 'Dockerfile', 'Gemfile', 'Justfile', 'LICENSE', 'Makefile', 'Procfile', 'README', 'Rakefile', 'Vagrantfile']);

/** A path with its line written after it (`a.ts:12`, `a.ts:12:4`, `a.ts#L12-L20`), without the line. */
const withoutLine = (text: string) => text.replace(/#L\d+(?:-L?\d+)?$/, '').replace(/(?<=[^:\s]):\d+(?::\d+)?$/, '');

/** The file a path in the reply names, its line left off: what ⌘-click opens. */
export const fileOf = (text: string) => withoutLine(text.trim());

/** The file a reply's link points at: a path on this Mac from its root (the only file link the sanitizer leaves a link), else
 * nothing. */
export function linkedFile(href: string | undefined): string | undefined {
  if (!href || !/^\/(?!\/)/.test(href)) return undefined;
  try {
    return fileOf(decodeURIComponent(href));
  } catch {
    return fileOf(href);
  }
}

/** `url` for an http(s) address, `path` for text that could name a file, else nothing: a cheap check on the words alone. */
export function inlineCodeKind(text: string): 'path' | 'url' | undefined {
  if (/^https?:\/\//i.test(text)) return 'url';
  if (!text || /\s/.test(text) || /^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return;
  // Code, globs and markup, not paths.
  if (/[{}<>"'`;=|&*,()[\]]/.test(text)) return;
  if (/^[\\/]{2}/.test(text)) return;
  const path = withoutLine(text);
  if (FILE_NAMES.has(path)) return 'path';
  if (/[./\\]/.test(path) && /[a-z]/i.test(path) && !/^\.+$/.test(path) && !/^\d+(?:\.\d+)+$/.test(path)) return 'path';
}

type Node = {type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: Node[]};
const textOf = (node: Node): string => (node.type === 'text' ? (node.value ?? '') : (node.children ?? []).map(textOf).join(''));

/** A rehype step that marks each inline `code` (not a fence's) with `data-inline-code-kind`. */
export function inlineCodeKinds() {
  const walk = (node: Node, parent?: Node) => {
    if (node.type === 'element' && node.tagName === 'code' && parent?.tagName !== 'pre') {
      const kind = inlineCodeKind(textOf(node));
      if (kind) node.properties = {...node.properties, dataInlineCodeKind: kind};
    }
    for (const child of node.children ?? []) walk(child, node);
  };
  return (tree: Node) => walk(tree);
}
