#!/usr/bin/env python3
"""resolve_xtb_conflicts.py <src> <xtb path>...

Resolve .xtb conflicts left by a Git merge or rebase of Aux's string changes onto a newer Chromium in <src>:
upstream's side, with Aux's base->Aux translation changes reapplied.

Each conflict hunk (diff3 against the index's base stage) is parsed into translation lines by id.
Aux deletions (in base, gone in Aux) are dropped from upstream's side, Aux text changes on a kept
id replace upstream's line, and Aux additions are inserted where Aux had them. Anything that is not
a one-line translation is reported and the file is left alone.
"""
import re, subprocess, sys, tempfile, os
from pathlib import Path

ID = re.compile(r'^<translation id="(\d+)"')


def stage(src, n, path):
    return subprocess.run(['git', '-C', src, 'show', f':{n}:{path}'], capture_output=True, check=True).stdout


def ids(lines):
    out = {}
    for line in lines:
        m = ID.match(line)
        if not m or not line.rstrip('\n').endswith('</translation>'):
            raise ValueError(f'not a one-line translation: {line[:80]!r}')
        out[m.group(1)] = line
    return out


def resolve(ours, base, theirs):
    o, b, t = ids(ours), ids(base), ids(theirs)
    deleted = set(b) - set(t)
    changed = {i for i in set(b) & set(t) if b[i] != t[i]}
    result = []
    for line in ours:
        i = ID.match(line).group(1)
        if i in deleted:
            continue
        if i in changed:
            if line != b[i]:
                raise ValueError(f'upstream and Aux both changed {i}')
            line = t[i]
        result.append(line)
    present = {ID.match(l).group(1) for l in result}
    # Aux additions go where Aux placed them: after the nearest preceding kept line from theirs.
    for k, line in enumerate(theirs):
        i = ID.match(line).group(1)
        if i in b or i in present:
            continue
        anchor = next((ID.match(theirs[j]).group(1) for j in range(k - 1, -1, -1)
                       if ID.match(theirs[j]).group(1) in present), None)
        pos = 0 if anchor is None else 1 + next(n for n, l in enumerate(result) if ID.match(l).group(1) == anchor)
        result.insert(pos, line)
        present.add(i)
    return result


def main(src, paths):
    for path in paths:
        with tempfile.TemporaryDirectory() as d:
            files = []
            for n, name in ((2, 'ours'), (1, 'base'), (3, 'theirs')):
                p = Path(d, name)
                p.write_bytes(stage(src, n, path))
                files.append(str(p))
            merged = subprocess.run(['git', 'merge-file', '-p', '--diff3', *files], capture_output=True).stdout.decode()
        out, state, sides, hunks = [], None, {}, 0
        try:
            for line in merged.splitlines(keepends=True):
                if line.startswith('<<<<<<< '):
                    state, sides = 'ours', {'ours': [], 'base': [], 'theirs': []}
                elif line.startswith('||||||| ') and state:
                    state = 'base'
                elif line.startswith('=======') and state:
                    state = 'theirs'
                elif line.startswith('>>>>>>> ') and state:
                    out += resolve(sides['ours'], sides['base'], sides['theirs'])
                    state, hunks = None, hunks + 1
                elif state:
                    sides[state].append(line)
                else:
                    out.append(line)
        except (ValueError, StopIteration) as error:
            print(f'SKIP {path}: {error}')
            continue
        Path(src, path).write_text(''.join(out))
        print(f'ok {path}: {hunks} hunks')


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2:])
