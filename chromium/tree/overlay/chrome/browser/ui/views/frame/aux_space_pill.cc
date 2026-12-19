// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_space_pill.h"

#include <algorithm>
#include <cmath>
#include <utility>

#include "base/functional/bind.h"
#include "base/location.h"
#include "base/task/single_thread_task_runner.h"
#include "chrome/browser/aux/organization/organization_model.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_haptics.h"
#include "chrome/browser/ui/views/frame/aux_library_swipe.h"
#include "chrome/browser/ui/views/frame/aux_open_space.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/browser/ui/views/frame/aux_space_menu.h"
#include "chrome/browser/ui/views/frame/aux_space_switcher.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/themed_background.h"
#include "chrome/grit/generated_resources.h"
#include "components/prefs/pref_service.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/color/color_provider_key.h"
#include "ui/compositor/layer.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/color_utils.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/animation/ink_drop.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

constexpr int kRow = 34;
constexpr int kInset = 4;
constexpr int kCell = 30;
constexpr int kGap = 6;
constexpr int kMark = 20;
constexpr base::TimeDelta kGlide = base::Milliseconds(210);
constexpr base::TimeDelta kMarkHover = base::Milliseconds(120);

bool Dark(const views::View& view) {
  return view.GetWidget() &&
         view.GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
}
float WellRadius(int cell) {
  return std::min<float>(aux_theme::CapsuleStyle() ? 15 : 9, cell / 2.f);
}
}  // namespace

// Keep the hit target fixed. Only the mark itself changes size and tone.
class AuxSpaceMark final : public views::Button {
  METADATA_HEADER(AuxSpaceMark, views::Button)

 public:
  explicit AuxSpaceMark(PressedCallback pressed) : views::Button(std::move(pressed)) {
    views::InkDrop::Get(this)->SetMode(views::InkDropHost::InkDropMode::OFF);
    SetAnimateOnStateChange(false);
    hover_.SetSlideDuration(kMarkHover);
    hover_.SetTweenType(gfx::Tween::EASE_OUT);
  }

  void Set(const gfx::ImageSkia& image, const std::u16string& name, bool current) {
    image_ = image;
    SetTooltipText(name);
    GetViewAccessibility().SetName(name);
    GetViewAccessibility().SetCheckedState(current ? ax::mojom::CheckedState::kTrue
                                                   : ax::mojom::CheckedState::kFalse);
    SchedulePaint();
  }
  void SetEmphasis(float emphasis) {
    if (emphasis_ == emphasis) return;
    emphasis_ = emphasis;
    SchedulePaint();
  }
  void ClearHover() {
    if (GetEnabled()) SetState(STATE_NORMAL);
    hover_.Reset(0);
    SchedulePaint();
  }
  void SetRadius(float radius) {
    if (radius_ == radius) return;
    radius_ = radius;
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(), radius);
  }

 protected:
  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    const bool hot = GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;
    const bool was = old_state == STATE_HOVERED || old_state == STATE_PRESSED;
    if (hot != was) {
      if (gfx::Animation::PrefersReducedMotion())
        hover_.Reset(hot ? 1 : 0);
      else if (hot)
        hover_.Show();
      else
        hover_.Hide();
    }
    SchedulePaint();
  }
  void AnimationProgressed(const gfx::Animation* animation) override {
    if (animation == &hover_) {
      SchedulePaint();
      return;
    }
    views::Button::AnimationProgressed(animation);
  }

  void PaintButtonContents(gfx::Canvas* canvas) override {
    if (!GetWidget() || image_.isNull()) return;
    const float hover = static_cast<float>(hover_.GetCurrentValue());
    // Hover previews the Space without competing with the selection. Scale
    // about the same optical center even between device pixels during a swipe.
    const float focus = emphasis_ + (1.f - emphasis_) * 0.4f * hover;
    const float alpha = 0.40f + 0.60f * focus;
    const float size = std::min(16.f + 4.f * focus,
                                std::max(1.f, std::min(width(), height()) - 2.f));
    canvas->SaveLayerAlpha(static_cast<uint8_t>(std::lround(alpha * 255)));
    canvas->sk_canvas()->translate((width() - size) * 0.5f, (height() - size) * 0.5f);
    canvas->Scale(size / image_.width(), size / image_.height());
    canvas->DrawImageInt(image_, 0, 0, image_.width(), image_.height(),
                         0, 0, image_.width(), image_.height(), true);
    canvas->Restore();
  }

 private:
  gfx::SlideAnimation hover_{this};
  gfx::ImageSkia image_;
  float emphasis_ = 0;
  float radius_ = 0;
};
BEGIN_METADATA(AuxSpaceMark)
END_METADATA

