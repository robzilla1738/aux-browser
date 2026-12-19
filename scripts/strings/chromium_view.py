"""Read Chromium string files as upstream pins them and as Aux's delta leaves them.

`ChromiumView` needs only the Git objects of the pinned Chromium revision (any checkout or clone that has
them). It projects the files `chromium/tree` touches into a temporary folder with `chromium/replay.py`,
reads every other file straight from the pinned commit, and never reads or writes a working tree.
"""
from functools import cache
import io
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / 'chromium'))
import replay  # noqa: E402

STRING_DIRS = ('chrome', 'components', 'extensions', 'ui', 'content', 'device', 'services', 'third_party/blink/public')
STRING_SUFFIXES = ('.grd', '.grdp', '.xtb')


class ChromiumView:
    def __init__(self, source, tree=REPO / 'chromium/tree'):
        self.source = Path(source).resolve()
        self.tree = Path(tree).resolve()
        self.delta = replay.Delta(self.tree)
        self.base = self.delta.pins['base']
        self._work = tempfile.TemporaryDirectory(prefix='aux-strings-')
        work = Path(self._work.name).resolve()
        self.projection = work / 'tree'
        self.delta.materialize(self.source, self.projection)
        self.delta.apply(self.projection, scratch=True)
        archive = replay.git(self.source, 'archive', '--format=tar', self.base, 'tools/grit')
        with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
            tar.extractall(work / 'grit', filter='data')
        self.grit = work / 'grit/tools/grit'
        self._reader = subprocess.Popen(replay.git_command(self.source, 'cat-file', '--batch'), stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, env=replay.git_env())
        listing = replay.git(self.source, 'ls-tree', '-r', '-z', '--name-only', self.base, '--', *STRING_DIRS)
        upstream = {name for name in listing.decode().split('\0') if name.endswith(STRING_SUFFIXES)}
        self.upstream_files = frozenset(upstream)
        added = {name for name in self.delta.added if name.startswith(tuple(d + '/' for d in STRING_DIRS))
                 and name.endswith(STRING_SUFFIXES)}
        self.files = frozenset((upstream | added) - self.delta.deleted)

    def close(self):
        self._reader.stdin.close()
        self._reader.wait()
        self._work.cleanup()

    def __enter__(self):
        return self

    def __exit__(self, *error):
        self.close()

    def changed(self, rel):
        """True when Aux's delta adds or modifies this file."""
        return rel in self.delta.files

    @cache
    def upstream(self, rel):
        """Text of the file at the pinned revision, or None."""
        request = f'{self.base}:{rel}'.encode()
        self._reader.stdin.write(request + b'\n')
        self._reader.stdin.flush()
        header = self._reader.stdout.readline()
        if header.endswith(b' missing\n'):
            return None
        size = int(header.split()[2])
        data = self._reader.stdout.read(size)
        self._reader.stdout.read(1)
        return data.decode('utf-8')

    @cache
    def read(self, rel):
        """Text of the file with Aux's delta applied, or None."""
        if rel in self.delta.deleted:
            return None
        if rel in self.delta.files:
            return (self.projection / rel).read_bytes().decode('utf-8')
        return self.upstream(rel)

