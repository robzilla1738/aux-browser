// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_profile_preview_input.h"

#include <algorithm>
#include <cmath>
#include <utility>

#include "base/check.h"
#include "base/functional/bind.h"
#include "base/i18n/rtl.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_library_pager.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_profile_switch_request.h"
#include "chrome/browser/ui/views/frame/aux_space_menu.h"
#include "chrome/browser/ui/views/frame/aux_mouse_down_monitor.h"
#include "chrome/browser/ui/views/frame/aux_space_pill.h"
#include "chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h"
#include "chrome/browser/ui/views/tabs/vertical/vertical_tab_strip_scroll_view.h"
#include "ui/events/event.h"
#include "ui/events/event_constants.h"
#include "ui/events/event_target.h"
#include "ui/views/view.h"
#include "ui/views/view_utils.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {
bool Horizontal(float x, float y) {
  return std::abs(x) > std::max(1.0f, 1.5f * std::abs(y));
}
// Where `e` falls in a Mac trackpad stream, which says so only through its
// momentum phase (TrackpadStep).
TrackpadStep StepOf(const ui::ScrollEvent& e) {
  switch (e.momentum_phase()) {
    case ui::EventMomentumPhase::MAY_BEGIN: return TrackpadStep::kTouch;
    case ui::EventMomentumPhase::NONE: return TrackpadStep::kMove;
    case ui::EventMomentumPhase::END:
    case ui::EventMomentumPhase::BLOCKED: return TrackpadStep::kEnd;
    case ui::EventMomentumPhase::BEGAN:
    case ui::EventMomentumPhase::INERTIAL_UPDATE: return TrackpadStep::kMomentum;
  }
  return TrackpadStep::kMomentum;
}
float X(const ui::ScrollEvent& e) {
  return e.x_offset() != 0 ? e.x_offset() : e.x_offset_ordinal();
}
float Y(const ui::ScrollEvent& e) {
  return e.y_offset() != 0 ? e.y_offset() : e.y_offset_ordinal();
}
// The Library is on the sidebar's leading side: fingers moving toward the
// trailing side bring it in (right, or left in a right-to-left language).
float Leading() {
  return base::i18n::IsRTL() ? -1.f : 1.f;
}
}  // namespace

ProfilePreviewInput::ProfilePreviewInput(
    BrowserWindowInterface& browser, views::View& region,
    VerticalTabStripScrollView& scroll, ProfilePreviewRegionOwner& preview,
    base::RepeatingCallback<bool()> layout_admitted)
    : browser_(browser.GetWeakPtr()), region_(&region), scroll_(&scroll),
      preview_(preview.GetWeakPtr()),
      layout_admitted_(std::move(layout_admitted)),
      pager_(std::make_unique<AuxLibraryPager>(
          browser, static_cast<VerticalTabStripRegionView&>(region))) {
  CHECK(layout_admitted_);
}
ProfilePreviewInput::~ProfilePreviewInput() {
  DetachFromWidget();
  pager_.reset();
}
bool ProfilePreviewInput::AttachToWidget() {
  auto* region = region_.view();
  auto* widget = region ? region->GetWidget() : nullptr;
  auto* root = widget ? widget->GetRootView() : nullptr;
  if (!root) {
    return false;
  }
  if (event_root_.view() == root) {
    return true;
  }
  DetachFromWidget();
  event_root_.SetView(root);
#if BUILDFLAG(IS_MAC)
  scroll_monitor_ = std::make_unique<SidebarScrollMonitor>(
      widget->GetNativeWindow(), base::BindRepeating(
          &ProfilePreviewInput::OfferScroll, weak_factory_.GetWeakPtr()));
#endif
  root->AddPreTargetHandler(this, ui::EventTarget::Priority::kDefault);
  return true;
}
void ProfilePreviewInput::DetachFromWidget() {
#if BUILDFLAG(IS_MAC)
  scroll_monitor_.reset();
#endif
  Interrupt();
  if (auto* root = event_root_.view()) {
    root->RemovePreTargetHandler(this);
    event_root_.SetView(nullptr);
  }
}

