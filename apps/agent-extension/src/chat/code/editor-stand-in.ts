// The Files editor's `code` answers for the previews: saving keeps the text for the preview's life,
// Prettier formats, and a TypeScript server finds problems, types, definitions and references in src/header.tsx by
// its words; a picture and a large fixture show the states with no text. `globalThis.auxEditorStandIn.setDisk` changes a
// file "outside the editor", for the reload or keep choice.
import {sha256} from '../../strings/t.ts';

type Answer = (input: Record<string, unknown>) => unknown;

const OTHER_FILES: Record<string, string> = {
  'src/main.tsx': "import {createRoot} from 'react-dom/client';\nimport {header} from './header.tsx';\n\ncreateRoot(document.body).render(header({subtitle: 'Notes'}));\n",
  'src/app.tsx': "import {header, title} from './header.tsx';\n\nexport function App() {\n  document.title = title;\n  return header({});\n}\n",
};

/** Where `word` stands in `text`: 1-based lines, 0-based characters. */
// Where a name is used: the word itself, never the same letters inside a string such as an import's './header.tsx'.
function places(text: string, word: string) {
  return text.split('\n').flatMap((line, index) => [...line.matchAll(new RegExp(`(?<![\\w/.'"])${word}\\b(?![.'"])`, 'g'))].map(match => ({line: index + 1, character: match.index, text: line.trim()})));
}

function wordAt(text: string, line: number, character: number) {
  const row = text.split('\n')[line - 1] ?? '';
  const before = /\w*$/.exec(row.slice(0, character))?.[0] ?? '', after = /^\w*/.exec(row.slice(character))?.[0] ?? '';
  return before + after;
}

const HOVERS: Record<string, string> = {
  header: '```ts\nfunction header({subtitle}: {subtitle?: string}): JSX.Element\n```\nThe page header: the title, and a subtitle under it when there is one.',
  subtitle: '```ts\n(parameter) subtitle: string | undefined\n```',
  title: '```ts\nconst title: "Atlas rewrite"\n```\nThe document title. Used by `App` for `document.title`.',
  small: '```ts\n(property) JSX.IntrinsicElements.small: React.DetailedHTMLProps<React.HTMLAttributes<HTMLElement>, HTMLElement>\n```\n**@deprecated** Use `Text` with `size="small"`.',
};

export function editorStandIn(files: Answer, listed: Answer): Record<string, Answer> {
  const disk = new Map<string, string>();
  const read = (path: string) => disk.get(path) ?? OTHER_FILES[path] ?? (files({path}) as {text: string}).text;
  (globalThis as {auxEditorStandIn?: unknown}).auxEditorStandIn = {setDisk: (path: string, text: string) => disk.set(path, text)};
  // The open buffer as typed, then the other files as they are on disk.
  const sources = (input: Record<string, unknown>): [string, string][] => [[String(input.path), String(input.text)],
    ...['src/header.tsx', ...Object.keys(OTHER_FILES)].filter(path => path !== input.path).map(path => [path, read(path)] as [string, string])];
  const isScript = (path: unknown) => /\.(tsx?|jsx?)$/.test(String(path));
  return {
    files: input => {
      const listing = listed(input) as {files: string[]};
      return {...listing, files: [...listing.files, 'assets/logo.png', 'data/fixtures.json']};
    },
    file: input => {
      if (input.path === 'assets/logo.png') return {size: 18_204, binary: true, text: null};
      if (input.path === 'data/fixtures.json') return {size: 2_412_331, tooLarge: true, text: null};
      const text = read(String(input.path));
      return {text, sha: sha256(text), writable: true};
    },
    editorTools: input => ({formatter: isScript(input.path) ? 'prettier' : null, formatOnSave: false, languageServer: isScript(input.path) ? 'typescript' : null}),
    saveFile: async input => {
      await new Promise(resolve => setTimeout(resolve, 900));
      const path = String(input.path), now = read(path);
      if (input.baseSha && input.baseSha !== sha256(now)) return {path, conflict: true, sha: sha256(now), text: now};
      disk.set(path, String(input.text));
      return {path, sha: sha256(String(input.text))};
    },
    formatFile: input => {
      const text = String(input.text), formatted = text.split('\n').map(line => line.trimEnd()).join('\n').replace(/\n*$/, '\n');
      return {text: formatted, formatter: 'prettier', changed: formatted !== text};
    },
    lspDiagnostics: input => {
      const text = String(input.text), at = (pattern: RegExp) => text.split('\n').flatMap((line, index) => {
        const match = pattern.exec(line);
        return match ? [{line: index + 1, character: match.index + 1, endLine: index + 1, endCharacter: match.index + match[0].length + 1}] : [];
      });
      return {server: 'typescript', fresh: true, diagnostics: [
        ...at(/"Atlas rewrite"/).map(place => ({...place, severity: 'error', source: 'ts', code: 2322, message: 'Type \'"Atlas rewrite"\' is not assignable to type \'"Atlas" | "Atlas Notes"\'.'})),
        ...at(/<small>/).map(place => ({...place, character: place.character + 1, endCharacter: place.endCharacter - 1, severity: 'warning', source: 'ts', code: 6385, message: '\'small\' is deprecated.'})),
        ...at(/: null/).map(place => ({...place, character: place.character + 2, severity: 'hint', source: 'ts', code: 80006, message: 'This branch renders nothing; it can be left out.'})),
      ]};
    },
    lspHover: input => ({contents: HOVERS[wordAt(String(input.text), Number(input.line), Number(input.character))] ?? null}),
    lspDefinition: input => {
      const word = wordAt(String(input.text), Number(input.line), Number(input.character));
      if (!word) return {server: 'typescript', locations: []};
      if (word === 'small') return {server: 'typescript', locations: [{path: '/Users/someone/atlas/node_modules/@types/react/index.d.ts', inside: false, line: 3255, character: 8}]};
      const declared = new RegExp(`\\b(function|const|let|class|interface|type)\\s+${word}\\b`);
      const found = sources(input).flatMap(([path, text]) => places(text, word).filter(place => declared.test(place.text)).map(place => ({path, inside: true, ...place})))[0];
      return {server: 'typescript', locations: found ? [found] : []};
    },
    lspReferences: input => {
      const word = wordAt(String(input.text), Number(input.line), Number(input.character));
      if (!word) return {server: 'typescript', locations: []};
      return {server: 'typescript', locations: sources(input).flatMap(([path, text]) => places(text, word).map(place => ({path, inside: true, ...place})))};
    },
    turnProblems: () => new Promise(resolve => setTimeout(() => resolve({files: [{path: 'src/header.tsx', problems: [
      {severity: 'error', line: 9, character: 22, source: 'ts', code: 2322, message: 'Type \'"Atlas rewrite"\' is not assignable to type \'"Atlas" | "Atlas Notes"\'.'},
      {severity: 'warning', line: 4, character: 30, source: 'ts', code: 6385, message: '\'small\' is deprecated.'},
    ]}]}), 400)),
  };
}
