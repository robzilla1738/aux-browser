"""Opt-in online check of the public EZDRM FairPlay demo in the bridge, signed for development.

Plays and seeks Bitmovin's documented EZDRM demo stream in the synthetic host of check.py, which needs the same
Apple-issued code-signing identity and team. This reaches the demo's servers; nothing else in these checks does. The
probe shows one small window while it plays, without taking keyboard focus.

    python3 -IB tests/playback.py NEW_DIRECTORY --identity "Apple Development: Name (ID)" --team TEAMID12345
"""

import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, str(Path(__file__).resolve().parent))
from check import SRC, arguments, build_module, build_probe  # noqa: E402


class Demo(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != '/fairplay':
            self.send_error(404)
            return
        page = (SRC / 'fairplay.html').read_text()
        report = "fetch('/protected-result', {method: 'POST', body: JSON.stringify(result)})"
        assert page.count(report) == 1
        self.send_response(200)
        self.send_header('Content-Type', 'text/html')
        self.end_headers()
        self.wfile.write(page.replace(report, "window.playbackResult = result").encode())


def main():
    args = arguments(__doc__)
    output = args.new_directory
    binary = build_probe(output, build_module(output, args.identity, args.team), args.identity, args.team)
    home = output / 'home'
    home.mkdir()
    with ThreadingHTTPServer(('127.0.0.1', 0), Demo) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        origin = f'http://127.0.0.1:{server.server_port}/'
        try:
            result = subprocess.check_output(
                [binary, 'private:' + str(uuid.uuid4()), origin, 'fairplay'],
                env=dict(os.environ, HOME=str(home), CFFIXED_USER_HOME=str(home)),
                text=True, timeout=40)
        finally:
            server.shutdown()
    stats = json.loads(result)
    print(json.dumps(stats))
    if stats.get('stage') != 'played' or stats.get('seconds', 0) < 15 or not stats.get('width'):
        raise SystemExit('The playback and seek check failed')


if __name__ == '__main__':
    main()
