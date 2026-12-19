// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPACE_GLYPH_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPACE_GLYPH_H_

#include <optional>
#include <string>
#include <string_view>

#include "base/containers/span.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/gfx/image/image_skia.h"

namespace aux {
// A Space's icon is an emoji or one of these monochrome glyphs, all in one
// style, drawn in the theme's text color. A glyph icon is stored as
// "glyph:<key>" in the Space's icon.
struct SpaceGlyph {
  const char* key;
  // The macOS symbol that draws it.
  const char* symbol;
  // What a search for it matches.
  const char* words;
};
base::span<const SpaceGlyph> SpaceGlyphs();

// The glyph `icon` names, if it names one.
const SpaceGlyph* SpaceGlyphOf(std::string_view icon);
std::string SpaceGlyphIcon(const SpaceGlyph& glyph);

// The glyph in `color`, `size` DIPs square, at the optical size of an emoji
// drawn in the same box.
gfx::ImageSkia SpaceGlyphImage(const SpaceGlyph& glyph, int size, SkColor color);

// `emoji` drawn `size` DIPs square, centered on its drawn shape rather than on
// the font's line box, so it sits in the middle of its cell and never clips.
gfx::ImageSkia SpaceEmojiImage(std::string_view emoji, int size);

// A PNG data URL of the glyph in black on transparent, for a page to use as a
// CSS mask in its own text color.
std::string SpaceGlyphDataUrl(const SpaceGlyph& glyph);
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPACE_GLYPH_H_
