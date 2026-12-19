import type {Daemon} from './daemon.ts';
import {capture} from './launch.ts';
import {macUtilities, type MacUtilities} from './open-apps.ts';

// Use the same path-based icon lookup as Finder. Prefer the native macos-utilities
// in-memory PNG renderer; fall back to a supervised osascript batch outside packaged Aux
// so AppKit drawing stays off the daemon's event loop and never invokes Quick Look.
const draw = `ObjC.import("AppKit");

function run(args) {
  return JSON.stringify(JSON.parse(args[0]).map(path => {
    try {
      const icon = $.NSWorkspace.sharedWorkspace.iconForFile(path);
      const bitmap = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, 64, 64, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
      const context = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(bitmap);
      $.NSGraphicsContext.saveGraphicsState;
      try {
        $.NSGraphicsContext.setCurrentContext(context);
        context.imageInterpolation = $.NSImageInterpolationHigh;
        icon.drawInRect($.NSMakeRect(0, 0, 64, 64));
      } finally {
        $.NSGraphicsContext.restoreGraphicsState;
      }
      const png = bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
      return ObjC.unwrap(png.base64EncodedStringWithOptions(0));
    } catch (_) {
      return null;
    }
  }));
}
`;

const toDataUrls = (reply: unknown, expected: number): (string | null)[] =>
  Array.isArray(reply) && reply.length === expected
    ? reply.map(icon => typeof icon === 'string' && icon ? 'data:image/png;base64,' + icon : null)
    : [];

export async function drawLauncherIcons(
  daemon: Daemon,
  paths: string[],
  utilities: Pick<MacUtilities, 'fileIcons'> | undefined = macUtilities(),
): Promise<(string | null)[]> {
  if (!paths.length) return [];
  if (typeof utilities?.fileIcons === 'function') {
    try {
      const native = await utilities.fileIcons(paths, 64);
      if (Array.isArray(native) && native.length === paths.length) return toDataUrls(native, paths.length);
    } catch {
      // Fall through to supervised osascript when native fileIcons is unavailable or errors.
    }
  }
  const {exitCode, stdout} = await capture(daemon, '/usr/bin/osascript', ['-l', 'JavaScript', '-e', draw, JSON.stringify(paths)], {timeoutMs: 5000});
  if (exitCode !== 0) return [];
  return toDataUrls(JSON.parse(stdout), paths.length);
}
