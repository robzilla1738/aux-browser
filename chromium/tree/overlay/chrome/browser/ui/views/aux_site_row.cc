// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/aux_site_row.h"

#include <algorithm>
#include <utility>

#include "base/functional/bind.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/menu_source_utils.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/compositor/layer.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/controls/button/toggle_button.h"
#include "ui/views/controls/focus_ring.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/menu/menu_runner.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

#include "chrome/browser/ui/views/frame/aux_site_row_icons.inc"

constexpr int kTrailingIcon = 14;
// A long translated value gives way before the row's name does.
constexpr int kMaxValueWidth = 120;

int GroupRadius() {
  return std::min(frame_metrics::ControlRadius(), kSiteRowHeight / 2 + kSiteGroupInset);
}

std::unique_ptr<views::Label> RowLabel(const std::u16string& text) {
  auto label = std::make_unique<views::Label>(text);
  label->SetAutoColorReadabilityEnabled(false);
  label->SetSubpixelRenderingEnabled(false);
  label->SetElideBehavior(gfx::ELIDE_TAIL);
  return label;
}

}  // namespace

int SiteRowRadius() {
  return GroupRadius() - kSiteGroupInset;
}

void PaintSiteRow(const views::Button& row, gfx::Canvas* canvas) {
  if (row.GetState() == views::Button::STATE_NORMAL || !row.GetColorProvider()) return;
  const PopupSurface surface = GetPopupSurface(row);
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  flags.setColor(row.GetState() == views::Button::STATE_PRESSED ? surface.row_pressed
                                                                : surface.row);
  canvas->DrawRoundRect(gfx::RectF(row.GetLocalBounds()), SiteRowRadius(), flags);
}

SiteRowGroup::SiteRowGroup() {
  SetLayoutManager(std::make_unique<views::BoxLayout>(views::BoxLayout::Orientation::kVertical,
                                                      gfx::Insets(kSiteGroupInset)));
}
SiteRowGroup::~SiteRowGroup() = default;

void SiteRowGroup::OnPaintBackground(gfx::Canvas* canvas) {
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  flags.setColor(SkColorSetA(GetPopupSurface(*this).row, kPopupFieldFill));
  canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), GroupRadius(), flags);
}
BEGIN_METADATA(SiteRowGroup)
END_METADATA

SiteRow::SiteRow(PressedCallback pressed,
                 const gfx::VectorIcon* icon,
                 const std::u16string& title,
                 Trailing trailing)
    : views::Button(std::move(pressed)), glyph_(icon), trailing_(trailing) {
  SetFocusBehavior(FocusBehavior::ALWAYS);
  auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal,
      gfx::Insets::TLBR(0, kSiteRowInset, 0, kSiteRowTrailing), kSiteRowGap));
  layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
  icon_ = AddChildView(std::make_unique<views::ImageView>());
  icon_->SetPreferredSize(gfx::Size(kSiteRowIcon, kSiteRowIcon));
  title_ = AddChildView(RowLabel(title));
  title_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  layout->SetFlexForView(title_, 1);
  value_ = AddChildView(RowLabel(std::u16string()));
  value_->SetHorizontalAlignment(gfx::ALIGN_RIGHT);
  value_->SetMaximumWidthSingleLine(kMaxValueWidth);
  value_->SetVisible(false);
  if (trailing != Trailing::kNone) {
    trailing_icon_ = AddChildView(std::make_unique<views::ImageView>());
    trailing_icon_->SetPreferredSize(gfx::Size(kTrailingIcon, kTrailingIcon));
  }
  for (views::View* child : children()) child->SetCanProcessEventsWithinSubtree(false);
  if (trailing == Trailing::kMenu) {
    GetViewAccessibility().SetRole(ax::mojom::Role::kPopUpButton);
    GetViewAccessibility().SetHasPopup(ax::mojom::HasPopup::kMenu);
  }
  name_ = title;
  UpdateName();
  SetPreferredSize(gfx::Size(0, kSiteRowHeight));
  views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(), SiteRowRadius());
  views::FocusRing::Install(this);
}
SiteRow::~SiteRow() = default;

