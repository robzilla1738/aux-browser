"""Compose the agent runtime from publisher distributions, Aux builds and Aux launchers."""
import argparse
import base64
import csv
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tarfile
import tempfile

from clean_runtime import clean_runtime
from runtime_common import extract, fetch, sha256
from update_packages import PACKAGES, PIP_VERSION, install_npm

HERE = Path(__file__).resolve().parent
PUBLISHERS = json.loads((HERE / 'distribution.json').read_text())
LAUNCHERS = HERE / 'launchers'
MANIFESTS = ('pdf-runtime', 'runtime', 'recording')
TEXT_ROOT = '/Applications/Aux.app/Contents/Resources/aux/agent-runtime'
SOURCE_VERSION = '1.0.0-aux-runtime.1'
PYTHON = '3.13'
BASE = Path('python/runtime')
VENV = Path('python/venv')
VENV_LIB = VENV / 'lib' / f'python{PYTHON}'
VENV_SITE = VENV_LIB / 'site-packages'
BASE_STDLIB = BASE / 'lib' / f'python{PYTHON}'
WHEEL_ROOTS = ('PIL', 'lxml')
# Tier 1 build/doc/GUI-only files unused by Aux's CLI agent runtime (keep node/LICENSE).
PRUNE_PATHS = (
    Path('node/include'),
    Path('node/share'),
    Path('node/CHANGELOG.md'),
    Path('node/README.md'),
    BASE / 'include',
    BASE / 'lib/pkgconfig',
    BASE_STDLIB / 'idlelib',
    BASE_STDLIB / 'turtledemo',
    BASE / 'bin/idle3',
    BASE / 'bin/idle3.13',
)
VENV_LIBPYTHON_LINK = '../../runtime/lib/libpython3.13.dylib'


def prune_runtime(stage: Path):
    """Drop unused C headers, man pages and IDLE/turtle demos while keeping licenses and tools."""
    for relative in PRUNE_PATHS:
        target = stage / relative
        if target.is_dir() and not target.is_symlink():
            shutil.rmtree(target)
        elif target.exists() or target.is_symlink():
            target.unlink()
        else:
            raise SystemExit(f'{relative}: expected Tier 1 prune target is missing from runtime stage')


def load_manifests():
    return [json.loads((HERE / f'{name}-macos15.json').read_text()) for name in MANIFESTS]


def native_inputs(built: Path, local_builds: list[str]):
    manifests = load_manifests()
    receipts = {}
    for name, manifest in zip(MANIFESTS, manifests):
        if name in local_builds:
            path = built / Path(manifest['built']).parts[0] / 'build-receipt.json'
            if not path.is_file():
                raise SystemExit(f'{path} missing. Build {name} first.')
            raw = path.read_bytes()
            receipt = json.loads(raw)
            if any(receipt.get(k) != manifest[k] for k in ('format', 'sources', 'deploymentTarget')):
                raise SystemExit(f'{path}: build inputs differ from the checked-in manifest')
            if set(receipt['files']) != set(manifest['files']):
                raise SystemExit(f'{path}: file inventory differs from the checked-in manifest')
            changes = {}
            for relative, digest in receipt['files'].items():
                entry = manifest['files'][relative]
                if digest != entry['sha256']:
                    changes[relative] = {'manifest': entry['sha256'], 'local': digest}
                    entry['sha256'] = digest
            receipts[name] = {'sha256': hashlib.sha256(raw).hexdigest(), 'changes': changes}
        for relative, info in manifest['files'].items():
            source = built / manifest['built'] / relative
            if not source.is_file() or sha256(source) != info['sha256']:
                raise SystemExit(f'{source} missing or hash mismatch for {name}')
    return manifests, receipts


def compose(stage: Path, built: Path, downloads: Path, work: Path) -> tuple[dict, dict]:
    return _compose(stage, built, downloads, work, load_manifests())


