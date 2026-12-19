// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/frame/aux_profile_preview_presentation.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>

#include "ui/compositor/layer.h"
#include "ui/gfx/geometry/transform.h"
#include "ui/views/view.h"

namespace aux {
namespace {

constexpr float kSourceOpacityDelta = 0.42f;
constexpr float kPageMinOpacity = 0.22f;
constexpr float kPageOpacityDelta = 0.78f;
// Below this the gesture counts as at rest.
constexpr float kRestProgress = 0.001f;

// Moves `view` sideways by `x` and fades it, on a layer that lets the views
// behind it show through.
void SetPresentation(views::View& view, float x, float opacity) {
  if (!view.layer()) {
    view.SetPaintToLayer();
    view.layer()->SetFillsBoundsOpaquely(false);
  }
  gfx::Transform transform;
  transform.Translate(x, 0);
  view.layer()->SetTransform(transform);
  view.layer()->SetOpacity(opacity);
}

// `surface`'s laid-out rectangle in `owner`'s coordinates, leaving out any
// transform the surface itself carries for the transition.
gfx::Rect BoundsInOwner(const views::View& owner, const views::View& surface) {
  if (&surface == &owner || !owner.Contains(&surface) || !surface.parent()) {
    return gfx::Rect();
  }
  return views::View::ConvertRectToTarget(surface.parent(), &owner,
                                          surface.bounds());
}

}  // namespace

ProfilePreviewPresentation::ProfilePreviewPresentation(
    views::View& owner,
    ProfilePreviewSurfaces source,
    views::View* top_boundary)
    : owner_(&owner),
      source_{views::ViewTracker(source[0]),
              views::ViewTracker(source[1]),
              views::ViewTracker(source[2]),
              views::ViewTracker(source[3]),
              views::ViewTracker(source[4])},
      top_boundary_(top_boundary) {}

ProfilePreviewPresentation::~ProfilePreviewPresentation() {
  Reset(false);
}

// static
gfx::Rect ProfilePreviewPresentation::PreviewBounds(
    const views::View& owner,
    ProfilePreviewSurfaces surfaces,
    const views::View* top_boundary) {
  gfx::Rect visible_union;
  bool found = false;
  for (const views::View* surface : surfaces) {
    if (!surface || !surface->GetVisible() || surface->bounds().IsEmpty()) {
      continue;
    }
    const gfx::Rect bounds = BoundsInOwner(owner, *surface);
    if (bounds.IsEmpty()) {
      continue;
    }
    if (found) {
      visible_union.Union(bounds);
    } else {
      visible_union = bounds;
      found = true;
    }
  }
  if (!found) {
    return owner.GetLocalBounds();
  }
  const gfx::Rect boundary_bounds =
      top_boundary ? BoundsInOwner(owner, *top_boundary) : gfx::Rect();
  const int boundary =
      boundary_bounds.IsEmpty() ? visible_union.y() : boundary_bounds.bottom();
  const int top = std::clamp(boundary, 0, std::max(owner.height(), 0));
  return gfx::Rect(0, top, std::max(owner.width(), 0),
                   std::max(owner.height() - top, 0));
}

bool ProfilePreviewPresentation::BindPreview(
    views::View& target_owner,
    ProfilePreviewSurfaces target,
    const views::View* target_top_boundary,
    views::View& page,
    views::View& live_host,
    int direction) {
  Reset(true);
  views::View* owner = owner_.view();
  if (!owner || &target_owner == owner ||
      (direction != -1 && direction != 1) || &page == &live_host ||
      !page.Contains(&live_host) || !owner->Contains(&page) ||
      page.GetWidget() != owner->GetWidget() ||
      target_owner.size() != owner->size()) {
    return false;
  }
  // Each target surface must be a distinct view inside the target region.
  for (size_t i = 0; i < target.size(); ++i) {
    if (!target[i]) {
      continue;
    }
    if (target[i] == &target_owner || !target_owner.Contains(target[i])) {
      return false;
    }
    for (size_t j = 0; j < i; ++j) {
      if (target[j] == target[i]) {
        return false;
      }
    }
  }

  ProfilePreviewSurfaces source_views{};
  for (size_t i = 0; i < source_.size(); ++i) {
    source_views[i] = source_[i].view();
  }
  page.SetBoundsRect(PreviewBounds(*owner, source_views, top_boundary_.view()));
  live_host.SetBoundsRect(page.GetLocalBounds());
  const int target_top =
      PreviewBounds(target_owner, target, target_top_boundary).y();
  // Measure every surface before moving any, so one move cannot shift the
  // rest.
  std::array<gfx::Rect, 5> areas;
  for (size_t i = 0; i < target.size(); ++i) {
    if (target[i]) {
      areas[i] = BoundsInOwner(target_owner, *target[i]);
      areas[i].Offset(0, -target_top);
    }
  }
  for (size_t i = 0; i < target.size(); ++i) {
    if (target[i]) {
      borrowed_.Borrow(target[i], &live_host, areas[i]);
    }
  }
  if (borrowed_.empty()) {
    return false;
  }
  page_.SetView(&page);
  direction_ = direction;
  page.SetVisible(true);
  return true;
}

bool ProfilePreviewPresentation::BindFallback(views::View& page,
                                              int direction) {
  Reset(true);
  views::View* owner = owner_.view();
  if (!owner || (direction != -1 && direction != 1) ||
      !owner->Contains(&page) || page.GetWidget() != owner->GetWidget()) {
    return false;
  }
  ProfilePreviewSurfaces source_views{};
  for (size_t i = 0; i < source_.size(); ++i) {
    source_views[i] = source_[i].view();
  }
  page.SetBoundsRect(PreviewBounds(*owner, source_views, top_boundary_.view()));
  page_.SetView(&page);
  direction_ = direction;
  page.SetVisible(true);
  return true;
}

void ProfilePreviewPresentation::Update(float progress) {
  views::View* owner = owner_.view();
  if (!owner) {
    return;
  }
  const float clamped = std::clamp(progress, -1.0f, 1.0f);
  const float t = std::abs(clamped);
  if (t <= kRestProgress) {
    Reset(false);
    return;
  }
  if (!owner->layer()) {
    owner->SetPaintToLayer();
    owner->layer()->SetFillsBoundsOpaquely(false);
  }
  owner->layer()->SetMasksToBounds(true);

  const int direction = clamped > 0 ? 1 : -1;
  views::View* page = page_.view();
  const bool show_page = page && page->GetVisible() && direction == direction_;
  const float width = std::max(owner->width(), 1);
  const float source_opacity =
      show_page ? 1.0f - kSourceOpacityDelta * t : 1.0f;
  for (views::ViewTracker& tracker : source_) {
    views::View* surface = tracker.view();
    if (surface && surface->GetVisible()) {
      SetPresentation(*surface, -width * clamped, source_opacity);
    }
  }
  if (!page) {
    return;
  }
  if (show_page) {
    SetPresentation(*page, width * (direction - clamped),
                    std::min(1.0f, kPageMinOpacity + kPageOpacityDelta * t));
  } else {
    SetPresentation(*page, 0, 0);
    page->SetVisible(false);
  }
}

void ProfilePreviewPresentation::Reset(bool invalidate_before_restore) {
  // Settle the source first, then return borrowed views before the page can
  // be hidden or released.
  for (views::ViewTracker& tracker : source_) {
    views::View* surface = tracker.view();
    if (surface && surface->layer()) {
      SetPresentation(*surface, 0, 1);
    }
  }
  borrowed_.Restore(invalidate_before_restore);
  if (views::View* page = page_.view()) {
    SetPresentation(*page, 0, 0);
    page->SetVisible(false);
  }
  page_.SetView(nullptr);
  direction_ = 0;
}

}  // namespace aux
