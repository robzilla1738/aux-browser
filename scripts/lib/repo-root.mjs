import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Absolute path of the repository checkout, independent of the folder's name.
export const repoRoot = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');

// Share content-addressed outputs across worktrees. Keep them inside the
// browser package when Aux is one directory of a larger checkout.
export function mainCheckout(root = repoRoot) {
  try {
    const [common, prefix = ''] = execFileSync(
      'git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir', '--show-prefix'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trimEnd().split('\n');
    return join(dirname(common), prefix);
  } catch {
    return root;
  }
}
