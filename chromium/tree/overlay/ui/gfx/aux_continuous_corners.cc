// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "ui/gfx/aux_continuous_corners.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <numbers>

#include "third_party/skia/include/core/SkPathBuilder.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/rounded_corners_f.h"
#include "ui/gfx/geometry/rrect_f.h"

namespace gfx {
namespace {

// The circle's middle point, as a share of its radius, in from each edge.
constexpr float kApexInset = 1 - std::numbers::sqrt2_v<float> / 2;

// The first half of one corner, in the corner's own frame: the corner at the
// origin, the incoming edge along -x (y = 0), the corner's inside toward +y.
// The second half is its mirror across the diagonal.
using Half = std::array<SkPoint, 4>;

Half MeasureHalf(float radius, float budget) {
  const float r = std::clamp(radius, 0.f, std::max(budget, 0.f));
  const float extent = std::min(kAuxCornerExtent * r, budget);
  // How continuous the corner can be: all of it with room for its extent,
  // none of it (a circle) when it is as large as the side allows.
  const float t =
      std::clamp((extent / r - 1) / (kAuxCornerExtent - 1), 0.f, 1.f);
  const float a0 = kApexInset * r;
  const SkPoint apex{-a0, a0};
  // Continuous: the first three points on the edge, so the bend starts from
  // nothing; the third where the apex tangent meets the edge; the second where
  // the apex's curvature is kAuxCornerApexCurvature / r.
  const float lead = 3 * std::numbers::sqrt2_v<float> * a0 * a0 *
                     kAuxCornerApexCurvature / r;
  const Half continuous{SkPoint{-extent, 0}, SkPoint{-2 * a0 - lead, 0},
                        SkPoint{-2 * a0, 0}, apex};
  // Circular: the 45-degree arc from the edge to the same apex.
  const float handle = 4.f / 3 * std::tan(std::numbers::pi_v<float> / 16) * r;
  const float diagonal = handle / std::numbers::sqrt2_v<float>;
  const Half circular{SkPoint{-r, 0}, SkPoint{-r + handle, 0},
                      SkPoint{apex.fX - diagonal, apex.fY - diagonal}, apex};
  Half half;
  for (size_t i = 0; i < half.size(); ++i) {
    half[i] = circular[i] + (continuous[i] - circular[i]) * t;
  }
  return half;
}

// Draws one corner: `at` is the corner, `u` runs along the incoming edge
// toward it and `v` along the outgoing edge away from it.
void AddCorner(SkPathBuilder& path, SkPoint at, SkVector u, SkVector v,
               float radius, float budget) {
  if (radius <= 0 || budget <= 0) {
    path.lineTo(at);
    return;
  }
  const Half half = MeasureHalf(radius, budget);
  // Corner frame (x along the incoming edge, y inward) to the rect's.
  const auto place = [&](SkPoint p) { return at + u * p.fX + v * p.fY; };
  // The mirror across the diagonal: (x, y) to (-y, -x).
  const auto mirror = [&](SkPoint p) { return place({-p.fY, -p.fX}); };
  path.lineTo(place(half[0]));
  path.cubicTo(place(half[1]), place(half[2]), place(half[3]));
  path.cubicTo(mirror(half[2]), mirror(half[1]), mirror(half[0]));
}

}  // namespace

SkPath ContinuousRoundRectPath(const RectF& rect, float radius) {
  return ContinuousRoundRectPath(rect, RoundedCornersF(radius));
}

SkPath ContinuousRoundRectPath(const RectF& rect, const RoundedCornersF& radii) {
  if (rect.IsEmpty())
    return SkPath();
  const float budget = std::min(rect.width(), rect.height()) / 2;
  const float l = rect.x(), t = rect.y(), r = rect.right(), b = rect.bottom();
  const float upper_left = std::clamp(radii.upper_left(), 0.f, budget);
  const float start =
      upper_left > 0 ? MeasureHalf(upper_left, budget)[0].fX : 0;
  SkPathBuilder path;
  path.moveTo({l - start, t});
  AddCorner(path, {r, t}, {1, 0}, {0, 1}, radii.upper_right(), budget);
  AddCorner(path, {r, b}, {0, 1}, {-1, 0}, radii.lower_right(), budget);
  AddCorner(path, {l, b}, {-1, 0}, {0, -1}, radii.lower_left(), budget);
  AddCorner(path, {l, t}, {0, -1}, {1, 0}, radii.upper_left(), budget);
  path.close();
  return path.detach();
}

SkPath ContinuousRoundRectPath(const RRectF& rrect) {
  const auto radius = [&](RRectF::Corner corner) {
    const Vector2dF radii = rrect.GetCornerRadii(corner);
    return std::min(radii.x(), radii.y());
  };
  return ContinuousRoundRectPath(
      rrect.rect(),
      RoundedCornersF(radius(RRectF::Corner::kUpperLeft),
                      radius(RRectF::Corner::kUpperRight),
                      radius(RRectF::Corner::kLowerRight),
                      radius(RRectF::Corner::kLowerLeft)));
}

}  // namespace gfx
