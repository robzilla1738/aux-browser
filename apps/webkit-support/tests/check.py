"""Exercise the bridge, signed for development, in a synthetic AppKit host with no visible windows.

The host loads the bridge through the production loader (AuxWebKitLoader.h), which admits only a module whose SHA-256 the
host's Info.plist seals and whose signature is Apple-issued for the host's team, with the bridge's identifier. So this
check needs a code-signing identity issued by Apple (Apple Development or Developer ID Application) in your keychain, and
its team. It builds the module with build.sh, signs a copy, pins it in a probe host signed by the same identity, then
drives navigation, sessions, extensions, media and storage against a loopback fixture server. Each probe runs with its
own temporary HOME.

    python3 -IB tests/check.py NEW_DIRECTORY --identity "Apple Development: Name (ID)" --team TEAMID12345
"""

import argparse
import hashlib
import html
import os
import plistlib
import re
import shutil
import subprocess
import sys
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SRC = Path(__file__).resolve().parent
SOURCE = SRC.parent
sys.path.insert(0, str(SOURCE))
import headers  # noqa: E402
MODULE = "AuxWebKit.dylib"
IDENTIFIER = "dev.aux.browser.webkit.v1"


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers['Content-Length']))
        self.server.posts.append((self.path, body))
        if self.path == '/post':
            self.send_response(307)
            self.send_header('Location', '/posted')
            self.end_headers()
            return
        self.send_response(200)
        self.send_header('Content-Type', 'text/html')
        self.end_headers()
        self.wfile.write(b'<title>submitted</title>')

    def do_GET(self):
        self.server.gets.append(self.path)
        agent = self.headers['User-Agent']
        if self.path == '/workflow':
            self.server.agent = agent
        if self.path == '/offline':
            self.close_connection = True
            return
        seen = int('http=1' in self.headers.get('Cookie', '').split('; '))
        self.send_response(200)
        self.send_header('Content-Type', 'text/html')
        self.send_header('Cache-Control', 'no-store')
        if self.path == '/seed':
            self.send_header('Set-Cookie', 'http=1; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax')
        self.end_headers()
        if self.path == '/media':
            self.wfile.write((SRC / 'media.html').read_bytes())
            return
        # Give the styled site a real, conflicting baseline. The bare site
        # has no author stylesheet at all and tests user-origin CSS alone.
        styles = ''
        if self.path in ('/extensions', '/excluded'):
            styles = '<style>body { font: 14px system-ui } #link { display: block; height: 32px }</style>'
        self.wfile.write(f'''<!doctype html>{styles}<script data-agent="{html.escape(agent)}">
            window.agentMatchesRequest = navigator.userAgent === document.currentScript.dataset.agent;
            document.title = "{seen}" + Number(!!localStorage.marker) + Number(document.cookie === 'script=1');
            if (location.pathname === '/seed') {{
                localStorage.marker = '1';
                document.cookie = 'script=1; Path=/; Max-Age=3600; SameSite=Lax';
            }} else if (location.pathname === '/dismiss') {{
                addEventListener('pagehide', () => localStorage.marker = '1', {{once: true}});
            }}
        </script><a id=link href="/link">route</a><a id=tab target="_blank" href="/tab">tab</a>
        <form action="/post" method=post><input name=action value=done></form>'''.encode())


def signing(identity, team):
    """The identity, once the keychain holds it as a valid code-signing identity; otherwise why this check cannot run."""
    found = subprocess.run(["security", "find-identity", "-v", "-p", "codesigning"], capture_output=True, text=True).stdout
    if f'"{identity}"' not in found:
        raise SystemExit(f"No valid code-signing identity named {identity!r} is in your keychain. The bridge's loader admits "
                         "only an Apple-issued signature (Apple Development or Developer ID Application), so this check "
                         "cannot run without one. tests/offline.py covers the bridge without signing.")
    if not re.fullmatch(r"[A-Z0-9]{10}", team):
        raise SystemExit("Pass --team with the identity's ten-character Apple team identifier")
    return identity


def sign(path, identity, team, *options):
    subprocess.run(["codesign", "--force", "--sign", identity, "--timestamp=none", "--options", "runtime", *options, path], check=True)
    details = subprocess.run(["codesign", "-dvv", path], capture_output=True, text=True, check=True).stderr
    if f"TeamIdentifier={team}" not in details.splitlines():
        raise SystemExit(f"{identity!r} does not sign for team {team}; pass the team its certificate names")


def build_module(directory, identity, team):
    """The bridge from build.sh, signed with the bridge's identifier."""
    built = directory / "module"
    subprocess.run(["bash", SOURCE / "build.sh", built, "--unsigned"], check=True, timeout=120)
    sign(built / MODULE, identity, team, "--identifier", IDENTIFIER)
    return built / MODULE


