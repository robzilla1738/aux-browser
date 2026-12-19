// The languages a diff is highlighted in: the ones coding chats meet most, each with shiki's other names for it. The
// diff renderer carries only these grammars (build/highlighting.ts); a file in any other language shows plain.
export const HIGHLIGHTED_LANGUAGES: Readonly<Record<string, readonly string[]>> = {
  astro: [], bat: ['batch', 'cmd'], c: [], cmake: [], cpp: ['c++'], csharp: ['c#', 'cs'], css: [], csv: [], dart: [], diff: [],
  docker: ['dockerfile'], dotenv: [], elixir: [], erlang: ['erl'], fish: [], go: [], graphql: ['gql'], groovy: [], haskell: ['hs'],
  hcl: [], html: [], ini: ['properties'], java: [], javascript: ['js', 'cjs', 'mjs'], json: [], jsonc: [], jsonl: [], jsx: [],
  kotlin: ['kt', 'kts'], less: [], log: [], lua: [], make: ['makefile'], markdown: ['md'], mdx: [], nginx: [], nix: [],
  'objective-c': ['objc'], perl: [], php: [], powershell: ['ps', 'ps1', 'pwsh'], prisma: [], proto: ['protobuf'], python: ['py'],
  r: [], ruby: ['rb'], rust: ['rs'], sass: [], scala: [], scss: [], shellscript: ['bash', 'sh', 'shell', 'zsh'], sql: [],
  svelte: [], swift: [], terraform: ['tf', 'tfvars'], toml: [], tsx: [], typescript: ['ts', 'cts', 'mts'], viml: ['vim', 'vimscript'],
  vue: [], xml: [], yaml: ['yml'], zig: [],
};

const NAMES = new Set(Object.entries(HIGHLIGHTED_LANGUAGES).flatMap(([id, aliases]) => [id, ...aliases]));

/** The language a diff is highlighted in: the one its file is in when Aux carries it, else plain text. */
export const diffLanguage = (language: string): string => (NAMES.has(language) ? language : 'text');
