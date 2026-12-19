// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/tabs/vertical/vertical_tab_strip_scroll_view.h"

#include <algorithm>
#include <cmath>
#include <utility>

#include "base/check_op.h"
#include "base/command_line.h"
#include "base/functional/bind.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/compositor/compositor.h"
#include "ui/events/event.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/geometry/point_f.h"
#include "ui/gfx/geometry/transform.h"
#include "ui/views/widget/widget.h"

namespace {

constexpr float kAxisLockThreshold = 6.0f;
constexpr float kHorizontalDominanceRatio = 1.5f;
constexpr float kMinViewportHeight = 10.0f;
constexpr float kElasticRadiusRatio = 0.15f;
constexpr float kElasticGain = 1.0f / 12.0f;
constexpr float kSpringOmega = 11.25f;
constexpr float kSpringVelocityScale = 0.31f;
constexpr float kSpringSettleEpsilon = 0.1f;
// A scroll that lands within this of where the gesture put the list is the
// gesture's own.
constexpr float kOffsetTolerance = 0.01f;
// A release that comes this long after the last movement carries no velocity.
constexpr base::TimeDelta kReleaseVelocityWindow = base::Milliseconds(80);

bool IsMomentumPhase(ui::EventMomentumPhase phase) {
  return phase == ui::EventMomentumPhase::BEGAN ||
         phase == ui::EventMomentumPhase::INERTIAL_UPDATE;
}

bool IsSequenceEnd(const ui::ScrollEvent& event) {
  return event.scroll_event_phase() == ui::ScrollEventPhase::kEnd ||
         event.momentum_phase() == ui::EventMomentumPhase::END;
}

void Consume(ui::ScrollEvent* event) {
  event->SetHandled();
  event->StopPropagation();
}

}  // namespace

VerticalTabStripScrollView::VerticalTabStripScrollView()
    : views::ScrollView(views::ScrollView::ScrollWithLayers::kEnabled) {
  SetUseInitialPreferredSizeForLayout(true);
  AddPreTargetHandler(&input_handler_);
  contents_scrolled_subscription_ = AddContentsScrolledCallback(
      base::BindRepeating(&VerticalTabStripScrollView::OnContentsScrolled,
                          weak_factory_.GetWeakPtr()));
}

VerticalTabStripScrollView::~VerticalTabStripScrollView() {
  contents_scrolled_subscription_ = {};
  RemovePreTargetHandler(&input_handler_);
  StopSpring();
}

void VerticalTabStripScrollView::ResetScrollSequence() {
  StopSpring();
  sequence_active_ = false;
  axis_ = Axis::kUndecided;
  accumulated_x_ = 0.f;
  accumulated_y_ = 0.f;
  // Momentum still arriving from the abandoned gesture must not move the list.
  ignore_momentum_ = true;
  expected_offset_.reset();
  elastic_amount_ = 0.f;
  elastic_offset_ = 0.f;
  velocity_ = 0.f;
  last_scroll_ = base::TimeTicks();
  ApplyElasticOffset();
}

base::CallbackListSubscription
VerticalTabStripScrollView::AddElasticOffsetChangedCallback(
    base::RepeatingClosure callback) {
  return elastic_offset_changed_.Add(std::move(callback));
}

void VerticalTabStripScrollView::Layout(PassKey) {
  auto weak = weak_factory_.GetWeakPtr();
  LayoutSuperclass<views::ScrollView>(this);
  if (!weak) {
    return;
  }
  // A new viewport size changes the stretch radius, so the sequence restarts;
  // replaced or resized contents keep the gesture, held inside the new range.
  const gfx::Size viewport_size = GetVisibleRect().size();
  const gfx::Size contents_size = contents() ? contents()->size() : gfx::Size();
  if (viewport_size != last_viewport_size_) {
    ResetScrollSequence();
    if (!weak) {
      return;
    }
    last_viewport_size_ = viewport_size;
    last_contents_size_ = contents_size;
  } else if (contents_size != last_contents_size_) {
    last_contents_size_ = contents_size;
    if (expected_offset_) {
      const float max_y = static_cast<float>(
          std::max(0, contents_size.height() - viewport_size.height()));
      *expected_offset_ = std::clamp(*expected_offset_, 0.f, max_y);
    }
  }
}