def _compose(stage: Path, built: Path, downloads: Path, work: Path, manifests: list[dict]):
    stage.mkdir()
    node = extract(PUBLISHERS['node'], fetch(PUBLISHERS['node'], downloads), work)
    node.rename(stage / 'node')
    install_npm(stage, downloads)

    python = extract(PUBLISHERS['python'], fetch(PUBLISHERS['python'], downloads), work)
    (stage / BASE).parent.mkdir()
    python.rename(stage / BASE)
    shutil.rmtree(stage / BASE_STDLIB / 'site-packages')
    for name in ('pip', 'pip3', 'pip3.13'):
        (stage / BASE / 'bin' / name).unlink()
    prune_runtime(stage)

    build_archive = fetch(PUBLISHERS['pythonBuild'], downloads)
    setup = subprocess.check_output(['/usr/bin/tar', '-xOf', build_archive, 'python/build/Modules/Setup.local'])
    configured = (built / 'macos15/src/cpython/Python-3.13.12/Modules/Setup.local').read_bytes()
    if setup != configured:
        raise SystemExit('compiled CPython module configuration differs from the publisher release')
    subprocess.run(['/usr/bin/tar', '-xf', build_archive, '-C', work, 'python/licenses'], check=True)
    licenses = stage / 'licenses'
    licenses.mkdir()
    (work / 'python/licenses').rename(licenses / 'python')

    native = {relative: spec for manifest in manifests for relative, spec in manifest['files'].items()}

    # The Python used to install the wheels is the same build as the shipped interpreter.
    place_native(stage, built, manifests, include_venv=False)
    install_venv(stage, downloads)
    place_native(stage, built, manifests, include_venv=True)
    install_launchers(stage)
    install_notices(licenses / 'pdf', built, manifests[0]['sources'])

    provenance = {
        'format': 'aux.runtime.provenance.v1',
        'archives': {**PUBLISHERS, 'npmAndPip': PACKAGES},
        'cpythonSetupSha256': hashlib.sha256(setup).hexdigest(),
        'nativeBuilds': [
            {'format': manifest['format'], 'sources': manifest['sources'],
             'files': {path: spec['sha256'] for path, spec in manifest['files'].items()}}
            for manifest in manifests
        ],
    }
    return native, provenance


def place_native(stage: Path, built: Path, manifests: list[dict], *, include_venv: bool):
    for manifest in manifests:
        for relative, spec in manifest['files'].items():
            if relative.startswith(f'{VENV}/') != include_venv:
                continue
            source = built / manifest['built'] / relative
            if sha256(source) != spec['sha256']:
                raise SystemExit(f'{source}: does not match the independent native build manifest')
            target = stage / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)
            target.chmod(spec.get('mode', stat.S_IMODE(source.stat().st_mode)))


