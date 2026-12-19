// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_capture_style.h"

#include <algorithm>
#include <cmath>
#include <utility>

#include "base/strings/string_number_conversions.h"
#include "base/strings/stringprintf.h"
#include "components/prefs/pref_registry_simple.h"
#include "components/prefs/pref_service.h"
#include "third_party/skia/include/core/SkBlurTypes.h"
#include "third_party/skia/include/core/SkCanvas.h"
#include "third_party/skia/include/core/SkImage.h"
#include "third_party/skia/include/core/SkMaskFilter.h"
#include "third_party/skia/include/core/SkPaint.h"
#include "third_party/skia/include/core/SkPath.h"
#include "third_party/skia/include/core/SkRect.h"
#include "third_party/skia/include/core/SkSamplingOptions.h"
#include "third_party/skia/include/core/SkSpan.h"
#include "third_party/skia/include/effects/SkGradient.h"
#include "ui/gfx/aux_continuous_corners.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/skia_conversions.h"

namespace aux::capture_style {
namespace {

// The frame a background chosen on the card gets when the defaults have no
// room for it to show in.
constexpr int kFramedPadding = 48;
constexpr int kFramedRadius = 12;

constexpr char kPadding[] = "padding";
constexpr char kRadius[] = "radius";
constexpr char kBackground[] = "background";
constexpr char kColor[] = "color";
constexpr char kBackdrop[] = "backdrop";
constexpr char kShadow[] = "shadow";

constexpr Background kBackgroundsInOrder[] = {
    Background::kNone, Background::kSpace, Background::kColor,
    Background::kBackdrop};

// Each backdrop: a soft diagonal of three colours, and a pool of light from
// its upper leading corner.
struct Look {
  SkColor from;
  SkColor middle;
  SkColor to;
  SkAlpha light;
};
Look LookOf(Backdrop backdrop) {
  switch (backdrop) {
    case Backdrop::kMist:
      return {SkColorSetRGB(0xEE, 0xF2, 0xF7), SkColorSetRGB(0xD7, 0xDF, 0xEA),
              SkColorSetRGB(0xC2, 0xCC, 0xDB), 0x66};
    case Backdrop::kDusk:
      return {SkColorSetRGB(0x2B, 0x2F, 0x4D), SkColorSetRGB(0x55, 0x49, 0x77),
              SkColorSetRGB(0x9A, 0x6A, 0x8C), 0x1F};
    case Backdrop::kSea:
      return {SkColorSetRGB(0x0E, 0x38, 0x48), SkColorSetRGB(0x1C, 0x66, 0x74),
              SkColorSetRGB(0x6C, 0xAD, 0xA7), 0x24};
    case Backdrop::kSand:
      return {SkColorSetRGB(0xF6, 0xEC, 0xDF), SkColorSetRGB(0xEC, 0xD5, 0xBB),
              SkColorSetRGB(0xD9, 0xB5, 0x92), 0x59};
  }
}

std::optional<Background> ParseBackground(std::string_view name) {
  for (Background background : kBackgroundsInOrder) {
    if (BackgroundName(background) == name) return background;
  }
  return std::nullopt;
}

std::optional<Backdrop> ParseBackdrop(std::string_view name) {
  for (Backdrop backdrop : kBackdrops) {
    if (BackdropName(backdrop) == name) return backdrop;
  }
  return std::nullopt;
}

// "#RRGGBB".
std::optional<SkColor> ParseColor(std::string_view text) {
  uint32_t rgb = 0;
  if (text.size() != 7 || text[0] != '#' ||
      !base::HexStringToUInt(text.substr(1), &rgb)) {
    return std::nullopt;
  }
  return SkColorSetA(rgb, SK_AlphaOPAQUE);
}

std::string ColorText(SkColor color) {
  return base::StringPrintf("#%02X%02X%02X", SkColorGetR(color),
                            SkColorGetG(color), SkColorGetB(color));
}

// A stored number of points held to 0 to `most`; `otherwise` for none.
int Held(const base::Value* value, int most, int otherwise) {
  const std::optional<double> number = value ? value->GetIfDouble() : std::nullopt;
  if (!number || std::isnan(*number)) return otherwise;
  return static_cast<int>(std::clamp(std::round(*number), 0.0, double(most)));
}

// A whole number of points from 0 to `most`.
std::optional<int> Points(const base::Value& value, int most) {
  std::optional<double> number = value.GetIfDouble();
  if (!number) return std::nullopt;
  if (*number != std::floor(*number) || *number < 0 || *number > most)
    return std::nullopt;
  return static_cast<int>(*number);
}

int PaddingPixels(const Style& style, float scale) {
  return static_cast<int>(std::lround(style.padding * scale));
}

// The light behind a whole room is a few hundred points across: a tile that
// size scaled to cover the room keeps its soft shapes.
void PaintCovering(SkCanvas& canvas, const SkRect& rect, const SkBitmap& tile) {
  if (tile.drawsNothing() || rect.isEmpty()) return;
  const float aspect = rect.width() / rect.height();
  SkRect source = SkRect::MakeIWH(tile.width(), tile.height());
  if (source.width() / source.height() > aspect) {
    const float width = source.height() * aspect;
    source.inset((source.width() - width) / 2, 0);
  } else {
    const float height = source.width() / aspect;
    source.inset(0, (source.height() - height) / 2);
  }
  canvas.drawImageRect(tile.asImage(), source, rect,
                       SkSamplingOptions(SkFilterMode::kLinear), nullptr,
                       SkCanvas::kFast_SrcRectConstraint);
}

void PaintBackdrop(SkCanvas& canvas, const SkRect& rect, Backdrop backdrop) {
  const Look look = LookOf(backdrop);
  SkPaint paint;
  paint.setAntiAlias(true);
  const SkColor4f colors[] = {SkColor4f::FromColor(look.from),
                              SkColor4f::FromColor(look.middle),
                              SkColor4f::FromColor(look.to)};
  const float positions[] = {0.f, 0.55f, 1.f};
  const SkPoint ends[] = {{rect.left(), rect.top()},
                          {rect.right(), rect.bottom()}};
  paint.setShader(SkShaders::LinearGradient(
      ends, SkGradient(SkGradient::Colors(SkSpan<const SkColor4f>(colors, 3),
                                          SkSpan<const float>(positions, 3),
                                          SkTileMode::kClamp),
                       SkGradient::Interpolation())));
  canvas.drawRect(rect, paint);

  const SkColor4f light[] = {
      SkColor4f::FromColor(SkColorSetA(SK_ColorWHITE, look.light)),
      SkColor4f::FromColor(SkColorSetA(SK_ColorWHITE, 0))};
  paint.setShader(SkShaders::RadialGradient(
      {rect.left() + rect.width() * 0.2f, rect.top() + rect.height() * 0.1f},
      std::max(rect.width(), rect.height()) * 0.8f,
      SkGradient(SkGradient::Colors(SkSpan<const SkColor4f>(light, 2),
                                    SkTileMode::kClamp),
                 SkGradient::Interpolation())));
  canvas.drawRect(rect, paint);
}

// Paints a picture `pixels` big framed onto `canvas`, in the framed
// picture's pixels: the room across `framed`, the shadow, then `picture`, a
// copy of the picture or of its top rows at any size, cut to the corners.
void PaintFramed(SkCanvas& canvas,
                 const gfx::Size& framed,
                 const SkBitmap& picture,
                 const gfx::Size& pixels,
                 const Style& style,
                 const Fill& fill,
                 float scale) {
  PaintFill(canvas, SkRect::MakeIWH(framed.width(), framed.height()), fill);

  const float padding = style.IsPlain() ? 0 : PaddingPixels(style, scale);
  const gfx::RectF place(padding, padding, pixels.width(), pixels.height());
  const float radius = std::min(style.radius * scale,
                                std::min(place.width(), place.height()) / 2);
  const SkPath shape = radius > 0
                           ? gfx::ContinuousRoundRectPath(place, radius)
                           : SkPath::Rect(gfx::RectFToSkRect(place));

  // Lifted off the room: a soft shadow below, as wide as the room allows,
  // and a fine one where the picture meets it.
  if (style.shadow && padding > 0) {
    struct Layer {
      float sigma;
      float drop;
      SkAlpha alpha;
    };
    const float soft = std::min(14.f * scale, padding / 2.5f);
    const Layer layers[] = {{soft, soft / 2, 0x40},
                            {1.f * scale, 0.5f * scale, 0x26}};
    for (const Layer& layer : layers) {
      if (layer.sigma <= 0) continue;
      SkPaint shadow;
      shadow.setAntiAlias(true);
      shadow.setColor(SkColorSetA(SK_ColorBLACK, layer.alpha));
      shadow.setMaskFilter(
          SkMaskFilter::MakeBlur(kNormal_SkBlurStyle, layer.sigma));
      canvas.save();
      canvas.translate(0, layer.drop);
      canvas.drawPath(shape, shadow);
      canvas.restore();
    }
  }

  canvas.save();
  canvas.clipPath(shape, /*doAntiAlias=*/true);
  if (picture.width() == pixels.width() &&
      picture.height() == pixels.height()) {
    canvas.drawImage(picture.asImage(), padding, padding);
  } else {
    const float rows = float(picture.height()) * pixels.width() /
                       std::max(1, picture.width());
    canvas.drawImageRect(picture.asImage(),
                         SkRect::MakeXYWH(padding, padding, pixels.width(),
                                          rows),
                         SkSamplingOptions(SkFilterMode::kLinear), nullptr);
  }
  canvas.restore();
}

}  // namespace

Fill::Fill() = default;
Fill::Fill(const Fill&) = default;
Fill& Fill::operator=(const Fill&) = default;
Fill::~Fill() = default;

Style WithBackground(const Style& defaults,
                     Background background,
                     Backdrop backdrop) {
  Style style = defaults;
  style.background = background;
  if (background == Background::kBackdrop) style.backdrop = backdrop;
  if (style.padding == 0 &&
      (style.IsPlain() || background != defaults.background)) {
    style.padding = kFramedPadding;
    style.radius = style.radius ? style.radius : kFramedRadius;
  }
  return style;
}

std::string_view BackgroundName(Background background) {
  switch (background) {
    case Background::kNone:
      return "none";
    case Background::kSpace:
      return "space";
    case Background::kColor:
      return "color";
    case Background::kBackdrop:
      return "backdrop";
  }
}

std::string_view BackdropName(Backdrop backdrop) {
  switch (backdrop) {
    case Backdrop::kMist:
      return "mist";
    case Backdrop::kDusk:
      return "dusk";
    case Backdrop::kSea:
      return "sea";
    case Backdrop::kSand:
      return "sand";
  }
}

base::DictValue ToDict(const Style& style) {
  return base::DictValue()
      .Set(kPadding, style.padding)
      .Set(kRadius, style.radius)
      .Set(kBackground, BackgroundName(style.background))
      .Set(kColor, ColorText(style.color))
      .Set(kBackdrop, BackdropName(style.backdrop))
      .Set(kShadow, style.shadow);
}

Style FromDict(const base::DictValue& dict) {
  Style style;
  style.padding = Held(dict.Find(kPadding), kMostPadding, style.padding);
  style.radius = Held(dict.Find(kRadius), kMostRadius, style.radius);
  if (const std::string* name = dict.FindString(kBackground)) {
    style.background = ParseBackground(*name).value_or(style.background);
  }
  if (const std::string* text = dict.FindString(kColor)) {
    style.color = ParseColor(*text).value_or(style.color);
  }
  if (const std::string* name = dict.FindString(kBackdrop)) {
    style.backdrop = ParseBackdrop(*name).value_or(style.backdrop);
  }
  style.shadow = dict.FindBool(kShadow).value_or(style.shadow);
  return style;
}

base::expected<Style, std::string> Apply(const Style& current,
                                         const base::DictValue& change) {
  Style style = current;
  for (const auto [key, value] : change) {
    if (key == kPadding || key == kRadius) {
      const bool padding = key == kPadding;
      const int most = padding ? kMostPadding : kMostRadius;
      const std::optional<int> points = Points(value, most);
      if (!points) {
        return base::unexpected(base::StringPrintf(
            "%s must be a whole number of points from 0 to %d", key.c_str(),
            most));
      }
      (padding ? style.padding : style.radius) = *points;
    } else if (key == kBackground) {
      const std::optional<Background> background =
          value.is_string() ? ParseBackground(value.GetString()) : std::nullopt;
      if (!background) {
        return base::unexpected(
            std::string("background must be none, space, color or backdrop"));
      }
      style.background = *background;
    } else if (key == kColor) {
      const std::optional<SkColor> color =
          value.is_string() ? ParseColor(value.GetString()) : std::nullopt;
      if (!color) return base::unexpected(std::string("color must be #RRGGBB"));
      style.color = *color;
    } else if (key == kBackdrop) {
      const std::optional<Backdrop> backdrop =
          value.is_string() ? ParseBackdrop(value.GetString()) : std::nullopt;
      if (!backdrop) {
        return base::unexpected(
            std::string("backdrop must be mist, dusk, sea or sand"));
      }
      style.backdrop = *backdrop;
    } else if (key == kShadow) {
      if (!value.is_bool())
        return base::unexpected(std::string("shadow must be true or false"));
      style.shadow = value.GetBool();
    } else {
      return base::unexpected("Unknown screenshot style field: " + key);
    }
  }
  return style;
}

void RegisterLocalStatePrefs(PrefRegistrySimple* registry) {
  registry->RegisterDictionaryPref(kPref);
}

Style Read(const PrefService& local_state) {
  return FromDict(local_state.GetDict(kPref));
}

void Write(const Style& style, PrefService& local_state) {
  local_state.SetDict(kPref, ToDict(style));
}

Fill FillOf(const Style& style, SkColor shade, SkBitmap space) {
  Fill fill;
  fill.background = style.background;
  fill.color = style.color;
  fill.backdrop = style.backdrop;
  if (style.background == Background::kSpace) {
    fill.shade = shade;
    fill.space = std::move(space);
  }
  return fill;
}

void PaintFill(SkCanvas& canvas, const SkRect& rect, const Fill& fill) {
  switch (fill.background) {
    case Background::kNone:
      return;
    case Background::kColor: {
      SkPaint paint;
      paint.setColor(fill.color);
      canvas.drawRect(rect, paint);
      return;
    }
    case Background::kSpace: {
      SkPaint paint;
      paint.setColor(SkColorSetA(fill.shade, SK_AlphaOPAQUE));
      canvas.drawRect(rect, paint);
      PaintCovering(canvas, rect, fill.space);
      return;
    }
    case Background::kBackdrop:
      PaintBackdrop(canvas, rect, fill.backdrop);
      return;
  }
}

gfx::Size FramedSize(const gfx::Size& pixels, const Style& style, float scale) {
  if (style.IsPlain()) return pixels;
  const int padding = PaddingPixels(style, scale);
  return gfx::Size(pixels.width() + 2 * padding,
                   pixels.height() + 2 * padding);
}

SkBitmap Frame(const SkBitmap& picture,
               const Style& style,
               const Fill& fill,
               float scale) {
  if (style.IsPlain() || picture.drawsNothing()) return picture;
  const gfx::Size pixels(picture.width(), picture.height());
  const gfx::Size size = FramedSize(pixels, style, scale);
  SkBitmap framed;
  if (!framed.tryAllocPixels(
          SkImageInfo::MakeN32Premul(size.width(), size.height()))) {
    return SkBitmap();
  }
  framed.eraseColor(SK_ColorTRANSPARENT);
  SkCanvas canvas(framed);
  PaintFramed(canvas, size, picture, pixels, style, fill, scale);
  return framed;
}

SkBitmap FramePreview(const SkBitmap& top,
                      const gfx::Size& pixels,
                      const Style& style,
                      const Fill& fill,
                      float scale,
                      int width,
                      int height) {
  if (top.drawsNothing() || pixels.IsEmpty() || width <= 0 || height <= 0)
    return SkBitmap();
  const gfx::Size framed = FramedSize(pixels, style, scale);
  const float shrink = std::min(1.f, float(width) / framed.width());
  const int across = std::max(1, int(std::lround(framed.width() * shrink)));
  const int down = std::clamp(int(std::lround(framed.height() * shrink)), 1,
                              height);
  SkBitmap preview;
  if (!preview.tryAllocPixels(SkImageInfo::MakeN32Premul(across, down)))
    return SkBitmap();
  preview.eraseColor(SK_ColorTRANSPARENT);
  SkCanvas canvas(preview);
  canvas.scale(shrink, shrink);
  PaintFramed(canvas, framed, top, pixels, style, fill, scale);
  return preview;
}

}  // namespace aux::capture_style