// static
bool AuxSpacePill::Enabled(const PrefService& prefs) {
  const auto* pref = prefs.FindPreference(kSpacesAtBottomPref);
  return pref && pref->GetValue()->is_bool() && pref->GetValue()->GetBool();
}

AuxSpacePill::AuxSpacePill(BrowserWindowInterface& browser)
    : views::AnimationDelegateViews(this), browser_(browser.GetWeakPtr()) {
  SetNotifyEnterExitOnChild(true);
  SetPaintToLayer();
  layer()->SetFillsBoundsOpaquely(false);
  layer()->SetMasksToBounds(true);
  SetVisible(false);
  GetViewAccessibility().SetRole(ax::mojom::Role::kGroup);
  GetViewAccessibility().SetName(l10n_util::GetStringUTF16(IDS_AUX_SPACES));
  glide_.SetSlideDuration(kGlide);
  glide_.SetTweenType(gfx::Tween::FAST_OUT_SLOW_IN);
  glide_.Reset(1);

  // The window's controller outlives same-window profile switches, and its
  // state changes with every Space switch.
  if (auto* window = AuxOrganizationWindowController::FromBrowser(&browser)) {
    window_changes_ = window->ObserveWindowState(
        base::BindRepeating(&AuxSpacePill::QueueRefresh, weak_.GetWeakPtr()));
  }
  directory_ = organization::ObserveSpaceDirectory(
      base::BindRepeating(&AuxSpacePill::QueueRefresh, weak_.GetWeakPtr()));
  Bind();
  QueueRefresh();
}

AuxSpacePill::~AuxSpacePill() = default;

void AuxSpacePill::SetNarrow(bool narrow) {
  if (narrow_ == narrow) return;
  narrow_ = narrow;
  UpdateVisibility();
}

void AuxSpacePill::Bind() {
  // Binds to the window's profile, which a same-window switch changes.
  ready_ = {};
  changes_ = {};
  prefs_.Reset();
  if (!browser_) return;
  Profile* profile = browser_->GetProfile();
  bound_profile_ = profile->GetWeakPtr();
  prefs_.Init(profile->GetPrefs());
  if (profile->GetPrefs()->FindPreference(kSpacesAtBottomPref)) {
    prefs_.Add(kSpacesAtBottomPref,
               base::BindRepeating(&AuxSpacePill::QueueRefresh, base::Unretained(this)));
  }
  if (auto* owner = organization::OrganizationProfileServiceFactory::GetForProfile(profile)) {
    ready_ = owner->ObserveReady(base::BindRepeating(
        [](base::WeakPtr<AuxSpacePill> pill) {
          if (!pill) return;
          // Rebind on the posted refresh, not inside this notification.
          pill->bound_profile_.reset();
          pill->QueueRefresh();
        },
        weak_.GetWeakPtr()));
    if (owner->model()) {
      changes_ = owner->model()->Observe(base::BindRepeating(
          [](base::WeakPtr<AuxSpacePill> pill, const organization::Delta& delta) {
            if (pill && (!delta.changed_spaces.empty() || delta.sections_changed))
              pill->QueueRefresh();
          },
          weak_.GetWeakPtr()));
    }
  }
}

void AuxSpacePill::QueueRefresh() {
  // Posted: a Space switch notifies from inside the commit that made it.
  if (refresh_queued_) return;
  refresh_queued_ = true;
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(
                     [](base::WeakPtr<AuxSpacePill> pill) {
                       if (pill) pill->Refresh();
                     },
                     weak_.GetWeakPtr()));
}

