Aux recording runtime: corresponding source and build instructions

This archive contains the pinned upstream FFmpeg and libvpx source archives,
the complete build recipe, licenses and configuration. The recipe neutralizes
generated configuration metadata so local build directory names do not ship.
FFmpeg is distributed under LGPL 2.1; libvpx carries its BSD license and patent
grant. GPL components are disabled.

On an Apple silicon Mac, install Xcode, Python 3.12 or later, and pkg-config.
The reference binary uses Xcode 27.0 and the macOS 27.0 SDK. From the root
of this archive run

  python3 scripts/runtime/build-recording.py --jobs 6

The executable is written to out/runtime/recording/tree/native/bin/ffmpeg.
It targets macOS 15, encodes VP8 WebM and VideoToolbox H.264 MP4, and has no
network protocols enabled. Code signing is a separate release step and is not
needed to rebuild the executable. The build can use the enclosed source
archives without downloading them again.

Upstream licenses and patent notices are inside the upstream archives and
copied into out/runtime/recording/tree/licenses/recording by the recipe.
This archive contains the standalone recorder's source and build scripts.
It contains no Aux application source or signing credentials.

The packaged notice retains the source address from the original release.
Current source information is at
https://withaux.com/downloads/recording-runtime-source.html