bool ProfilePreviewInput::idle() const {
  return !committing_ && !(pager_ && pager_->moving()) &&
         !(space_swipe_ && stream_.phase() == TrackpadStream::Phase::kSwiping);
}
bool ProfilePreviewInput::ValidSource() const {
  auto* browser = browser_.get();
  return browser && browser->GetProfile() &&
      !browser->GetProfile()->IsOffTheRecord() && region_.view() && preview_;
}
bool ProfilePreviewInput::Admitted() const {
  return ValidSource() && region_.view()->IsDrawn() && layout_admitted_.Run();
}
bool ProfilePreviewInput::Contains(const ui::LocatedEvent& event) const {
  auto* region = region_.view();
  auto* widget = region ? region->GetWidget() : nullptr;
  auto* root = widget ? widget->GetRootView() : nullptr;
  if (!root) {
    return false;
  }
  auto point = event.root_location();
  views::View::ConvertPointToTarget(root, region, &point);
  return region->GetLocalBounds().Contains(point);
}
std::optional<organization::DirectorySpace> ProfilePreviewInput::Adjacent(int direction) const {
  auto* window = browser_ ? AuxOrganizationWindowController::FromBrowser(browser_.get()) : nullptr;
  if (!window || !direction || browser_->GetProfile()->IsOffTheRecord()) {
    return std::nullopt;
  }
  // Every Space, in the footer's order.
  const auto roster = organization::ReadSpaceDirectory();
  const auto group = organization::GroupOf(browser_->GetProfile()->GetOriginalProfile()->GetPath());
  const auto found = std::ranges::find_if(roster, [&](const organization::DirectorySpace& space) {
    return space.group == group && space.id == window->ActiveSpaceId();
  });
  if (roster.size() < 2 || found == roster.end()) {
    return std::nullopt;
  }
  const auto index = found - roster.begin() + (direction < 0 ? -1 : 1);
  return index >= 0 && static_cast<size_t>(index) < roster.size()
      ? std::make_optional(roster[index]) : std::nullopt;
}

void ProfilePreviewInput::OnScrollEvent(ui::ScrollEvent* event) {
#if BUILDFLAG(IS_MAC)
  if (event && scroll_monitor_ && scroll_monitor_->Offered(*event)) return;
#endif
  OfferScroll(event);
}

void ProfilePreviewInput::OfferScroll(ui::ScrollEvent* event) {
  if (!event || event->type() != ui::EventType::kScroll || !pager_) return;
  if (!Admitted()) {
    // The sidebar went away under the fingers: they lose the swipe.
    Interrupt();
    return;
  }
  if (committing_ && Contains(*event)) {
    event->SetHandled();
    event->StopPropagation();
    return;
  }
  if (HandleScroll(*event)) {
    event->SetHandled();
    event->StopPropagation();
  }
}

void ProfilePreviewInput::SetSpaceSwitcher(AuxSpacePill* switcher) {
  switcher_.SetView(switcher);
}

AuxSpacePill* ProfilePreviewInput::Switcher() {
  return views::AsViewClass<AuxSpacePill>(switcher_.view());
}

bool ProfilePreviewInput::InSwitcher(const ui::LocatedEvent& event) {
  auto* pill = Switcher();
  if (!pill || !pill->CanSwipe() || pager_->shown() || pager_->moving() || !Contains(event))
    return false;
  auto point = event.root_location();
  auto* region = region_.view();
  views::View::ConvertPointFromWidget(region, &point);
  return InSpaceSwipeZone(point.y(), region->height(), pill->y());
}

void ProfilePreviewInput::Interrupt() {
  if (pager_ && pager_->tracking()) pager_->Interrupt();
  if (space_swipe_ && Switcher()) Switcher()->CancelSwipe();
  space_swipe_ = false;
  stream_.Decline();
}

bool ProfilePreviewInput::HandleScroll(const ui::ScrollEvent& event) {
  float x = X(event);
  const float y = Y(event);
  const auto step = StepOf(event);
  if (step == TrackpadStep::kTouch) {
    if (stream_.phase() == TrackpadStream::Phase::kSwiping) Interrupt();
    space_swipe_ = InSwitcher(event);
    dx_ = dy_ = 0;
    velocity_ = 0;
    last_event_time_ = {};
  }
  const auto before = stream_.phase();
  switch (stream_.Step(step, Contains(event), x != 0 || y != 0)) {
    case TrackpadStream::Effect::kPass:
      // An isolated sideways wheel notch has no touch or lift.
      if (step == TrackpadStep::kEnd && Horizontal(x, y) &&
          (before == TrackpadStream::Phase::kIdle || before == TrackpadStream::Phase::kCoasting) &&
          InSwitcher(event)) {
        Switcher()->StepBy(x * Leading() < 0 ? 1 : -1);
        return true;
      }
      return false;
    case TrackpadStream::Effect::kSwallow:
      return true;
    case TrackpadStream::Effect::kRelease:
      if (event.time_stamp() - last_event_time_ > base::Milliseconds(65)) velocity_ = 0;
      if (space_swipe_ && Switcher()) {
        Switcher()->EndSwipe(-Leading() * dx_ / space_step_,
                             -Leading() * velocity_ * 1000.f / space_step_);
        space_swipe_ = false;
      } else if (pager_->tracking()) {
        Release();
      }
      return true;
    case TrackpadStream::Effect::kOffer: {
      // Lock the axis once. Small samples at touchdown count toward the
      // first frame, and crossing zero later never surrenders the gesture.
      auto* scroll = views::AsViewClass<VerticalTabStripScrollView>(scroll_.view());
      // A covered tab strip may still remember its previous vertical stream.
      if (!pager_->shown() && !pager_->moving() && step != TrackpadStep::kTouch &&
          scroll && scroll->scroll_sequence_active() &&
          scroll->axis_lock() == VerticalTabStripScrollView::Axis::kVertical) {
        stream_.Decline();
        return false;
      }
      dx_ += x;
      dy_ += y;
      if (!Horizontal(dx_, dy_) || std::abs(dx_) < 3) {
        if (std::abs(dy_) >= 6 && !Horizontal(dx_, dy_)) stream_.Decline();
        return false;
      }
      if (space_swipe_) {
        if (!Switcher() || !Switcher()->CanSwipe()) {
          Interrupt();
          return false;
        }
        space_step_ = std::clamp(region_.view()->width() * 0.82f, 160.f, 300.f);
        Switcher()->BeginSwipe();
      } else if (!pager_->Begin(Leading() * dx_)) {
        stream_.Decline();
        return false;
      }
      stream_.Claim();
      x = dx_;
      dx_ = dy_ = 0;
      break;
    }
    case TrackpadStream::Effect::kMove:
      if (space_swipe_) break;
      if (!pager_->tracking()) {
        // Something else ended the swipe under the fingers (a click, a command).
        stream_.Decline();
        return false;
      }
      break;
  }
  dx_ += x;
  dy_ += y;
  // How fast the fingers move, for a flick that carries a short swipe.
  if (!last_event_time_.is_null()) {
    const float ms = std::max(1.0f, static_cast<float>(
        (event.time_stamp() - last_event_time_).InMillisecondsF()));
    if (ms > 65 || x * velocity_ < 0) velocity_ = 0;
    const float weight = 1.f - std::exp(-ms / 22.f);
    velocity_ += weight * (x / ms - velocity_);
  }
  last_event_time_ = event.time_stamp();
  if (space_swipe_) {
    if (auto* pill = Switcher()) pill->MoveSwipe(-Leading() * dx_ / space_step_);
    return true;
  }
  const float width = std::max(1, region_.view()->width());
  pager_->Move(-Leading() * x / width);
  return true;
}