void AuxSpacePill::Refresh() {
  refresh_queued_ = false;
  if (!browser_) return;
  if (bound_profile_.get() != browser_->GetProfile()) Bind();
  Profile* profile = browser_->GetProfile();
  enabled_ = !profile->IsOffTheRecord() && Enabled(*profile->GetPrefs());

  std::vector<organization::DirectorySpace> spaces;
  std::optional<size_t> active;
  auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get());
  if (enabled_ && window) {
    spaces = organization::ReadSpaceDirectory();
    const std::string group = organization::GroupOf(profile->GetOriginalProfile()->GetPath());
    const std::string id = window->ActiveSpaceId();
    for (size_t i = 0; i < spaces.size(); ++i) {
      if (spaces[i].group == group && spaces[i].id == id) {
        active = i;
        break;
      }
    }
  }
  const bool changed = spaces != spaces_;
  if (changed) {
    CancelSwipe();
    spaces_ = std::move(spaces);
    for (auto& mark : marks_) {
      AuxSpaceMark* view = mark.get();
      mark = nullptr;
      RemoveChildViewT(view);
    }
    marks_.clear();
    for (size_t i = 0; i < spaces_.size(); ++i) {
      auto* mark = AddChildView(std::make_unique<AuxSpaceMark>(
          base::BindRepeating(&AuxSpacePill::Open, base::Unretained(this), i)));
      mark->set_context_menu_controller(this);
      marks_.push_back(mark);
    }
    InvalidateLayout();
  }
  if (tracking_ && active != active_ && !destination_) CancelSwipe();
  active_ = active;
  UpdateMarks();
  if (destination_ && std::ranges::none_of(spaces_, [&](const auto& space) {
        return space.id == destination_->id && space.group == destination_->group;
      })) {
    destination_.reset();
  }
  // A window can return with the same active ID after a different sign-in
  // group took its place. Always reconcile the preview with this window.
  if (active_ && !tracking_ && !destination_ &&
      (changed || glide_to_ != *active_ || (!glide_.is_animating() && well_ != *active_))) {
    GlideTo(*active_);
  }
  UpdateVisibility();
  if (previewing_) SchedulePreviewPaint();
  if (changed && !marks_.empty()) SetWell(std::clamp(well_, 0., static_cast<double>(marks_.size() - 1)));
  // The top row's Space button follows the same setting (the region's layout).
  PreferredSizeChanged();
  SchedulePaint();
}

void AuxSpacePill::UpdateMarks() {
  if (!GetColorProvider() || !browser_) return;
  const SkColor ink = SidebarInk(*this, Dark(*this) ? SkColor(0xfffafafa) : SkColor(0xff0a0a0a));
  const SkColor surface = GetColorProvider()->GetColor(ui::kColorFrameActive);
  auto* manager = g_browser_process->profile_manager();
  const std::string group =
      organization::GroupOf(browser_->GetProfile()->GetOriginalProfile()->GetPath());
  for (size_t i = 0; i < marks_.size(); ++i) {
    const auto& space = spaces_[i];
    // Use the live theme color when loaded, or the cached directory color while deferred.
    Profile* owner = space.group == group
                         ? browser_->GetProfile()
                         : (manager ? manager->GetProfileByPath(
                                          organization::GroupPath(space.group))
                                    : nullptr);
    std::optional<SkColor> color =
        owner ? aux_theme::SpaceColor(owner, space.id) : space.color;
    // A Space colour too close to the sidebar's own shade reads in the ink instead.
    if (color && color_utils::GetContrastRatio(*color, surface) < 1.8f) color.reset();
    marks_[i]->Set(SpaceMarkImage(space.icon, color, ink, kMark),
                   organization::SpaceSignInTooltip(spaces_, space),
                   active_ == i);
  }
}

void AuxSpacePill::UpdateVisibility() {
  const bool show = enabled_ && !narrow_ && active_.has_value();
  if (GetVisible() == show) return;
  SetVisible(show);
  if (!show) {
    tracking_ = false;
    destination_.reset();
    previewing_ = false;
    SchedulePreviewPaint();
  }
  PreferredSizeChanged();
}

void AuxSpacePill::Open(size_t index) {
  if (!browser_ || index >= spaces_.size()) return;
  tracking_ = false;
  GlideTo(index);
  if (!opening_ && active_ == index) {
    destination_.reset();
    return;
  }
  destination_ = spaces_[index];
  // Never rebuild the tab strip under the event opening a Space.
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&AuxSpacePill::DispatchSelection, weak_.GetWeakPtr()));
}

