// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_space_glyph.h"

#import <AppKit/AppKit.h>

#include <algorithm>
#include <iterator>

#include "base/base64.h"
#include "base/compiler_specific.h"
#include "base/containers/span.h"
#include "base/strings/sys_string_conversions.h"
#include "skia/ext/skia_utils_mac.h"
#include "ui/gfx/codec/png_codec.h"
#include "ui/gfx/image/image_skia_rep.h"
#include "ui/gfx/image/image_skia_util_mac.h"

namespace aux {
namespace {
constexpr char kPrefix[] = "glyph:";
// The first rows follow the footer icon menu. Saved icons retain their stable keys.
constexpr SpaceGlyph kGlyphs[] = {
    {"sun", "sun.max", "sun day weather"},
    {"moon", "moon", "moon night"},
    {"cloud", "cloud.fill", "cloud weather"},
    {"bolt", "bolt", "bolt energy fast"},
    {"heart", "heart", "heart love personal"},
    {"flame", "flame", "flame fire hot trending"},
    {"star", "star", "star favorite"},
    {"magic", "wand.and.stars", "magic wand stars"},
    {"like", "hand.thumbsup.fill", "like thumbs up"},
    {"diamond", "diamond.fill", "diamond jewel shape"},
    {"book", "book", "book reading library"},
    {"journal", "book.closed.fill", "journal book diary"},
    {"hourglass", "hourglass", "hourglass timer"},
    {"clock", "clock.fill", "clock time"},
    {"smile", "face.smiling.inverse", "smile happy face"},
    {"gamepad", "gamecontroller.fill", "gamepad controller play"},
    {"lock", "lock.fill", "lock security private"},
    {"location", "mappin.circle.fill", "location place pin"},
    {"pin", "pin.fill", "pin marker"},
    {"tag", "tag.fill", "tag label"},
    {"flag", "flag.fill", "flag mark"},
    {"work", "briefcase", "work briefcase job office"},
    {"suitcase", "suitcase.fill", "suitcase luggage"},
    {"banknote", "banknote.fill", "banknote cash bill"},
    {"telescope", "scope", "telescope scope explore"},
    {"trophy", "trophy.fill", "trophy prize award"},
    {"launch", "paperplane.fill", "launch rocket send"},
    {"ticket", "ticket.fill", "ticket event"},
    {"camera", "camera", "photos camera"},
    {"folder", "folder", "folder files"},
    {"bookmark", "bookmark.fill", "bookmark saved"},
    {"pencil", "pencil", "pencil edit write"},
    {"pen", "pencil.tip", "pen nib draw"},
    {"art", "paintbrush", "art design paint"},
    {"palette", "paintpalette.fill", "palette design color"},
    {"contrast", "circle.lefthalf.filled", "contrast light dark"},
    {"atom", "atom", "atom physics science"},
    {"audio", "headphones", "audio podcast headphones"},
    {"bell", "bell.fill", "bell alert"},
    {"mail", "envelope", "mail email letter"},
    {"chart", "chart.bar.fill", "chart graph"},
    {"circle", "circle.fill", "circle shape"},
    {"square", "square.fill", "square shape"},
    {"gear", "gearshape.fill", "gear settings"},
    {"pointer", "cursorarrow", "mouse pointer cursor"},
    {"terminal", "terminal", "terminal shell dev"},
    {"chat", "bubble.left", "chat messages talk"},
    {"home", "house", "home house"},
    {"company", "building.2", "company office building"},
    {"person", "person", "personal me person"},
    {"people", "person.2", "people team family friends"},
    {"globe", "globe", "world globe web news"},
    {"school", "graduationcap", "school education learn study"},
    {"code", "chevron.left.forwardslash.chevron.right", "code dev programming"},
    {"science", "flask", "science lab experiment"},
    {"idea", "lightbulb", "idea light bulb"},
    {"notes", "doc.text", "notes writing document"},
    {"calendar", "calendar", "calendar schedule date"},
    {"finance", "chart.line.uptrend.xyaxis", "finance chart growth stocks"},
    {"money", "dollarsign.circle", "money budget finance"},
    {"cart", "cart", "shopping cart store"},
    {"gift", "gift", "gift present"},
    {"music", "music.note", "music song"},
    {"movies", "film", "movies film video"},
    {"games", "gamecontroller", "games gaming play"},
    {"travel", "airplane", "travel plane flight trip"},
    {"car", "car", "car drive"},
    {"outdoors", "mountain.2", "outdoors mountain hiking"},
    {"leaf", "leaf", "leaf plant nature garden"},
    {"sparkles", "sparkles", "sparkles magic new"},
    {"coffee", "cup.and.saucer", "coffee cafe break"},
    {"food", "fork.knife", "food cooking recipes"},
    {"fitness", "dumbbell", "fitness gym health"},
    {"pets", "pawprint", "pets dog cat"},
    {"tools", "hammer", "tools fix build"},
};

NSImage* Symbol(const SpaceGlyph& glyph, int size) {
  NSImage* symbol = [NSImage imageWithSystemSymbolName:base::SysUTF8ToNSString(glyph.symbol)
                                accessibilityDescription:nil];
  // An emoji's drawn shape fills about four fifths of its box; the glyph's
  // weight matches body text so it sits beside labels as one family.
  NSImageSymbolConfiguration* config =
      [NSImageSymbolConfiguration configurationWithPointSize:size * 0.72
                                                      weight:NSFontWeightMedium
                                                       scale:NSImageSymbolScaleMedium];
  return [symbol imageWithSymbolConfiguration:config];
}
}  // namespace

base::span<const SpaceGlyph> SpaceGlyphs() {
  return kGlyphs;
}

const SpaceGlyph* SpaceGlyphOf(std::string_view icon) {
  if (!icon.starts_with(kPrefix)) return nullptr;
  icon.remove_prefix(std::size(kPrefix) - 1);
  const auto found = std::ranges::find(kGlyphs, icon, &SpaceGlyph::key);
  return found == std::end(kGlyphs) ? nullptr : &*found;
}

std::string SpaceGlyphIcon(const SpaceGlyph& glyph) {
  return std::string(kPrefix) + glyph.key;
}

gfx::ImageSkia SpaceGlyphImage(const SpaceGlyph& glyph, int size, SkColor color) {
  NSImage* symbol = Symbol(glyph, size);
  if (!symbol) return gfx::ImageSkia();
  NSColor* ink = skia::SkColorToSRGBNSColor(color);
  NSImage* tinted = [NSImage imageWithSize:NSMakeSize(size, size)
                                   flipped:NO
                            drawingHandler:^BOOL(NSRect box) {
                              // Centered and never stretched past its box.
                              NSSize natural = symbol.size;
                              const CGFloat fit = std::min<CGFloat>(
                                  1, std::min(box.size.width / natural.width, box.size.height / natural.height));
                              natural.width *= fit;
                              natural.height *= fit;
                              const NSRect at = NSMakeRect(NSMidX(box) - natural.width / 2,
                                                           NSMidY(box) - natural.height / 2,
                                                           natural.width, natural.height);
                              [symbol drawInRect:at
                                        fromRect:NSZeroRect
                                       operation:NSCompositingOperationSourceOver
                                        fraction:1];
                              [ink set];
                              NSRectFillUsingOperation(box, NSCompositingOperationSourceAtop);
                              return YES;
                            }];
  return gfx::ImageSkiaFromNSImage(tinted);
}

// The emoji's drawn pixels, found by rendering it large and reading its alpha:
// color emoji report line metrics, not the bounds of what they draw, so
// anything sized from those clips or sits off-center.
NSImage* TrimmedEmoji(NSString* text) {
  static NSCache<NSString*, NSImage*>* cache = [[NSCache alloc] init];
  if (NSImage* hit = [cache objectForKey:text]) return hit;
  constexpr int kCanvas = 160;
  NSBitmapImageRep* rep = [[NSBitmapImageRep alloc]
      initWithBitmapDataPlanes:nullptr pixelsWide:kCanvas pixelsHigh:kCanvas bitsPerSample:8
               samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace
                   bytesPerRow:0 bitsPerPixel:0];
  [NSGraphicsContext saveGraphicsState];
  NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithBitmapImageRep:rep];
  NSAttributedString* string = [[NSAttributedString alloc]
      initWithString:text attributes:@{NSFontAttributeName : [NSFont systemFontOfSize:kCanvas * 0.5]}];
  const NSSize natural = string.size;
  [string drawAtPoint:NSMakePoint((kCanvas - natural.width) / 2, (kCanvas - natural.height) / 2)];
  [NSGraphicsContext restoreGraphicsState];
  int left = kCanvas, right = -1, top = kCanvas, bottom = -1;
  // SAFETY: the bitmap is kCanvas rows of bytesPerRow bytes, as allocated above.
  const auto pixels = UNSAFE_BUFFERS(base::span<const uint8_t>(
      rep.bitmapData, static_cast<size_t>(rep.bytesPerRow) * kCanvas));
  for (int y = 0; y < kCanvas; ++y) {
    for (int x = 0; x < kCanvas; ++x) {
      if (pixels[static_cast<size_t>(y * rep.bytesPerRow + x * 4 + 3)] < 8) continue;
      left = std::min(left, x); right = std::max(right, x);
      top = std::min(top, y); bottom = std::max(bottom, y);
    }
  }
  NSImage* trimmed = nil;
  if (right >= left && bottom >= top) {
    const NSRect crop = NSMakeRect(left, kCanvas - 1 - bottom, right - left + 1, bottom - top + 1);
    trimmed = [[NSImage alloc] initWithSize:crop.size];
    [trimmed lockFocus];
    [rep drawInRect:NSMakeRect(0, 0, crop.size.width, crop.size.height) fromRect:crop
          operation:NSCompositingOperationSourceOver fraction:1 respectFlipped:NO hints:nil];
    [trimmed unlockFocus];
    [cache setObject:trimmed forKey:text];
  }
  return trimmed;
}

