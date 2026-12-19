#!/usr/bin/env python3
"""Build Aux's standalone VP8/H.264 recorder for macOS 15 arm64.

Uses Xcode tools, pinned libvpx and FFmpeg source, and the system VideoToolbox
encoder. GPL components stay disabled.
The unsigned tree is an input to the release's signed, pinned runtime.
"""
import argparse
import json
import os
import shutil
from pathlib import Path

from runtime_common import extract, fetch, output, run, sha256

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
MANIFEST = HERE / 'recording-macos15.json'
OUT = ROOT / 'out/runtime/recording'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--jobs', type=int, default=max(1, (os.cpu_count() or 2) - 2))
    args = parser.parse_args()
    manifest = json.loads(MANIFEST.read_text())
    if os.uname().machine != manifest['arch']:
        raise SystemExit('Build the recording runtime on an arm64 Mac')
    prefix = OUT / 'prefix'
    pkg = shutil.which('pkg-config')
    if not pkg:
        raise SystemExit('pkg-config is required to build the pinned libvpx dependency')
    flags = f'-O2 -mmacosx-version-min=15.0 -ffile-prefix-map={OUT}=/aux-recording'
    env = {'HOME': os.environ['HOME'], 'PATH': '/usr/bin:/bin:/usr/sbin:/sbin',
           'MACOSX_DEPLOYMENT_TARGET': '15.0', 'SDKROOT': output('xcrun', '--sdk', 'macosx', '--show-sdk-path').strip(),
           'CC': '/usr/bin/clang', 'CXX': '/usr/bin/clang++', 'CFLAGS': flags, 'CXXFLAGS': flags,
           'LDFLAGS': '-mmacosx-version-min=15.0', 'LC_ALL': 'C',
           'PKG_CONFIG_LIBDIR': str(prefix / 'lib/pkgconfig')}
    sources = {source['name']: extract(source, fetch(source, OUT / 'sources'), OUT / 'src') for source in manifest['sources']}
    vpx = sources['libvpx']
    run([vpx / 'configure', '--target=arm64-darwin24-gcc', f'--prefix={prefix}', '--enable-pic',
         '--disable-shared', '--enable-static', '--disable-examples', '--disable-tools', '--disable-docs',
         '--disable-unit-tests', '--disable-vp9', '--disable-webm-io', '--disable-libyuv'], cwd=vpx, env=env)
    vpx_config = vpx / 'vpx_config.c'
    vpx_config.write_text(vpx_config.read_text().replace(str(OUT), '/aux-recording'))
    run(['make', f'-j{args.jobs}'], cwd=vpx, env=env)
    run(['make', 'install'], cwd=vpx, env=env)
    ffmpeg = sources['ffmpeg']
    run([ffmpeg / 'configure', '--target-os=darwin', '--arch=aarch64', '--cc=/usr/bin/clang',
         '--disable-autodetect', '--disable-everything', '--disable-network', '--disable-doc', '--disable-debug',
         '--disable-shared', '--enable-static', '--enable-pthreads', '--enable-libvpx', '--enable-videotoolbox',
         '--enable-encoder=libvpx_vp8,h264_videotoolbox', '--enable-decoder=mjpeg', '--enable-parser=mjpeg',
         '--enable-demuxer=image2,image2pipe', '--enable-muxer=webm,mp4', '--enable-protocol=file,pipe,fd',
         '--enable-filter=scale,format', '--enable-swscale', '--enable-avfilter', '--enable-ffmpeg', '--disable-ffplay',
         '--disable-ffprobe', f'--pkg-config={pkg}', f'--extra-cflags={flags}',
         '--extra-ldflags=-mmacosx-version-min=15.0'], cwd=ffmpeg, env=env)
    # FFmpeg embeds its configure arguments; retain the recipe with a neutral
    # build root rather than publishing the developer's local directory.
    header = ffmpeg / 'config.h'
    header.write_text(''.join(line.replace(str(OUT), '/aux-recording') if line.startswith('#define FFMPEG_CONFIGURATION ') else line
                              for line in header.read_text().splitlines(keepends=True)))
    run(['make', f'-j{args.jobs}', 'ffmpeg'], cwd=ffmpeg, env=env)
    tree = OUT / 'tree'
    target = tree / 'native/bin/ffmpeg'
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(ffmpeg / 'ffmpeg', target)
    target.chmod(0o755)
    if str(ROOT).encode() in target.read_bytes():
        raise SystemExit('The recording binary still contains the local repository path')
    licenses = tree / 'licenses/recording'
    licenses.mkdir(parents=True, exist_ok=True)
    for source, destination in [(ffmpeg / 'COPYING.LGPLv2.1', 'FFmpeg-LGPL-2.1.txt'),
                                (vpx / 'LICENSE', 'libvpx-LICENSE.txt'), (vpx / 'PATENTS', 'libvpx-PATENTS.txt'),
                                (HERE / 'recording-NOTICE.txt', 'NOTICE.txt')]:
        shutil.copyfile(source, licenses / destination)
    receipt = {'format': manifest['format'], 'sources': manifest['sources'], 'deploymentTarget': '15.0',
               'files': {str(file.relative_to(tree)): sha256(file) for file in tree.rglob('*') if file.is_file()},
               'version': output(str(target), '-version')}
    (OUT / 'build-receipt.json').write_text(json.dumps(receipt, indent=1) + '\n')
    print(json.dumps(receipt['files']))


if __name__ == '__main__':
    main()