void SiteRow::SetIcon(const gfx::VectorIcon& icon) {
  glyph_ = &icon;
  UpdateColors();
}
void SiteRow::SetImage(const ui::ImageModel& image) {
  glyph_ = nullptr;
  icon_->SetImage(image);
}
void SiteRow::SetTitle(const std::u16string& title) {
  title_->SetText(title);
  name_ = title;
  UpdateName();
}
void SiteRow::SetValue(const std::u16string& value) {
  value_->SetText(value);
  value_->SetVisible(!value.empty());
  UpdateName();
}
void SiteRow::SetFullName(const std::u16string& name) {
  name_ = name;
  UpdateName();
  ShortcutTip::Install(*this, name);
}
// A popup button has a value of its own; any other row's is part of its name.
void SiteRow::UpdateName() {
  const std::u16string value(value_->GetText());
  if (trailing_ == Trailing::kMenu) {
    GetViewAccessibility().SetName(name_);
    GetViewAccessibility().SetValue(value);
  } else {
    GetViewAccessibility().SetName(value.empty() ? name_ : name_ + u", " + value);
  }
}
void SiteRow::SetExpanded(bool expanded) {
  expanded_ = expanded;
  if (expanded) {
    GetViewAccessibility().SetIsExpanded();
  } else {
    GetViewAccessibility().SetIsCollapsed();
  }
  UpdateColors();
}
void SiteRow::SetDimmed(bool dimmed) {
  dimmed_ = dimmed;
  UpdateColors();
}
std::u16string SiteRow::title() const {
  return std::u16string(title_->GetText());
}
std::u16string SiteRow::value() const {
  return std::u16string(value_->GetText());
}

void SiteRow::RunMenu(ui::MenuModel* model, const ui::Event& event) {
  runner_ = std::make_unique<views::MenuRunner>(model, views::MenuRunner::HAS_MNEMONICS);
  runner_->RunMenuAt(GetWidget(), nullptr, GetBoundsInScreen(),
                     views::MenuAnchorPosition::kTopRight,
                     ui::GetMenuSourceTypeForEvent(event));
}

void SiteRow::OnThemeChanged() {
  views::Button::OnThemeChanged();
  UpdateColors();
}

void SiteRow::UpdateColors() {
  if (!GetColorProvider()) return;
  const SkColor ink =
      SidebarInk(*this, GetColorProvider()->GetColor(ui::kColorLabelForeground));
  if (glyph_)
    icon_->SetImage(ui::ImageModel::FromVectorIcon(
        *glyph_, SkColorSetA(ink, dimmed_ ? 0x73 : 0xb8), kSiteRowIcon));
  title_->SetEnabledColor(SkColorSetA(ink, dimmed_ ? 0xb8 : 0xff));
  value_->SetEnabledColor(SkColorSetA(ink, 0xb8));
  if (!trailing_icon_) return;
  const gfx::VectorIcon& trailing =
      trailing_ == Trailing::kMore                ? kSiteRowMoreIcon
      : trailing_ == Trailing::kMenu || expanded_ ? kSiteRowMenuIcon
                                                  : kSiteRowDisclosureIcon;
  trailing_icon_->SetImage(
      ui::ImageModel::FromVectorIcon(trailing, SkColorSetA(ink, 0x99), kTrailingIcon));
}

void SiteRow::StateChanged(ButtonState) {
  SchedulePaint();
}
void SiteRow::OnPaintBackground(gfx::Canvas* canvas) {
  PaintSiteRow(*this, canvas);
}
BEGIN_METADATA(SiteRow)
END_METADATA

SiteChoiceRow::SiteChoiceRow(const gfx::VectorIcon& icon,
                             const std::u16string& title,
                             std::vector<std::u16string> choices,
                             size_t current,
                             ChosenCallback chosen)
    : SiteRow(base::BindRepeating(&SiteChoiceRow::ShowMenu, base::Unretained(this)),
              &icon,
              title,
              Trailing::kMenu),
      choices_(std::move(choices)),
      current_(current),
      chosen_(std::move(chosen)) {
  for (size_t i = 0; i < choices_.size(); ++i)
    model_.AddCheckItem(static_cast<int>(i), choices_[i]);
  SetValue(choices_[current_]);
}
SiteChoiceRow::~SiteChoiceRow() = default;

void SiteChoiceRow::Choose(size_t choice) {
  current_ = choice;
  SetValue(choices_[choice]);
  chosen_.Run(choice);
}
void SiteChoiceRow::ShowMenu(const ui::Event& event) {
  RunMenu(&model_, event);
}
bool SiteChoiceRow::IsCommandIdChecked(int command) const {
  return static_cast<size_t>(command) == current_;
}
void SiteChoiceRow::ExecuteCommand(int command, int) {
  Choose(static_cast<size_t>(command));
}
BEGIN_METADATA(SiteChoiceRow)
END_METADATA

