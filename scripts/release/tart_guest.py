"""Disposable Tart guests for release checks.

A guest is a fresh clone of a base image the operator names. It runs headless with one read-only shared folder,
which macOS guests mount at /Volumes/My Shared Files/<SHARE_NAME>, and scripts run in it as the image's admin user:

  exec  `tart exec`, through the Tart Guest Agent in the image. No network or credentials are involved.
  ssh   `ssh` to the guest's address as --ssh-user, with a key (--ssh-key, or ssh's own configuration and agent).
        Host keys aren't checked: each clone is new and lives for one run.

When the run ends the clone is stopped and then deleted, whatever happened. Nothing here touches a VM it did not
clone: no other VM is stopped, deleted or written, and the base image is only read by `tart clone`.
"""
import json
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path

SHARE_NAME = 'release'
SHARE = f'/Volumes/My Shared Files/{SHARE_NAME}'
# Apple's Virtualization framework runs at most two macOS guests at once on one Mac.
MAX_RUNNING = 2
SSH_OPTIONS = ('-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null',
               '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=10', '-o', 'LogLevel=ERROR')


class GuestError(Exception):
    """The guest itself misbehaved (it didn't clone, boot or answer): the run stops."""


@dataclass(frozen=True)
class Access:
    kind: str = 'exec'  # exec or ssh
    user: str = 'admin'
    key: Path | None = None


class Tart:
    """The tart command line, and the one way scripts reach a guest. Tests replace call() and spawn()."""

    def __init__(self, binary: str = 'tart', access: Access = Access()):
        self.binary, self.access = binary, access

    def call(self, argv: list, input: str | None = None, timeout: float | None = None) -> subprocess.CompletedProcess:
        try:
            return subprocess.run([str(a) for a in argv], input=input, capture_output=True, text=True,
                                  timeout=timeout)
        except subprocess.TimeoutExpired as error:
            raise GuestError(f'{Path(str(argv[0])).name} {argv[1]} timed out after {timeout} s') from error

    def spawn(self, argv: list, log: Path) -> subprocess.Popen:
        with open(log, 'ab') as stream:
            return subprocess.Popen([str(a) for a in argv], stdout=stream, stderr=subprocess.STDOUT,
                                    stdin=subprocess.DEVNULL, start_new_session=True)

    def tart(self, *args, timeout: float | None = 120) -> str:
        result = self.call([self.binary, *args], timeout=timeout)
        if result.returncode:
            raise GuestError(f"tart {' '.join(map(str, args))} exited {result.returncode}: "
                             f'{result.stderr.strip()[-400:]}')
        return result.stdout

    def vms(self) -> list:
        return json.loads(self.tart('list', '--format', 'json', timeout=60) or '[]')

    def names(self) -> set:
        return {vm['Name'] for vm in self.vms()}

    def running(self) -> list:
        return [vm['Name'] for vm in self.vms() if vm.get('State') == 'running' or vm.get('Running') is True]

    def sh(self, vm: str, script: str, timeout: float = 120) -> tuple[int, str]:
        """Runs `script` with /bin/sh in the guest; its exit status and combined output."""
        if self.access.kind == 'exec':
            argv = [self.binary, 'exec', '-i', vm, '/bin/sh', '-s']
        else:
            address = self.tart('ip', vm, '--wait', '120', timeout=150).strip()
            key = ['-i', str(self.access.key)] if self.access.key else []
            argv = ['ssh', *SSH_OPTIONS, *key, f'{self.access.user}@{address}', '/bin/sh -s']
        result = self.call(argv, input=script, timeout=timeout)
        return result.returncode, result.stdout + result.stderr


def capacity_problem(running: list, prefix: str, limit: int = MAX_RUNNING) -> str | None:
    """Why no guest may start now, or None. Another of this tool's guests means another run is active."""
    ours = [name for name in running if name.startswith(prefix)]
    if ours:
        return f"another acceptance guest is running ({', '.join(ours)}): wait for that run to finish"
    if len(running) >= limit:
        return f"{len(running)} guests already run ({', '.join(running)}); macOS runs at most {limit} at once"
    return None


class DisposableGuest:
    """A clone of `base` named `name`, headless with `share` mounted read-only at SHARE. A context manager: leaving it
    stops the clone and, unless `keep`, deletes it. Only a clone this object made is ever stopped or deleted."""

    def __init__(self, tart: Tart, base: str, name: str, prefix: str, share: Path, log: Path, keep: bool = False,
                 boot_timeout: float = 300):
        self.tart, self.base, self.name, self.prefix = tart, base, name, prefix
        self.share, self.log, self.keep, self.boot_timeout = share, log, keep, boot_timeout
        self.cloned = False
        self.process = None

    def __enter__(self):
        try:
            self.start()
        except BaseException:
            self.close()
            raise
        return self

    def __exit__(self, *_):
        self.close()

    def start(self):
        names = self.tart.names()
        if self.base not in names:
            raise GuestError(f'no Tart VM named {self.base} (tart list)')
        if self.name in names:
            raise GuestError(f'a VM named {self.name} already exists; a run never reuses one')
        problem = capacity_problem(self.tart.running(), self.prefix)
        if problem:
            raise GuestError(problem)
        self.tart.tart('clone', self.base, self.name, timeout=900)
        self.cloned = True
        self.process = self.tart.spawn([self.tart.binary, 'run', '--no-graphics',
                                        f'--dir={SHARE_NAME}:{self.share}:ro', self.name], self.log)
        deadline = time.monotonic() + self.boot_timeout
        while time.monotonic() < deadline:
            try:
                if self.tart.sh(self.name, ': step=ready\ntrue\n', timeout=30)[0] == 0:
                    return
            except GuestError:
                pass
            time.sleep(3)
        raise GuestError(f'{self.name} never answered over {self.tart.access.kind} in {self.boot_timeout:.0f} s')

    def sh(self, step: str, script: str, timeout: float = 120) -> tuple[int, str]:
        """Runs `script` in the guest. The first line names the step, for the evidence and for test doubles."""
        return self.tart.sh(self.name, f': step={step}\n{script}', timeout)

    def close(self):
        if not self.cloned:
            return
        try:
            if self.process is not None:
                try:
                    self.tart.call([self.tart.binary, 'stop', self.name, '--timeout', '60'], timeout=120)
                    self.process.wait(timeout=90)
                except (GuestError, subprocess.TimeoutExpired):
                    # Our own `tart run`, by its handle: it holds no other VM.
                    self.process.terminate()
                    self.process.wait(timeout=60)
                self.process = None
        finally:
            if not self.keep:
                self.tart.call([self.tart.binary, 'delete', self.name], timeout=300)
            self.cloned = False
