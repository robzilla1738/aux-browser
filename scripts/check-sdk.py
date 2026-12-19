"""Verify the bundled Swift package against the reviewed Computer Use snapshot."""
import hashlib
import json
from pathlib import Path

folder = Path(__file__).resolve().parent
sdk = folder.parent / 'packages/computer-use'
expected = json.loads((folder / 'computer-use.json').read_text())
actual = {}
if sdk.is_symlink():
    raise SystemExit('Expected a local SDK directory')
for path in sdk.rglob('*'):
    relative = path.relative_to(sdk)
    if relative.parts[0] in ('.build', '.swiftpm'):
        continue
    if path.is_symlink():
        raise SystemExit(f'Unexpected SDK symlink at {relative}')
    if path.is_file():
        actual[relative.as_posix()] = hashlib.sha256(path.read_bytes()).hexdigest()
if actual != expected:
    raise SystemExit('Review the SDK changes before refreshing scripts/computer-use.json')
print(f'Verified {len(actual)} Computer Use package inputs')
