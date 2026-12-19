// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef UI_GFX_AUX_CONTINUOUS_CORNERS_H_
#define UI_GFX_AUX_CONTINUOUS_CORNERS_H_

#include "base/component_export.h"
#include "third_party/skia/include/core/SkPath.h"

namespace gfx {

class RectF;
class RoundedCornersF;
class RRectF;

// Aux draws every rounded corner as a continuous corner. Its curvature
// rises from zero
// where it leaves the straight edge to its peak on the diagonal and falls back
// the same way, with no jump anywhere (G2), so no reflection shows where the
// curve starts. A corner of radius r passes through the circle's middle point,
// so it looks the same size, and runs kAuxCornerExtent * r along each edge.
// Each corner is two cubics, mirror images across the diagonal: the first
// three points of each on its edge (curvature zero there), the two meeting on
// the diagonal with one tangent and, being mirrors, one curvature; inside a
// cubic the curvature is smooth. Its peak is kAuxCornerApexCurvature / r, the
// superellipse's that pages draw with CSS (exponent 3.43 at the same extent,
// apps/agent-extension/src/tokens/tokens.css, the corners), so the two match.
// Without room for its extent, a corner gives way toward the circle, which it
// is exactly at half the side: a pill's ends and a circle stay round.
inline constexpr float kAuxCornerExtent = 1.6f;
inline constexpr float kAuxCornerApexCurvature = 1.315f;

COMPONENT_EXPORT(GFX)
SkPath ContinuousRoundRectPath(const RectF& rect, float radius);

COMPONENT_EXPORT(GFX)
SkPath ContinuousRoundRectPath(const RectF& rect,
                               const RoundedCornersF& radii);

// The rrect's own rect and, per corner, the smaller of its two radii.
COMPONENT_EXPORT(GFX)
SkPath ContinuousRoundRectPath(const RRectF& rrect);

}  // namespace gfx

#endif  // UI_GFX_AUX_CONTINUOUS_CORNERS_H_
