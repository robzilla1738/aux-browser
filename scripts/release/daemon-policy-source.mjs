import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {repoRoot} from '../lib/repo-root.mjs';

export const owner = path.join(repoRoot, 'apps/daemon/native/owner');

/** daemon-policy.swift as link.py renders it for a build, under `folder`, with a synthetic signing team. */
export function renderDaemonPolicy(folder, team = 'ABCDE12345') {
  return execFileSync('python3', ['-IB', '-c', `import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from link import materialize
print(materialize('swift/daemon-policy.swift', sys.argv[2], Path(sys.argv[3])))`, owner, team, folder], {encoding: 'utf8'}).trim();
}
