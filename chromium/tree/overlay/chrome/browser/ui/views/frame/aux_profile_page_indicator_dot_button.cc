// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/frame/aux_profile_page_indicator_dot_button.h"

#include <cstdlib>
#include <utility>

#include "cc/paint/paint_flags.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/color/color_provider_key.h"
#include "ui/compositor/layer.h"
#include "ui/events/event.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/point_conversions.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/vector2d.h"
#include "ui/gfx/paint_vector_icon.h"
#include "ui/gfx/scoped_canvas.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

constexpr int kButtonExtent = 24;
constexpr int kDotRadius = 3;
constexpr int kIconSize = 14;
constexpr int kHoverRadius = 8;
constexpr int kDragThreshold = 8;
constexpr SkAlpha kHoverFillAlpha = 0x14;
constexpr SkAlpha kCurrentAlpha = 0xD9;
constexpr SkAlpha kIdleAlpha = 0x73;

}  // namespace

ProfilePageIndicatorDotButton::ProfilePageIndicatorDotButton(
    PressedCallback pressed,
    ButtonCallback context_menu,
    ButtonCallback drag_started,
    DragUpdateCallback drag_updated,
    DragEndCallback drag_ended)
    : views::Button(std::move(pressed)),
      context_menu_(std::move(context_menu)),
      drag_started_(std::move(drag_started)),
      drag_updated_(std::move(drag_updated)),
      drag_ended_(std::move(drag_ended)) {
  SetFocusBehavior(FocusBehavior::ACCESSIBLE_ONLY);
  SetAnimateOnStateChange(false);
  SetPaintToLayer();
  layer()->SetFillsBoundsOpaquely(false);
}

ProfilePageIndicatorDotButton::~ProfilePageIndicatorDotButton() = default;

void ProfilePageIndicatorDotButton::SetCurrent(bool current) {
  if (current_ == current) {
    return;
  }
  current_ = current;
  SchedulePaint();
}

void ProfilePageIndicatorDotButton::SetProfileIcon(
    const gfx::VectorIcon* icon) {
  if (icon_ == icon) {
    return;
  }
  icon_ = icon;
  SchedulePaint();
}

void ProfilePageIndicatorDotButton::SetDragHighlight(bool highlighted) {
  if (drag_highlight_ == highlighted) {
    return;
  }
  drag_highlight_ = highlighted;
  SchedulePaint();
}

gfx::Size ProfilePageIndicatorDotButton::CalculatePreferredSize(
    const views::SizeBounds& /*available_size*/) const {
  return gfx::Size(kButtonExtent, kButtonExtent);
}

bool ProfilePageIndicatorDotButton::OnMousePressed(
    const ui::MouseEvent& event) {
  if (event.IsOnlyRightMouseButton() && context_menu_) {
    context_menu_.Run(this);
    return true;
  }
  if (!event.IsOnlyLeftMouseButton()) {
    return false;
  }
  pressed_ = true;
  dragging_ = false;
  pressed_local_ = gfx::ToFlooredPoint(event.location_f());
  pressed_parent_ = pressed_local_;
  if (parent()) {
    views::View::ConvertPointToTarget(this, parent(), &pressed_parent_);
  }
  SetState(STATE_PRESSED);
  return true;
}

bool ProfilePageIndicatorDotButton::OnMouseDragged(
    const ui::MouseEvent& event) {
  if (!pressed_ || !event.IsOnlyLeftMouseButton() || !parent()) {
    return false;
  }
  gfx::Point point_in_parent = gfx::ToFlooredPoint(event.location_f());
  views::View::ConvertPointToTarget(this, parent(), &point_in_parent);
  if (!dragging_) {
    const gfx::Vector2d delta = point_in_parent - pressed_parent_;
    if (std::abs(delta.x()) <= kDragThreshold &&
        std::abs(delta.y()) <= kDragThreshold) {
      return false;
    }
    dragging_ = true;
    if (drag_started_) {
      drag_started_.Run(this);
    }
  }
  if (drag_updated_) {
    drag_updated_.Run(this, point_in_parent, pressed_local_);
  }
  return true;
}

void ProfilePageIndicatorDotButton::OnMouseReleased(
    const ui::MouseEvent& event) {
  if (!pressed_) {
    return;
  }
  const bool was_dragging = dragging_;
  pressed_local_ = gfx::Point();
  pressed_parent_ = gfx::Point();
  pressed_ = false;
  dragging_ = false;
  if (was_dragging) {
    if (drag_ended_) {
      drag_ended_.Run(this, DragEnd::kReleased);
    }
    return;
  }
  const bool inside = HitTestPoint(gfx::ToFlooredPoint(event.location_f()));
  SetState(inside ? STATE_HOVERED : STATE_NORMAL);
  if (event.IsOnlyLeftMouseButton() && inside) {
    NotifyClick(event);
  }
}

void ProfilePageIndicatorDotButton::OnMouseCaptureLost() {
  const bool was_dragging = dragging_;
  pressed_local_ = gfx::Point();
  pressed_parent_ = gfx::Point();
  pressed_ = false;
  dragging_ = false;
  SetState(STATE_NORMAL);
  // The drag's end may remove this dot; nothing touches it afterwards.
  if (was_dragging && drag_ended_) {
    drag_ended_.Run(this, DragEnd::kCaptureLost);
    return;
  }
  views::Button::OnMouseCaptureLost();
}

void ProfilePageIndicatorDotButton::PaintButtonContents(gfx::Canvas* canvas) {
  const bool dark =
      GetWidget() &&
      GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
  if (GetState() == STATE_HOVERED || GetState() == STATE_PRESSED ||
      drag_highlight_) {
    cc::PaintFlags bg;
    bg.setAntiAlias(true);
    bg.setColor(SkColorSetA(dark ? SkColorSetRGB(0xFA, 0xFA, 0xFA)
                                 : SkColorSetRGB(0x0A, 0x0A, 0x0A),
                            kHoverFillAlpha));
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()),
                          static_cast<float>(kHoverRadius), bg);
  }

  const SkColor base_ink =
      dark ? SkColorSetRGB(0xFA, 0xFA, 0xFA) : SkColorSetRGB(0x0A, 0x0A, 0x0A);
  const SkColor ink = SkColorSetA(base_ink, current_ ? kCurrentAlpha : kIdleAlpha);
  if (icon_) {
    gfx::ScopedCanvas scoped(canvas);
    canvas->Translate(gfx::Vector2d((width() - kIconSize) / 2,
                                    (height() - kIconSize) / 2));
    gfx::PaintVectorIcon(canvas, *icon_, kIconSize, ink);
    return;
  }

  cc::PaintFlags dot;
  dot.setAntiAlias(true);
  dot.setColor(ink);
  canvas->DrawCircle(gfx::Point(width() / 2, height() / 2), kDotRadius, dot);
}

BEGIN_METADATA(ProfilePageIndicatorDotButton)
END_METADATA

}  // namespace aux