void AuxSpacePill::DispatchSelection() {
  if (!destination_ || !browser_ || opening_) return;
  opening_ = true;
  const auto target = *destination_;
  OpenSpace(*browser_, target.group, target.id, base::BindOnce(
      [](base::WeakPtr<AuxSpacePill> pill, const organization::DirectorySpace& target,
         BrowserWindowInterface* opened) {
        if (!pill) return;
        pill->opening_ = false;
        pill->QueueRefresh();
        const bool redirected = pill->destination_ &&
            (pill->destination_->id != target.id || pill->destination_->group != target.group);
        if (opened && opened != pill->browser_.get()) {
          // A different native window took over. The outgoing compositor
          // stops ticking while hidden, and its selected Space never changes.
          // Retire all transient state now, before this window is reused.
          auto pending = std::exchange(pill->destination_, std::nullopt);
          pill->tracking_ = false;
          pill->previewing_ = false;
          pill->SchedulePreviewPaint();
          pill->glide_.Reset(1);
          pill->glide_from_ = pill->glide_to_ = pill->active_.value_or(0);
          pill->SetWell(pill->glide_to_);
          for (const auto& mark : pill->marks_) mark->ClearHover();
          // A fast reversal must start from the window that actually won.
          if (redirected) OpenSpace(*opened, pending->group, pending->id);
          return;
        }
        if (redirected) {
          pill->DispatchSelection();
          return;
        }
        pill->destination_.reset();
      }, weak_.GetWeakPtr(), target));
}

void AuxSpacePill::GlideTo(double position) {
  // Already on its way there (a click, then the Space switch it caused).
  if (glide_.is_animating() && glide_to_ == position && IsDrawn()) return;
  const double distance = std::abs(position - well_);
  glide_from_ = well_;
  glide_to_ = position;
  if (gfx::Animation::PrefersReducedMotion() || !IsDrawn() || distance < 1e-3) {
    glide_.Reset(1);
    SetWell(position);
    return;
  }
  // Longer for a longer way, but a release a hair off its Space still lands
  // softly rather than snapping.
  glide_.SetSlideDuration(
      base::Milliseconds(std::clamp(140 + 90 * std::sqrt(distance), 160.0, 320.0)));
  glide_.Reset(0);
  glide_.Show();
}

void AuxSpacePill::SetWell(double position) {
  well_ = position;
  for (size_t i = 0; i < marks_.size(); ++i) {
    const double near = std::max(0.0, 1.0 - std::abs(static_cast<double>(i) - position));
    marks_[i]->SetEmphasis(static_cast<float>(near));
  }
  SchedulePaint();
  if (previewing_) SchedulePreviewPaint();
}

bool AuxSpacePill::CanSwipe() const {
  return IsDrawn() && active_ && spaces_.size() > 1;
}

void AuxSpacePill::BeginSwipe() {
  tracking_ = true;
  const int last = static_cast<int>(spaces_.size()) - 1;
  swipe_origin_ = SpaceSwipeOrigin(well_, last);
  start_ = std::clamp<int>(std::lround(well_), 0, last);
  glide_from_ = glide_to_ = well_;
  glide_.Reset(1);
  detent_ = std::lround(well_);
  // One position drives both the marks and the background. Keep it live
  // through release, including while an isolated Space is being presented.
  previewing_ = !gfx::Animation::PrefersReducedMotion();
}

void AuxSpacePill::MoveSwipe(double travel) {
  if (!tracking_ || !CanSwipe()) return;
  const int last = static_cast<int>(spaces_.size()) - 1;
  const double position = SpaceSwipePosition(swipe_origin_, travel, last);
  const int notch = std::clamp<int>(std::lround(position), 0, last);
  if (notch != detent_) {
    detent_ = notch;
    PerformHaptic(Haptic::kAlignment);
  }
  SetWell(position);
}

void AuxSpacePill::EndSwipe(double travel, double speed) {
  if (!tracking_ || !CanSwipe()) return;
  const int target = SpaceSwipeTarget(start_, swipe_origin_ + travel - start_,
                                      speed, static_cast<int>(spaces_.size()) - 1);
  if (target != detent_) PerformHaptic(Haptic::kAlignment);
  Open(target);
}

void AuxSpacePill::CancelSwipe() {
  if (!tracking_) return;
  tracking_ = false;
  if (active_) GlideTo(*active_);
}

void AuxSpacePill::StepBy(int direction) {
  if (!CanSwipe()) return;
  const int from = destination_ ? std::lround(glide_to_) : *active_;
  const int target = std::clamp(from + direction, 0, static_cast<int>(spaces_.size()) - 1);
  if (from != target) PerformHaptic(Haptic::kAlignment);
  Open(target);
}

