
const CLAUDE_INSTEAD = 'Sign in with Claude Code instead: run claude auth login in Terminal, then choose it in Settings > Models.';
/** The headers a model of the library's GitHub Copilot catalog sends as VS Code's Copilot Chat. */
const COPILOT_HEADERS = ['User-Agent', 'Editor-Version', 'Editor-Plugin-Version', 'Copilot-Integration-Id'];

function withoutCopilotHeaders(value) {
  if (Array.isArray(value)) return value.map(withoutCopilotHeaders);
  if (!value || typeof value !== 'object') return value;
  const entries = Object.entries(value).flatMap(([key, field]) => {
    if (key !== 'headers' || !field || typeof field !== 'object') return [[key, withoutCopilotHeaders(field)]];
    const kept = Object.entries(field).filter(([name]) => !COPILOT_HEADERS.includes(name));
    return kept.length ? [[key, Object.fromEntries(kept)]] : [];
  });
  return Object.fromEntries(entries);
}

/** `find` in `text` exactly `count` times, replaced; anything else stops the build. */
function replaceCounted(file, text, find, replace, count = 1) {
  const found = text.split(find).length - 1;
  if (found !== count) throw new Error(`borrowed identities: ${file} has the text ${found} times, not ${count}; check the model library's update`);
  return text.split(find).join(replace);
}

const CLAUDE_OAUTH_BRANCH = /\n {4}\/\/ OAuth: Bearer auth, Claude Code identity headers\n {4}if \(apiKey && isOAuthToken\(apiKey\)\) \{\n[\s\S]*?\n {8}return \{ client, isOAuthToken: true \};\n {4}\}\n/;

export const borrowedIdentities = {
  name: 'no-borrowed-identities',
  setup(builder) {
    builder.onLoad({filter: /pi-ai[\\/]dist[\\/]providers[\\/]data[\\/]github-copilot\.json$/}, async args => {
      const {readFile} = await import('node:fs/promises');
      return {contents: JSON.stringify(withoutCopilotHeaders(JSON.parse(await readFile(args.path, 'utf8')))), loader: 'json'};
    });
    builder.onLoad({filter: /pi-ai[\\/]dist[\\/]api[\\/]anthropic-messages\.js$/}, async args => {
      const {readFile} = await import('node:fs/promises');
      let text = await readFile(args.path, 'utf8');
      const branch = text.match(CLAUDE_OAUTH_BRANCH);
      if (!branch) throw new Error('borrowed identities: anthropic-messages.js has no Claude Code token branch; check the model library\'s update');
      text = replaceCounted(args.path, text, branch[0], `\n    if (apiKey && isOAuthToken(apiKey)) throw new Error(${JSON.stringify(CLAUDE_INSTEAD)});\n`);
      return {contents: text, loader: 'js'};
    });
  },
};