def install_venv(stage: Path, downloads: Path):
    python = stage / VENV / 'bin/python'
    env = {'PATH': '/usr/bin:/bin', 'HOME': str(stage / 'tmp'), 'PYTHONDONTWRITEBYTECODE': '1'}
    (stage / 'tmp').mkdir()
    interpreter = stage / BASE / 'bin/python3'
    subprocess.run([interpreter, '-B', '-m', 'venv', '--copies', '--without-pip', stage / VENV], env=env, check=True)
    venv_libpython = stage / VENV / 'lib/libpython3.13.dylib'
    if venv_libpython.exists() or venv_libpython.is_symlink():
        venv_libpython.unlink()
    venv_libpython.symlink_to(VENV_LIBPYTHON_LINK)
    pip = fetch(PACKAGES['pip'], downloads)
    wheels = [fetch(spec, downloads) for spec in PUBLISHERS['wheels']]
    subprocess.run([
        python, '-B', '-m', 'pip', 'install', '--no-deps', '--no-index', '--no-compile',
        '--disable-pip-version-check', '--no-cache-dir', pip, *wheels
    ], env={**env, 'PYTHONPATH': str(pip), 'PIP_CONFIG_FILE': os.devnull}, check=True)

    publishers = {re.sub(r'[-_.]+', '-', spec['name']).lower(): spec for spec in [PACKAGES['pip'], *PUBLISHERS['wheels']]}
    for direct_url in (stage / VENV_SITE).glob('*.dist-info/direct_url.json'):
        package = direct_url.parent.name.split('-', 1)[0]
        spec = publishers[re.sub(r'[-_.]+', '-', package).lower()]
        origin = json.loads(direct_url.read_text())
        direct_url.write_text(json.dumps({**origin, 'url': spec['url']}) + '\n')

    subprocess.run([interpreter, '-I', '-B', '-m', 'compileall', '-q', '-j', '4',
                    '--invalidation-mode', 'unchecked-hash', '-s', stage, stage / VENV_SITE], env=env, check=True)

    # Keep the upstream wheel's Python, documentation and licenses. All wheel Mach-Os come
    # from the macOS 15 build matrix and its pinned independent sources.
    for package in WHEEL_ROOTS:
        for path in (stage / VENV_SITE / package).rglob('*'):
            if path.suffix in ('.so', '.dylib'):
                path.unlink()

    ensurepip = stage / BASE_STDLIB / 'ensurepip'
    (old_wheel,) = (ensurepip / '_bundled').glob('pip-*.whl')
    old_version = old_wheel.name.split('-')[1]
    old_wheel.unlink()
    shutil.copyfile(pip, old_wheel.with_name(pip.name))
    module = ensurepip / '__init__.py'
    text, count = re.subn(rf'^_PIP_VERSION = "{re.escape(old_version)}"$', f'_PIP_VERSION = "{PIP_VERSION}"',
                          module.read_text(), flags=re.M)
    if count != 1:
        raise SystemExit('ensurepip: publisher pip version declaration is missing')
    module.write_text(text)

    for path in [stage / VENV / 'pyvenv.cfg', *(stage / VENV / 'bin').iterdir()]:
        if path.is_file() and not path.name.startswith('python'):
            data = path.read_bytes()
            if os.fsencode(stage) in data:
                path.write_bytes(data.replace(os.fsencode(stage), TEXT_ROOT.encode()))


def record_wheels(stage: Path):
    """Keep RECORD entries accurate after the native modules have been signed."""
    site = stage / VENV_SITE
    for record in site.glob('*.dist-info/RECORD'):
        rows = set()
        with record.open(newline='') as file:
            for path, _, _ in csv.reader(file):
                if (site / path).is_file():
                    rows.add(path)
        for package in WHEEL_ROOTS:
            if record.parent.name.split('-', 1)[0].lower() == {'PIL': 'pillow', 'lxml': 'lxml'}[package]:
                rows.update(path.relative_to(site).as_posix() for path in (site / package).rglob('*')
                            if path.is_file() and path.suffix != '.pyc')
        relative = record.relative_to(site).as_posix()
        with record.open('w', newline='') as file:
            writer = csv.writer(file)
            for path in sorted(rows - {relative}):
                data = (site / path).read_bytes()
                digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b'=').decode()
                writer.writerow((path, f'sha256={digest}', len(data)))
            writer.writerow((relative, '', ''))