gfx::Rect AuxSpacePill::Card() const {
  const int gutter = frame_metrics::Gutter();
  return gfx::Rect(gutter, 0, std::max(0, width() - 2 * gutter), std::max(0, height() - gutter));
}

int AuxSpacePill::Cell() const {
  const int count = static_cast<int>(marks_.size());
  const int room = Card().width() - 2 * kInset;
  return count ? std::max(1, std::min(kCell, room / count)) : kCell;
}

int AuxSpacePill::Gap() const {
  const int count = static_cast<int>(marks_.size());
  if (count < 2) return 0;
  const int room = Card().width() - 2 * kInset;
  return std::clamp((room - count * Cell()) / (count - 1), 0, kGap);
}

int AuxSpacePill::MarksX() const {
  const int count = static_cast<int>(marks_.size());
  const int row = count * Cell() + std::max(0, count - 1) * Gap();
  const gfx::Rect card = Card();
  return card.x() + (card.width() - row) / 2;
}

int AuxSpacePill::MarksY() const {
  return Card().bottom() - kRow + (kRow - Cell()) / 2;
}

gfx::Size AuxSpacePill::CalculatePreferredSize(const views::SizeBounds&) const {
  // Names use native tooltips, keeping the layout fixed during a gesture.
  return gfx::Size(0, kRow + frame_metrics::Gutter());
}

void AuxSpacePill::Layout(PassKey) {
  const int cell = Cell(), gap = Gap(), x = MarksX(), y = MarksY();
  for (size_t i = 0; i < marks_.size(); ++i) {
    marks_[i]->SetBounds(x + static_cast<int>(i) * (cell + gap), y, cell, cell);
    marks_[i]->SetRadius(WellRadius(cell));
  }
}

void AuxSpacePill::SchedulePreviewPaint() {
  if (!tracking_ && !destination_ && active_ && well_ == *active_)
    previewing_ = false;
  if (parent()) parent()->SchedulePaint();
}

void AuxSpacePill::PaintPreview(gfx::Canvas* canvas) const {
  if (!previewing_ || !GetVisible() || !parent() || !browser_ || !active_ ||
      *active_ >= spaces_.size()) {
    return;
  }
  auto* view = BrowserView::GetBrowserViewForBrowser(browser_.get());
  auto* manager = g_browser_process->profile_manager();
  if (!view || !manager) return;
  const auto [base, overlay, opacity] =
      SpaceSwipePreview(well_, *active_, static_cast<int>(spaces_.size()) - 1);
  const auto paint = [&](size_t index, SkAlpha alpha) {
    // A deferred profile may have finished loading since the last gesture.
    // Only use live groups without starting a load from paint.
    const auto& space = spaces_[index];
    if (auto* profile = manager->GetProfileByPath(organization::GroupPath(space.group))) {
      ThemedBackground::PaintAuxSpacePreview(canvas, parent(), view, profile, space.id, alpha);
    }
  };
  if (base != static_cast<int>(*active_)) paint(base, SK_AlphaOPAQUE);
  if (opacity > 0) paint(overlay, static_cast<SkAlpha>(std::lround(255 * opacity)));
}

void AuxSpacePill::OnThemeChanged() {
  views::View::OnThemeChanged();
  UpdateMarks();
  SchedulePaint();
}

void AuxSpacePill::AddedToWidget() {
  views::View::AddedToWidget();
  QueueRefresh();
}

void AuxSpacePill::AnimationProgressed(const gfx::Animation* animation) {
  if (animation == &glide_) {
    SetWell(gfx::Tween::DoubleValueBetween(glide_.GetCurrentValue(), glide_from_, glide_to_));
  }
}

void AuxSpacePill::AnimationEnded(const gfx::Animation* animation) {
  AnimationProgressed(animation);
}

void AuxSpacePill::ShowContextMenuForViewImpl(views::View* source,
                                              const gfx::Point& point,
                                              ui::mojom::MenuSourceType source_type) {
  if (!browser_) return;
  const std::string group =
      organization::GroupOf(browser_->GetProfile()->GetOriginalProfile()->GetPath());
  for (size_t i = 0; i < marks_.size(); ++i) {
    if (marks_[i].get() != source || spaces_[i].group != group) continue;
    menu_ = std::make_unique<AuxSpaceMenu>(*browser_, *source, spaces_[i].id);
    menu_->RunAt(point, source_type);
    return;
  }
}

BEGIN_METADATA(AuxSpacePill)
END_METADATA

}  // namespace aux