bool VerticalTabStripScrollView::OnMouseWheel(
    const ui::MouseWheelEvent& event) {
  auto weak = weak_factory_.GetWeakPtr();
  ResetScrollSequence();
  return weak && views::ScrollView::OnMouseWheel(event);
}

void VerticalTabStripScrollView::OnScrollEvent(ui::ScrollEvent* event) {
  if (event->type() != ui::EventType::kScroll || !contents() || !GetWidget()) {
    return;
  }
  auto weak = weak_factory_.GetWeakPtr();
  const ui::EventMomentumPhase momentum = event->momentum_phase();
  const ui::ScrollEventPhase phase = event->scroll_event_phase();
  const float dx = event->x_offset_ordinal();
  const float dy = event->y_offset_ordinal();
  if (phase == ui::ScrollEventPhase::kNone &&
      momentum == ui::EventMomentumPhase::END && (dx != 0.f || dy != 0.f)) {
    // A mouse wheel: it belongs to no gesture, so it ends any sequence and
    // scrolls the list the ordinary way.
    ResetScrollSequence();
    if (weak) {
      views::ScrollView::OnScrollEvent(event);
    }
    return;
  }

  const bool inertial = IsMomentumPhase(momentum);
  const bool begins =
      phase == ui::ScrollEventPhase::kBegan ||
      (phase == ui::ScrollEventPhase::kNone &&
       momentum == ui::EventMomentumPhase::MAY_BEGIN) ||
      (!sequence_active_ && !IsSequenceEnd(*event) && !inertial);
  if (begins && !BeginSequence()) {
    return;
  }
  if (inertial && ignore_momentum_) {
    Consume(event);
    return;
  }

  const base::TimeTicks timestamp = event->time_stamp();
  // Until the gesture locks to an axis, each event leans the way the movement
  // so far does; a horizontal lock springs any stretch back.
  bool vertical = axis_ == Axis::kVertical;
  if (axis_ == Axis::kUndecided) {
    accumulated_x_ += dx;
    accumulated_y_ += dy;
    const float abs_x = std::abs(accumulated_x_);
    const float abs_y = std::abs(accumulated_y_);
    vertical = abs_x <= std::max(1.f, kHorizontalDominanceRatio * abs_y);
    if (std::max(abs_x, abs_y) >= kAxisLockThreshold ||
        (IsSequenceEnd(*event) && (abs_x != 0.f || abs_y != 0.f))) {
      axis_ = vertical ? Axis::kVertical : Axis::kHorizontal;
      accumulated_x_ = 0.f;
      accumulated_y_ = 0.f;
      if (axis_ == Axis::kHorizontal) {
        StartSpring(timestamp);
        if (!weak) {
          return;
        }
      }
    }
  }
  if (vertical && dy != 0.f) {
    if (!ScrollVertically(dy, timestamp)) {
      return;
    }
    // Momentum that overscrolls springs back at once and the rest of the
    // fling is dropped.
    if (inertial && elastic_offset_ != 0.f) {
      ignore_momentum_ = true;
      StartSpring(timestamp);
      if (!weak) {
        return;
      }
    }
  }
  EndSequence(*event);
  if (weak) {
    Consume(event);
  }
}

void VerticalTabStripScrollView::VisibilityChanged(views::View* starting_from,
                                                   bool visible) {
  if (!IsDrawn()) {
    ResetScrollSequence();
  }
}

void VerticalTabStripScrollView::RemovedFromWidget() {
  ResetScrollSequence();
}

void VerticalTabStripScrollView::OnAnimationStep(base::TimeTicks timestamp) {
  const float elapsed = std::max(
      0.f, static_cast<float>((timestamp - spring_start_).InSecondsF()));
  const float decay = std::expf(-kSpringOmega * elapsed);
  const float next =
      (spring_offset_ +
       (spring_velocity_ + kSpringOmega * spring_offset_) * elapsed) *
      decay;
  if (std::abs(next) < kSpringSettleEpsilon || ElasticEffectsDisabled()) {
    StopSpring();
    elastic_amount_ = 0.f;
    elastic_offset_ = 0.f;
    ApplyElasticOffset();
    return;
  }
  // The stretch amount stays where the gesture left it; a new gesture
  // recovers it from the drawn offset.
  elastic_offset_ = next;
  ApplyElasticOffset();
}

