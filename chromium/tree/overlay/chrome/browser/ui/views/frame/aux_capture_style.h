// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CAPTURE_STYLE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CAPTURE_STYLE_H_

#include <optional>
#include <string>
#include <string_view>

#include "base/types/expected.h"
#include "base/values.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/gfx/geometry/size.h"

class PrefRegistrySimple;
class PrefService;
class SkCanvas;
struct SkRect;

namespace aux::capture_style {

// Apply the same framing preferences when copying, saving or dragging a capture.
inline constexpr char kPref[] = "aux.capture.style";

// In points, as the page was on screen.
inline constexpr int kMostPadding = 160;
inline constexpr int kMostRadius = 64;

enum class Background {
  // The room round the picture is see-through (a PNG keeps it).
  kNone,
  // The Space's own theme: its shade, and its Aura light when it has one.
  kSpace,
  // One colour the person chose.
  kColor,
  // One of Aux's backdrops.
  kBackdrop,
};

// Aux's backdrops: calm, soft light, nothing loud.
enum class Backdrop { kMist, kDusk, kSea, kSand };
inline constexpr Backdrop kBackdrops[] = {Backdrop::kMist, Backdrop::kDusk,
                                          Backdrop::kSea, Backdrop::kSand};

struct Style {
  int padding = 0;
  int radius = 0;
  Background background = Background::kNone;
  SkColor color = SkColorSetRGB(0xF5, 0xF5, 0xF7);
  Backdrop backdrop = Backdrop::kMist;
  bool shadow = true;

  // No room and no corners: the picture exactly as it was taken.
  bool IsPlain() const { return padding == 0 && radius == 0; }
  // A framed picture with nothing see-through in it.
  bool IsOpaque() const {
    return IsPlain() || background != Background::kNone;
  }
  bool operator==(const Style&) const = default;
};

// The style a background chosen on the card gives: the defaults' own room,
// corners and shadow, with Aux's room and corners where the defaults have no
// room for a background other than theirs to show in. Only a backdrop
// background changes the backdrop, so the card's style for the defaults'
// own background is the defaults themselves.
Style WithBackground(const Style& defaults,
                     Background background,
                     Backdrop backdrop);

std::string_view BackgroundName(Background background);
std::string_view BackdropName(Backdrop backdrop);

// {padding, radius, background, color ("#RRGGBB"), backdrop, shadow}.
base::DictValue ToDict(const Style& style);
// A stored value: each field held to its range, and whatever is missing or
// not understood is the default's.
Style FromDict(const base::DictValue& dict);
// `change`, any of the fields, over `current`; or what is wrong with it.
base::expected<Style, std::string> Apply(const Style& current,
                                         const base::DictValue& change);

void RegisterLocalStatePrefs(PrefRegistrySimple* registry);
Style Read(const PrefService& local_state);
void Write(const Style& style, PrefService& local_state);

// What fills the room, ready to paint off the UI thread. For the Space's
// theme it is the window's shade, with its light over it when it has one
// (drawn from the window's theme, aux_capture_card.cc) scaled to cover the
// room, so the room is never left empty.
struct Fill {
  Fill();
  Fill(const Fill&);
  Fill& operator=(const Fill&);
  ~Fill();

  Background background = Background::kNone;
  SkColor color = SK_ColorTRANSPARENT;
  Backdrop backdrop = Backdrop::kMist;
  SkColor shade = SK_ColorTRANSPARENT;
  SkBitmap space;
};
// `shade` and `space` are the Space's, used only for its theme.
Fill FillOf(const Style& style, SkColor shade, SkBitmap space);

// Paints `fill` over `rect`; kNone paints nothing.
void PaintFill(SkCanvas& canvas, const SkRect& rect, const Fill& fill);

// The framed picture's size for a picture `pixels` big at `scale` pixels per
// point.
gfx::Size FramedSize(const gfx::Size& pixels, const Style& style, float scale);

// Off the UI thread: `picture` framed. Empty if the framed picture couldn't
// be made (too big for memory); a plain style gives `picture` back.
SkBitmap Frame(const SkBitmap& picture,
               const Style& style,
               const Fill& fill,
               float scale);

// The framed picture as Frame makes it, drawn `width` pixels across (never
// wider than it is) and cut to its top `height` pixels: the capture card's
// preview, quick enough to draw as a style is chosen. `top` is a copy of the
// picture's top rows at any size, across its whole width; the picture itself
// is `pixels` big. Rows `top` doesn't have are left as the room.
SkBitmap FramePreview(const SkBitmap& top,
                      const gfx::Size& pixels,
                      const Style& style,
                      const Fill& fill,
                      float scale,
                      int width,
                      int height);

}  // namespace aux::capture_style

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CAPTURE_STYLE_H_
