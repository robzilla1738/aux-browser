#!/usr/bin/env python3
"""Exercise the real recorder's MJPEG stdin in WebM and MP4, without Homebrew on PATH.

Usage: check-recording.py [path/to/ffmpeg]
ffprobe is a verification tool on the build Mac, not a runtime dependency.
"""
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def main():
    encoder = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else ROOT / 'out/runtime/recording/tree/native/bin/ffmpeg'
    probe = shutil.which('ffprobe')
    if not probe:
        raise SystemExit('ffprobe is required on the build Mac for recording verification')
    if str(ROOT).encode() in encoder.read_bytes():
        raise SystemExit('The encoder contains its local build path')
    build = subprocess.check_output(['xcrun', 'vtool', '-show-build', str(encoder)], text=True)
    assert 'minos 15.0' in build
    links = subprocess.check_output(['otool', '-L', str(encoder)], text=True).splitlines()[1:]
    assert all(line.strip().startswith(('/usr/lib/', '/System/Library/')) for line in links), links
    checks = {}
    with tempfile.TemporaryDirectory(prefix='aux-recording-check-') as directory:
        work = Path(directory)
        jpeg = work / 'frame.jpg'
        subprocess.run(['/usr/bin/sips', '-Z', '64', '-s', 'format', 'jpeg', str(ROOT / 'assets/brand/aux-icon-1024.png'),
                        '--out', str(jpeg)], check=True, capture_output=True)
        env = {'PATH': '/usr/bin:/bin', 'HOME': directory}
        for extension, codec, options in [
            ('webm', 'vp8', ['-c:v', 'libvpx', '-b:v', '1M', '-deadline', 'realtime']),
            ('mp4', 'h264', ['-c:v', 'h264_videotoolbox', '-allow_sw', '1', '-b:v', '2M', '-movflags', '+faststart']),
        ]:
            target = work / f'video.{extension}'
            subprocess.run([str(encoder), '-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-c:v', 'mjpeg',
                            '-framerate', '25', '-i', '-', '-vf', 'scale=64:64', *options, '-pix_fmt', 'yuv420p', '-y', str(target)],
                           input=jpeg.read_bytes() * 10, env=env, capture_output=True, check=True)
            result = json.loads(subprocess.check_output([probe, '-v', 'error', '-count_frames', '-show_entries',
                                'stream=codec_name,width,height,nb_read_frames', '-show_entries', 'format=duration', '-of', 'json', str(target)]))
            stream = result['streams'][0]
            assert stream['codec_name'] == codec and stream['width'] == stream['height'] == 64
            assert int(stream['nb_read_frames']) == 10 and float(result['format']['duration']) == 0.4
            checks[extension] = result
    print(json.dumps({'input': '10 MJPEG frames on stdin', 'path': 'system-only', 'minimumMacOS': '15.0', 'checks': checks}))


if __name__ == '__main__':
    main()