void VerticalTabStripScrollView::OnCompositingShuttingDown(
    ui::Compositor* compositor) {
  ResetScrollSequence();
}

void VerticalTabStripScrollView::InputHandler::OnMouseEvent(
    ui::MouseEvent* event) {
  if (event->type() == ui::EventType::kMousePressed ||
      event->type() == ui::EventType::kMouseDragged) {
    owner_->ResetScrollSequence();
  }
}

void VerticalTabStripScrollView::InputHandler::OnKeyEvent(ui::KeyEvent* event) {
  if (event->type() == ui::EventType::kKeyPressed) {
    owner_->ResetScrollSequence();
  }
}

// static
bool VerticalTabStripScrollView::ElasticEffectsDisabled() {
  // Either explicit switch turns the stretch off, whatever the system
  // preference says.
  const base::CommandLine* command_line =
      base::CommandLine::ForCurrentProcess();
  return command_line->HasSwitch("force-prefers-reduced-motion") ||
         command_line->HasSwitch("force-prefers-no-reduced-motion") ||
         gfx::Animation::PrefersReducedMotion();
}

float VerticalTabStripScrollView::ElasticRadius() const {
  const float viewport_height = std::max(
      kMinViewportHeight, static_cast<float>(GetVisibleRect().height()));
  return viewport_height * kElasticRadiusRatio;
}

float VerticalTabStripScrollView::ElasticOffset(float amount) const {
  if (amount == 0.f) {
    return 0.f;
  }
  const float radius = ElasticRadius();
  const float scaled = std::abs(amount) * kElasticGain;
  const float offset = (radius * scaled) / (radius + scaled);
  return std::copysign(offset, amount);
}

float VerticalTabStripScrollView::Unstretch(float offset) const {
  if (offset == 0.f) {
    return 0.f;
  }
  const float radius = ElasticRadius();
  const float clamped =
      std::min(std::abs(offset), std::nextafterf(radius, 0.f));
  const float amount = ((radius * clamped) / (radius - clamped)) / kElasticGain;
  return std::copysign(amount, offset);
}

bool VerticalTabStripScrollView::ApplyElasticOffset() {
  if (!contents()) {
    return true;
  }
  gfx::Transform transform;
  if (elastic_offset_ != 0.f) {
    transform.Translate(0.f, elastic_offset_);
  }
  if (contents()->GetTransform() == transform) {
    return true;
  }
  contents()->SetTransform(transform);
  auto weak = weak_factory_.GetWeakPtr();
  elastic_offset_changed_.Notify();
  return static_cast<bool>(weak);
}

void VerticalTabStripScrollView::OnContentsScrolled() {
  if (changing_offset_) {
    return;
  }
  // A scroll that leaves the list where the gesture put it changes nothing.
  if (expected_offset_ &&
      std::abs(CurrentOffset().y() - *expected_offset_) <= kOffsetTolerance) {
    return;
  }
  ResetScrollSequence();
}

void VerticalTabStripScrollView::StopSpring() {
  ui::Compositor* compositor = spring_compositor_.get();
  spring_compositor_ = nullptr;
  if (compositor && compositor->HasAnimationObserver(this)) {
    compositor->RemoveAnimationObserver(this);
  }
}