SiteSwitchRow::SiteSwitchRow(const gfx::VectorIcon& icon,
                             const std::u16string& title,
                             bool on,
                             SwitchedCallback switched)
    : SiteRow(base::BindRepeating(&SiteSwitchRow::Turn, base::Unretained(this)), &icon, title),
      switched_(std::move(switched)) {
  // Only the switch's picture: the row is the control, so it takes the
  // press, the focus and the name.
  switch_ = AddChildView(std::make_unique<views::ToggleButton>());
  switch_->SetFocusBehavior(FocusBehavior::NEVER);
  switch_->SetCanProcessEventsWithinSubtree(false);
  switch_->GetViewAccessibility().SetIsIgnored(true);
  switch_->GetViewAccessibility().SetName(title);
  switch_->SetIsOn(on);
  GetViewAccessibility().SetRole(ax::mojom::Role::kSwitch);
  UpdateChecked();
}
SiteSwitchRow::~SiteSwitchRow() = default;

bool SiteSwitchRow::GetIsOn() const {
  return switch_->GetIsOn();
}
void SiteSwitchRow::Turn() {
  switch_->AnimateIsOn(!switch_->GetIsOn());
  UpdateChecked();
  switched_.Run(switch_->GetIsOn());
}
void SiteSwitchRow::UpdateChecked() {
  GetViewAccessibility().SetCheckedState(GetIsOn() ? ax::mojom::CheckedState::kTrue
                                                   : ax::mojom::CheckedState::kFalse);
}
BEGIN_METADATA(SiteSwitchRow)
END_METADATA

SiteReveal::SiteReveal(std::unique_ptr<views::View> content,
                       bool shown,
                       base::RepeatingClosure resized)
    : shown_(shown), resized_(std::move(resized)) {
  content_ = AddChildView(std::move(content));
  content_->SetVisible(shown);
  animation_.SetDuration(kSiteReveal);
}
SiteReveal::~SiteReveal() = default;

void SiteReveal::SetShown(bool shown) {
  if (shown_ == shown) return;
  shown_ = shown;
  // Out of the way at the end when it closes.
  if (shown) content_->SetVisible(true);
  Refresh();
}

void SiteReveal::Refresh() {
  const int target = TargetHeight(width());
  if (animation_.is_animating() && target == target_) return;
  const int from = height();
  target_ = target;
  const bool smooth = from != target && GetWidget() && GetWidget()->IsVisible() &&
                      gfx::Animation::ShouldRenderRichAnimation() &&
                      !gfx::Animation::PrefersReducedMotion();
  if (!smooth) {
    animation_.Stop();
    Finish();
    return;
  }
  from_ = from;
  if (!layer()) {
    // Its content's own layers, as a field's caret, stay inside too.
    SetPaintToLayer();
    layer()->SetFillsBoundsOpaquely(false);
    layer()->SetMasksToBounds(true);
  }
  animation_.Stop();
  animation_.Start();
}

int SiteReveal::TargetHeight(int width) const {
  return shown_ ? content_->GetHeightForWidth(width) : 0;
}
void SiteReveal::Step() {
  PreferredSizeChanged();
  if (resized_) resized_.Run();
}
void SiteReveal::Finish() {
  content_->SetVisible(shown_);
  if (layer()) DestroyLayer();
  Step();
}

gfx::Size SiteReveal::CalculatePreferredSize(const views::SizeBounds& available_size) const {
  const int width = available_size.width().is_bounded()
                        ? available_size.width().value()
                        : content_->GetPreferredSize({}).width();
  const int target = TargetHeight(width);
  return gfx::Size(
      width, animation_.is_animating()
                 ? gfx::Tween::IntValueBetween(
                       gfx::Tween::CalculateValue(gfx::Tween::FAST_OUT_SLOW_IN,
                                                  animation_.GetCurrentValue()),
                       from_, target)
                 : target);
}
void SiteReveal::Layout(PassKey) {
  // Its full height at once, so nothing in it moves as it opens.
  content_->SetBounds(0, 0, width(), content_->GetHeightForWidth(width()));
}
void SiteReveal::ChildPreferredSizeChanged(views::View*) {
  if (content_) Refresh();
}
void SiteReveal::AnimationProgressed(const gfx::Animation*) {
  Step();
}
void SiteReveal::AnimationEnded(const gfx::Animation*) {
  Finish();
}
BEGIN_METADATA(SiteReveal)
END_METADATA

}  // namespace aux