void ProfilePreviewInput::Release() {
  const float width = std::max(1, region_.view() ? region_.view()->width() : 1);
  // In widths per second, toward -1 when the fingers moved away from the
  // Library's side.
  pager_->Release(-Leading() * velocity_ * 1000.f / width);
  dx_ = dy_ = 0;
  velocity_ = 0;
  last_event_time_ = base::TimeTicks();
}

void ProfilePreviewInput::HideLibrary() {
  if (pager_) pager_->Hide();
}

bool ProfilePreviewInput::library_shown() const {
  return pager_ && pager_->library_target();
}

bool ProfilePreviewInput::ToggleLibrary() {
  if (!pager_ || !ValidSource() || committing_) return false;
  Release();
  if (pager_->library_target()) {
    pager_->Hide();
  } else {
    pager_->Show(/*focus_search=*/false);
  }
  return true;
}

bool ProfilePreviewInput::ShowLibrary() {
  if (!pager_ || !ValidSource() || committing_) return false;
  if (space_swipe_) Interrupt();
  pager_->Show(/*focus_search=*/true);
  return true;
}

bool ProfilePreviewInput::Commit(const base::FilePath& target) {
  if (committing_ || !preview_ || target.empty()) {
    return false;
  }
  auto alive = weak_factory_.GetWeakPtr();
  // Retire genuine borrowed views before selecting a separate native window.
  // Direct dots must not create a hidden in-place-switch workspace first.
  preview_->Cancel();
  if (!alive || !ValidSource()) return false;
  committing_ = true;
  ProfileSwitchRequest::Dispatch(browser_, target, base::BindOnce(
      &ProfilePreviewInput::OnCommitted, weak_factory_.GetWeakPtr()));
  return true;
}
void ProfilePreviewInput::OnCommitted(Browser*) {
  // Actual core completion/result is owned by ProfileSwitchRequest; a loaded
  // Profile is never interpreted as successful activation here.
  committing_ = false;
}
bool ProfilePreviewInput::Select(const base::FilePath& target) {
  if (!ValidSource() || committing_ || target.empty()) {
    return false;
  }
  const auto current = browser_->GetProfile()->GetOriginalProfile()->GetPath();
  if (target == current) {
    return false;
  }
  return Commit(target);
}
void ProfilePreviewInput::OnMouseEvent(ui::MouseEvent* event) {
  if (!event || !ValidSource() || !region_.view()->IsDrawn()) return;
  // A click during a swipe ends it where it started.
  if (event->type() == ui::EventType::kMousePressed &&
      stream_.phase() == TrackpadStream::Phase::kSwiping) Interrupt();
  if ((event->type() != ui::EventType::kMousePressed &&
       event->type() != ui::EventType::kMouseReleased) ||
      !Contains(*event) ||
      !(event->changed_button_flags() &
        (ui::EF_BACK_MOUSE_BUTTON | ui::EF_FORWARD_MOUSE_BUTTON))) {
    return;
  }
  event->SetHandled();
  event->StopPropagation();
  if (event->type() == ui::EventType::kMousePressed || committing_) return;
  // Back and forward step to the Space beside this one, as its footer icon would.
  const int direction = event->changed_button_flags() & ui::EF_BACK_MOUSE_BUTTON ? -1 : 1;
  if (const auto space = Adjacent(direction)) OpenSpace(*browser_, space->group, space->id);
}
}  // namespace aux