void VerticalTabStripScrollView::StartSpring(base::TimeTicks timestamp) {
  // A spring already running keeps its course.
  if (spring_compositor_ || elastic_offset_ == 0.f) {
    return;
  }
  // A list that is not on screen has nothing to animate; it rests instead.
  views::Widget* widget = GetWidget();
  ui::Compositor* compositor =
      widget && IsDrawn() ? widget->GetCompositor() : nullptr;
  if (ElasticEffectsDisabled() || !compositor) {
    elastic_amount_ = 0.f;
    elastic_offset_ = 0.f;
    ApplyElasticOffset();
    return;
  }

  spring_start_ = timestamp;
  spring_offset_ = elastic_offset_;
  if (timestamp - last_scroll_ > kReleaseVelocityWindow) {
    velocity_ = 0.f;
  }
  const float radius = ElasticRadius();
  const float minimum =
      spring_offset_ > 0.f ? -kSpringOmega * spring_offset_
                           : -(radius + spring_offset_) * (kSpringOmega * 0.5f);
  const float maximum = spring_offset_ > 0.f
                            ? (radius - spring_offset_) * (kSpringOmega * 0.5f)
                            : -kSpringOmega * spring_offset_;
  CHECK_LE(minimum, maximum);
  spring_velocity_ =
      std::clamp(velocity_, minimum, maximum) * kSpringVelocityScale;
  spring_compositor_ = compositor;
  compositor->AddAnimationObserver(this);
}

bool VerticalTabStripScrollView::BeginSequence() {
  StopSpring();
  sequence_active_ = true;
  axis_ = Axis::kUndecided;
  accumulated_x_ = 0.f;
  accumulated_y_ = 0.f;
  ignore_momentum_ = false;
  // A stretch still springing back carries into the new gesture.
  elastic_amount_ = Unstretch(elastic_offset_);
  velocity_ = 0.f;
  last_scroll_ = base::TimeTicks();
  expected_offset_ = CurrentOffset().y();
  return true;
}

bool VerticalTabStripScrollView::ScrollVertically(float delta,
                                                  base::TimeTicks timestamp) {
  auto weak = weak_factory_.GetWeakPtr();
  const float prev_offset = elastic_offset_;
  const bool elastic_disabled = ElasticEffectsDisabled();
  if (elastic_disabled) {
    // Reduced motion: drop any stretch before the list moves.
    StopSpring();
    elastic_amount_ = 0.f;
    elastic_offset_ = 0.f;
    if (!ApplyElasticOffset()) {
      return false;
    }
  }

  // Movement against the stretch relaxes it first.
  if (elastic_amount_ != 0.f && delta * elastic_amount_ < 0.f) {
    const float remaining = delta + elastic_offset_;
    elastic_amount_ = 0.f;
    if (elastic_offset_ * remaining > 0.f) {
      elastic_amount_ = Unstretch(remaining);
      delta = 0.f;
    } else {
      delta = remaining;
    }
  }

  // The rest scrolls the list, and whatever lies past its end stretches it.
  if (delta != 0.f) {
    const float current_y = CurrentOffset().y();
    const float target_y = current_y - delta;
    const float max_y = static_cast<float>(
        std::max(0, contents()->height() - GetVisibleRect().height()));
    const float clamped_y = std::clamp(target_y, 0.f, max_y);
    if (clamped_y != current_y) {
      changing_offset_ = true;
      expected_offset_ = clamped_y;
      ScrollToOffset(gfx::PointF(CurrentOffset().x(), clamped_y));
      if (!weak) {
        return false;
      }
      changing_offset_ = false;
    }
    if (!elastic_disabled && clamped_y != target_y) {
      elastic_amount_ += clamped_y - target_y;
    }
  }

  elastic_offset_ = ElasticOffset(elastic_amount_);
  if (!ApplyElasticOffset()) {
    return false;
  }
  if (!last_scroll_.is_null() && timestamp > last_scroll_) {
    velocity_ = (elastic_offset_ - prev_offset) /
                static_cast<float>((timestamp - last_scroll_).InSecondsF());
  }
  last_scroll_ = timestamp;
  return true;
}

void VerticalTabStripScrollView::EndSequence(const ui::ScrollEvent& event) {
  if (IsSequenceEnd(event)) {
    sequence_active_ = false;
    if (elastic_offset_ != 0.f) {
      ignore_momentum_ = true;
      StartSpring(event.time_stamp());
    }
  } else if (IsMomentumPhase(event.momentum_phase())) {
    // Momentum continues the gesture after the fingers lift.
    sequence_active_ = false;
  }
}

BEGIN_METADATA(VerticalTabStripScrollView)
END_METADATA