def install_launchers(stage: Path):
    folders = {name: f'native/bin/{name}' for name in ('pdfinfo', 'pdftoppm', 'pdftotext', 'rg')}
    folders['node'] = 'node/bin/node'
    commands = {name: f'exec "$runtime/{executable}" "$@"' for name, executable in folders.items()}
    for name in ('npm', 'npx'):
        commands[name] = f'exec "$runtime/node/bin/node" "$runtime/node/lib/node_modules/npm/bin/{name}-cli.js" "$@"'
    for name in ('pip', 'pip3'):
        commands[name] = 'exec "$runtime/bin/python" -m pip "$@"'
    for name in ('python', 'python3', 'python3.13'):
        commands[name] = '\n'.join((
            'export PYTHONHOME="$runtime/python/runtime"',
            'python="$runtime/python/venv/bin/python"',
            'PYTHONPATH= "$python" -P -S -B "$runtime/prepare-python.py" "$runtime/python/venv" || exit',
            'exec "$python" "$@"',
        ))
    bin_dir = stage / 'bin'
    bin_dir.mkdir()
    template = (LAUNCHERS / 'tool.sh').read_text()
    for name, command in commands.items():
        target = bin_dir / name
        target.write_text(template.replace('@RUN@', command))
        target.chmod(0o755)
    for name in ('env.sh', 'prepare-python.py'):
        shutil.copyfile(LAUNCHERS / name, stage / name)
    (stage / '.npmrc').write_text('audit=false\nfund=false\nupdate-notifier=false\n')
    (stage / 'openssl.cnf').write_text('# Use OpenSSL defaults within Aux task processes.\n')
    (stage / 'version.txt').write_text(f'{SOURCE_VERSION}\n')
    (stage / 'manifest.txt').write_text(
        f'version={SOURCE_VERSION}\nplatform=darwin-arm64\n'
        f'python_url={PUBLISHERS["python"]["url"]}\nnode_url={PUBLISHERS["node"]["url"]}\n'
        'native_tools_source=aux-rebuilt-from-upstream\n'
    )


def install_notices(target: Path, built: Path, sources: list[dict]):
    named = re.compile(r'^(?:copying|copyright|licen[cs]e|patents)(?:[.-].*|$)', re.I)
    for source in sources:
        archive_path = fetch(source, built / 'pdf-macos15/sources')
        with tarfile.open(archive_path) as archive:
            candidates = []
            for member in archive.getmembers():
                name = Path(member.name)
                locations = {(), ('docs',), ('nspr',), ('nss',)}
                folders = name.parts[1:-1]
                is_notice = ((folders in locations and named.match(name.name))
                             or folders == ('LICENSES',)
                             or folders == ('docs',) and name.name in {'FTL.TXT', 'GPLv2.TXT'})
                if member.isfile() and is_notice:
                    candidates.append((member, Path(*name.parts[1:])))
            if not candidates:
                raise SystemExit(f'{archive_path}: no license found')
            for member, relative in candidates:
                path = target / source['name'] / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(archive.extractfile(member).read())


def main():
    parser = argparse.ArgumentParser(description="Stage an agent runtime for local checks without release signing.")
    parser.add_argument('--runtime', type=Path, default=HERE.parents[1] / 'out/runtime',
                        help='directory containing the three native builds')
    parser.add_argument('--out', type=Path, required=True, help='new output directory')
    parser.add_argument('--downloads', type=Path, help='cache for verified publisher archives')
    parser.add_argument('--local-builds', nargs='+', choices=MANIFESTS, default=[],
                        help='use local build receipts for these components only')
    args = parser.parse_args()
    built = args.runtime.resolve()
    downloads = (args.downloads or built / 'packages').resolve()
    out = args.out.absolute()
    if out.exists() or out.is_symlink():
        parser.error(f'{out} already exists. Choose a new output directory.')
    manifests, receipts = native_inputs(built, args.local_builds)
    out.mkdir(parents=True)
    runtime = out / 'agent-runtime'
    with tempfile.TemporaryDirectory(dir=out) as temporary:
        native, provenance = _compose(runtime, built, downloads, Path(temporary), manifests)
        clean_runtime(runtime, runtime / BASE / 'bin/python3')
        record_wheels(runtime)
    if receipts:
        provenance['localBuildReceipts'] = receipts
    (out / 'provenance.json').write_text(json.dumps(provenance, indent=2) + '\n')
    print(f'Staged {len(native)} manifest files in {runtime}')


if __name__ == '__main__':
    main()