def build_probe(directory, module, identity, team, *, reject=False):
    app = directory / "Probe.app"
    binary = app / "Contents/MacOS/Probe"
    binary.parent.mkdir(parents=True, exist_ok=True)
    info = {"CFBundleIdentifier": "dev.aux.browser.webkit.probe", "CFBundleExecutable": "Probe",
            "CFBundlePackageType": "APPL", "LSBackgroundOnly": True}
    bridge = app / "Contents/Frameworks" / MODULE
    bridge.parent.mkdir(exist_ok=True)
    shutil.copyfile(module, bridge)
    bridge.chmod(0o755)
    info["AuxWebKitSHA256"] = bytes(32) if reject else hashlib.sha256(bridge.read_bytes()).digest()
    (app / "Contents/Info.plist").write_bytes(plistlib.dumps(info))
    # The release browser's loader: the bridge must carry the team's Apple-issued signature.
    subprocess.run(["xcrun", "clang", "-fobjc-arc", "-Wall", "-Wextra", "-Werror", "-arch", "arm64",
                    "-mmacosx-version-min=15.0", "-DOFFICIAL_BUILD", *headers.include(directory / "include", team),
                    "-framework", "AppKit", "-framework", "Security", SRC / "Probe.m", "-o", binary], check=True)
    sign(app, identity, team)
    subprocess.run(["codesign", "--verify", "--deep", "--strict", app], check=True)
    return binary


def arguments(description):
    parser = argparse.ArgumentParser(description=description, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("new_directory", type=Path)
    parser.add_argument("--identity", required=True, help="Apple-issued code-signing identity in your keychain")
    parser.add_argument("--team", required=True, help="That identity's Apple team identifier")
    args = parser.parse_args()
    args.identity = signing(args.identity, args.team)
    args.new_directory = args.new_directory.resolve()
    args.new_directory.mkdir(mode=0o700)
    return args


def main():
    args = arguments(__doc__)
    directory, identity, team = args.new_directory, args.identity, args.team
    module = build_module(directory, identity, team)
    binary = build_probe(directory, module, identity, team)
    home = directory / ("test-home-" + uuid.uuid4().hex)
    home.mkdir()
    env = dict(os.environ, HOME=str(home), CFFIXED_USER_HOME=str(home))
    env["AUX_FIXTURE_EXTENSION"] = str(SRC / "extension")
    rejected = build_probe(directory / "bad-pin", module, identity, team, reject=True)
    subprocess.run([rejected, "unused", "unused", "reject"], env=env, timeout=20, check=True)
    print("Invalid signed bundle pin rejected before loading")
    with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        server.posts, server.gets = [], []
        threading.Thread(target=server.serve_forever, daemon=True).start()
        origin = f"http://127.0.0.1:{server.server_port}/"

        def run(group, mode):
            result = subprocess.run([binary, group, origin, mode],
                                    env=env, text=True, stdout=subprocess.PIPE, timeout=20, check=True)
            return result.stdout.strip()

        workflow = run(str(uuid.uuid4()), "workflow")
        assert workflow == "workflow"
        # The initial document is selected server-side, before any script runs.
        assert "Macintosh" in server.agent and "AppleWebKit/" in server.agent, server.agent
        assert " Version/" in server.agent and " Safari/" in server.agent and server.agent.endswith(" Aux"), server.agent
        assert server.posts == [("/post", b"action=done"), ("/posted", b"action=done")]
        assert not {"/link", "/tab", "/posted", "/post"}.intersection(server.gets)
        print("Navigation, session isolation, reparent, history, GET routing, and 307 POST passed")
        for prefix in ("", "private:"):
            result = run(prefix + str(uuid.uuid4()), "extensions")
            assert result in ("extensions", "unavailable"), result
            if result == "extensions":
                assert "/canceled" not in server.gets, server.gets
            print("WebExtension fixture", prefix or "persistent:", result)
        group = "private:" + str(uuid.uuid4())
        assert run(group, "media") == "media"
        print("Detached audio, background controls, mute and Media Session actions passed")
        private = [run(group, mode) for mode in ("seed", "read")]
        assert private == ["000", "000"]
        # A page can save its final state during teardown. An early store
        # metadata request alone cannot prove the old document detached.
        group = str(uuid.uuid4())
        dismissed = [run(group, mode) for mode in ("dismiss", "read")]
        assert dismissed == ["000", "010"], dismissed
        print("Pagehide-only local storage survived immediate restart")
        results = []
        for _ in range(int(os.getenv("AUX_WEBKIT_RESTARTS", "3"))):
            group = str(uuid.uuid4())
            markers = [run(group, mode) for mode in ("seed", "read")]
            print("Rapid restart markers:", markers, flush=True)
            results.append(markers)
        assert all(pair == ["000", "111"] for pair in results)




if __name__ == "__main__":
    main()