gfx::ImageSkia SpaceEmojiImage(std::string_view emoji, int size) {
  NSString* text = base::SysUTF8ToNSString(std::string(emoji));
  NSImage* trimmed = text.length ? TrimmedEmoji(text) : nil;
  if (!trimmed) return gfx::ImageSkia();
  NSImage* image = [NSImage imageWithSize:NSMakeSize(size, size)
                                  flipped:NO
                           drawingHandler:^BOOL(NSRect box) {
                             // The whole shape, centered, at the optical size of a glyph in this box.
                             const NSSize shape = trimmed.size;
                             const CGFloat fit = std::min(box.size.width * 0.9 / shape.width,
                                                          box.size.height * 0.9 / shape.height);
                             const NSSize drawn = NSMakeSize(shape.width * fit, shape.height * fit);
                             [trimmed drawInRect:NSMakeRect(NSMidX(box) - drawn.width / 2,
                                                            NSMidY(box) - drawn.height / 2,
                                                            drawn.width, drawn.height)
                                        fromRect:NSZeroRect
                                       operation:NSCompositingOperationSourceOver
                                        fraction:1];
                             return YES;
                           }];
  return gfx::ImageSkiaFromNSImage(image);
}

std::string SpaceGlyphDataUrl(const SpaceGlyph& glyph) {
  const gfx::ImageSkia image = SpaceGlyphImage(glyph, 32, SK_ColorBLACK);
  const gfx::ImageSkiaRep& rep = image.GetRepresentation(2.f);
  if (rep.is_null()) return std::string();
  const auto png = gfx::PNGCodec::EncodeBGRASkBitmap(rep.GetBitmap(), /*discard_transparency=*/false);
  return png ? "data:image/png;base64," + base::Base64Encode(*png) : std::string();
}
}  // namespace aux
