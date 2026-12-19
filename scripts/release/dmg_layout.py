"""The disk image window's layout, written as Finder's own .DS_Store, so packaging never scripts Finder.

layout(volume, window, icons, background, surface) writes <volume>/.DS_Store: an icon view with no
toolbar or sidebar, the window's frame, the background picture and the color under it, and each item at
its point. The background is an alias record (what Finder stores as backgroundImageAlias), resolved by
volume name, file IDs and path, so the image must be mounted at /Volumes/<name> while this runs.

Finder stores the window's frame, not its content: the content is what the frame leaves after the title
bar and whichever of the tab, path and status bars that person's Finder shows, and those are their
settings, not the image's (the Show… keys written here do not turn them off). No frame is right for
everyone, so nothing depends on it: the frame fits a Finder that shows the title bar alone, the picture
is taller than any content the frame can leave and plain from its design height down, and the color
under the picture is the picture's last row.
"""
import os
import plistlib
import struct
from pathlib import Path

HFS_EPOCH = 2082844800  # Seconds from 1904-01-01 (HFS) to 1970-01-01 (Unix).
PAGE = 4096
# The title bar of a Finder window with its toolbar hidden, in points: 32 on macOS 26 and 27, 28 on macOS 15.
# It is the only bar a Finder with default settings shows; each bar a person turned on takes its height
# from the content (measured on macOS 27: tab bar 36, path bar 28; the status bar is about as tall), and
# macOS 15 shows 4 points more.
TITLE_BAR = 32


def _hfs_time(seconds: float) -> int:
    return int(seconds + HFS_EPOCH) & 0xFFFFFFFF


def _pascal(text: str, width: int) -> bytes:
    raw = text.encode('mac_roman', 'replace')[:width - 1]
    return bytes([len(raw)]) + raw.ljust(width - 1, b'\0')


def _utf16(text: str) -> bytes:
    return struct.pack('>H', len(text)) + text.encode('utf-16-be')


def alias(target: Path, volume: Path) -> bytes:
    """An alias record (version 2) for `target` on the volume mounted at `volume`."""
    parent = target.parent
    stat, parent_stat, volume_stat = target.stat(), parent.stat(), volume.stat()
    relative = target.relative_to(volume)
    fixed = struct.pack('>4sHHH', b'\0' * 4, 0, 2, 0)  # creator info, size (set below), version 2, a file
    fixed += _pascal(volume.name, 28)
    fixed += struct.pack('>I2sH', _hfs_time(volume_stat.st_birthtime), b'H+', 5)  # an ejectable disk
    fixed += struct.pack('>I', parent_stat.st_ino) + _pascal(target.name, 64)
    fixed += struct.pack('>II4s4shhIH', stat.st_ino, _hfs_time(stat.st_birthtime), b'\0' * 4, b'\0' * 4,
                         -1, -1, 0, 0)
    fixed += b'\0' * 10
    extras = [
        (0, parent.name.encode('mac_roman', 'replace')),
        (1, struct.pack('>I', parent_stat.st_ino)),
        (2, ':'.join([volume.name, *relative.parts]).encode('mac_roman', 'replace')),
        (14, _utf16(target.name)),
        (15, _utf16(volume.name)),
        (18, ('/' + relative.as_posix()).encode('utf-8')),
        (19, str(volume).encode('utf-8')),
    ]
    body = b''.join(struct.pack('>hH', tag, len(data)) + data + (b'\0' if len(data) % 2 else b'')
                    for tag, data in extras) + struct.pack('>hH', -1, 0)
    record = bytearray(fixed + body)
    struct.pack_into('>H', record, 4, len(record))
    return bytes(record)


def _record(name: str, code: bytes, kind: bytes, value: bytes) -> bytes:
    return struct.pack('>I', len(name)) + name.encode('utf-16-be') + code + kind + value


def _blob(data: bytes) -> bytes:
    return b'blob' + struct.pack('>I', len(data)) + data


def _store(records: list) -> bytes:
    """A buddy-allocated .DS_Store holding one leaf node: the header (block 0 at offset 0), DSDB (32),
    the allocator's own info (2048) and the node (4096), every other buddy on the free lists."""
    node = struct.pack('>II', 0, len(records)) + b''.join(records)
    if len(node) > PAGE:
        raise ValueError('the window layout outgrew one .DS_Store page')
    dsdb_offset, info_offset, node_offset = 32, 2048, 4096
    addresses = [info_offset | 11, dsdb_offset | 5, node_offset | 12]
    dsdb = struct.pack('>IIIII', 2, 0, len(records), 1, PAGE)
    free = {size: [] for size in range(32)}
    for size in range(6, 11):  # 64 … 1024 below the allocator info
        free[size].append(1 << size)
    for size in range(13, 31):  # everything from 8192 up
        free[size].append(1 << size)
    info = struct.pack('>II', len(addresses), 0)
    info += b''.join(struct.pack('>I', a) for a in addresses).ljust(256 * 4, b'\0')
    info += struct.pack('>I', 1) + bytes([4]) + b'DSDB' + struct.pack('>I', 1)
    info += b''.join(struct.pack('>I', len(offsets)) + b''.join(struct.pack('>I', o) for o in offsets)
                     for offsets in free.values())
    arena = bytearray(node_offset + PAGE)
    arena[0:32] = b'Bud1' + struct.pack('>III', info_offset, 2048, info_offset) + b'\0' * 16
    arena[dsdb_offset:dsdb_offset + len(dsdb)] = dsdb
    arena[info_offset:info_offset + len(info)] = info
    arena[node_offset:node_offset + len(node)] = node
    return struct.pack('>I', 1) + bytes(arena)


def layout(volume: Path, window: tuple, icons: dict, background: Path, surface: tuple):
    """`window` is the content's size in points on a Finder showing only its title bar; `surface` is the
    picture's last row as 8-bit RGB, which Finder paints wherever the picture is not."""
    width, height = window
    red, green, blue = (channel / 255 for channel in surface)
    browser = plistlib.dumps({
        'ContainerShowSidebar': False, 'ShowPathbar': False, 'ShowSidebar': False, 'ShowStatusBar': False,
        'ShowTabView': False, 'ShowToolbar': False, 'SidebarWidth': 0,
        'WindowBounds': f'{{{{200, 120}}, {{{width}, {height + TITLE_BAR}}}}}'}, fmt=plistlib.FMT_BINARY)
    view = plistlib.dumps({
        'arrangeBy': 'none', 'backgroundColorBlue': blue, 'backgroundColorGreen': green,
        'backgroundColorRed': red, 'backgroundImageAlias': alias(background, volume), 'backgroundType': 2,
        'gridOffsetX': 0.0, 'gridOffsetY': 0.0, 'gridSpacing': 100.0, 'iconSize': 112.0, 'labelOnBottom': True,
        'showIconPreview': True, 'showItemInfo': False, 'textSize': 13.0, 'viewOptionsVersion': 1},
        fmt=plistlib.FMT_BINARY)
    records = [(('.', b'bwsp'), _blob(browser)), (('.', b'icvp'), _blob(view)),
               (('.', b'vSrn'), b'long' + struct.pack('>I', 1))]
    records += [((name, b'Iloc'), _blob(struct.pack('>IIII', x, y, 0xFFFFFFFF, 0xFFFF0000)))
                for name, (x, y) in icons.items()]
    records.sort(key=lambda item: (item[0][0].lower(), item[0][1]))
    encoded = [_record(name, code, value[:4], value[4:]) for (name, code), value in records]
    (volume / '.DS_Store').write_bytes(_store(encoded))
    os.sync()
