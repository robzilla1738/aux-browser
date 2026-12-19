// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_favicon_contrast.h"
#include <algorithm>
#include <cmath>
#include <utility>
#include <vector>
#include "base/containers/lru_cache.h"
#include "base/no_destructor.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "ui/gfx/image/image.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/gfx/image/image_skia_operations.h"
namespace aux {
namespace {
// Keyed by the image's backing store; each entry holds that image, so the
// store cannot be freed and its address reused while the entry lives.
struct Readable {
  gfx::ImageSkia source;
  bool glyph = false;
  // Masked copies by ink: a theme has few inks.
  std::vector<std::pair<SkColor, ui::ImageModel>> masked;
};
base::LRUCache<const void*, Readable>& Cache() {
  static base::NoDestructor<base::LRUCache<const void*, Readable>> cache(256);
  return *cache;
}
bool IsOneToneGlyph(const SkBitmap& bitmap) {
  int opaque = 0, gray = 0;
  double sum = 0, squares = 0;
  for (int y = 0; y < bitmap.height(); ++y) {
    for (int x = 0; x < bitmap.width(); ++x) {
      const SkColor color = bitmap.getColor(x, y);
      if (SkColorGetA(color) < 96) continue;
      const int r = SkColorGetR(color), g = SkColorGetG(color), b = SkColorGetB(color);
      ++opaque;
      if (std::max({r, g, b}) - std::min({r, g, b}) <= 40) ++gray;
      const double luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sum += luminance; squares += luminance * luminance;
    }
  }
  if (opaque < 8 || gray * 100 < opaque * 95) return false;
  const double mean = sum / opaque;
  return std::sqrt(std::max(0.0, squares / opaque - mean * mean)) < 40;
}
}  // namespace
ui::ImageModel ReadableFavicon(const ui::ImageModel& favicon, SkColor ink) {
  if (!favicon.IsImage()) return favicon;
  const gfx::ImageSkia skia = favicon.GetImage().AsImageSkia();
  const void* key = skia.GetBackingObject();
  if (!key) return favicon;
  auto& cache = Cache();
  auto found = cache.Get(key);
  if (found == cache.end()) {
    const SkBitmap* bitmap = skia.bitmap();
    const bool glyph = bitmap && !bitmap->drawsNothing() && IsOneToneGlyph(*bitmap);
    found = cache.Put(key, Readable{skia, glyph, {}});
  }
  auto& entry = found->second;
  if (!entry.glyph) return favicon;
  for (const auto& [color, image] : entry.masked)
    if (color == ink) return image;
  if (entry.masked.size() >= 4) entry.masked.erase(entry.masked.begin());
  entry.masked.emplace_back(ink, ui::ImageModel::FromImageSkia(
      gfx::ImageSkiaOperations::CreateColorMask(skia, ink)));
  return entry.masked.back().second;
}
}  // namespace aux
