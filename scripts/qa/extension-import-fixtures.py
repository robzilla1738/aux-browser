#!/usr/bin/env python3
"""Build or serve synthetic unsigned extension import fixtures. See scripts/qa/README.md."""

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import plistlib
import secrets
from zipfile import ZipFile, ZIP_DEFLATED


HERE = Path(__file__).resolve().parent
TEMPLATES = HERE / 'extension-import'
OUTPUT = HERE.parents[1] / 'out' / 'extension-import-qa'
HOST = '127.0.0.1'
FAMILIES = ('Chrome', 'Firefox', 'Safari')


def web_extension(folder, family, run):
    folder.mkdir(parents=True)
    firefox = family == 'Firefox'
    name = f'{family} QA {run[:6]} (synthetic, unsigned)'
    manifest = {
        'manifest_version': 3,
        'name': name,
        'version': '1.0',
        'description': 'Synthetic unsigned Aux import test. Only runs on its own loopback test page.',
        'permissions': ['storage'],
        'action': {'default_title': name, 'default_popup': 'popup.html'},
        'content_scripts': [{
            'matches': [f'http://{HOST}/aux-extension-qa/{run}/'],
            'js': ['client.js'],
            'run_at': 'document_idle',
        }],
        'background': {'scripts': ['background.js']} if firefox else {'service_worker': 'background.js'},
    }
    if firefox:
        manifest['browser_specific_settings'] = {'gecko': {'id': f'aux-qa-{run}@example.invalid'}}
    (folder / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    for file in ('background.js', 'client.js', 'popup.html'):
        source = (TEMPLATES / file).read_text()
        source = source.replace('QA_API', 'browser' if firefox else 'chrome')
        (folder / file).write_text(source.replace('QA_FAMILY', family).replace('QA_RUN', run))


def safari_container(folder, run):
    """Bundle metadata and web resources only. No executable or native extension code."""
    extension = folder / 'Contents/PlugIns/Safari-QA.appex'
    for bundle, kind in [(folder, 'APPL'), (extension, 'XPC!')]:
        identifier = 'invalid.example.aux.qa.' + run
        info = {
            'CFBundleIdentifier': identifier,
            'CFBundleName': 'Safari QA (synthetic, unsigned)',
            'CFBundlePackageType': kind,
            'CFBundleShortVersionString': '1.0',
            'CFBundleVersion': '1',
        }
        if kind == 'XPC!':
            info['CFBundleIdentifier'] += '.extension'
            info['NSExtension'] = {'NSExtensionPointIdentifier': 'com.apple.Safari.web-extension'}
        contents = bundle / 'Contents'
        contents.mkdir(parents=True)
        (contents / 'Info.plist').write_bytes(plistlib.dumps(info))
    web_extension(extension / 'Contents/Resources', 'Safari', run)


def build():
    run = secrets.token_hex(10)
    folder = OUTPUT / run
    folder.mkdir(parents=True)
    for family, suffix in [('Chrome', '.zip'), ('Firefox', '.xpi')]:
        unpacked = folder / 'unpacked' / family
        web_extension(unpacked, family, run)
        with ZipFile(folder / (family + '-QA' + suffix), 'x', ZIP_DEFLATED) as package:
            for file in sorted(unpacked.iterdir()):
                package.write(file, file.name)
    safari_container(folder / 'Safari-QA.app', run)
    print(folder)


def serve(folder):
    run = folder.name
    if not folder.is_dir() or len(run) != 20 or any(c not in '0123456789abcdef' for c in run):
        raise SystemExit('Expected a run directory printed by build')
    path = f'/aux-extension-qa/{run}/'
    rows = ''.join(
        f'<section id="{family}"><h2>{family}</h2><strong>Waiting</strong>'
        '<output>Import the package and reload this page.</output></section>'
        for family in FAMILIES
    )
    body = (TEMPLATES / 'index.html').read_text().replace('QA_ROWS', rows).replace('QA_RUN', run).encode()

    class Fixture(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.path != path or self.headers.get('Host') != f'{HOST}:{self.server.server_port}':
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:")
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer((HOST, 0), Fixture) as server:
        print(f'http://{HOST}:{server.server_port}{path}', flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('build', help='Print the path to a fresh set of packages')
    commands.add_parser('serve', help='Serve one local page until interrupted').add_argument('folder', type=Path)
    args = parser.parse_args()
    if args.command == 'build':
        build()
    else:
        serve(args.folder.resolve())
