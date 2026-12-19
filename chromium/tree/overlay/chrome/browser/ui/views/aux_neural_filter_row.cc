// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/aux_neural_filter_row.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/callback_list.h"
#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/i18n/number_formatting.h"
#include "base/memory/raw_ptr.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/aux/aux_neural_filter.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_capsule.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/grit/generated_resources.h"
#include "components/sessions/content/session_tab_helper.h"
#include "components/vector_icons/vector_icons.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/web_contents.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/menu_source_utils.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/events/event.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/animation/ink_drop.h"
#include "ui/views/border.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/button/checkbox.h"
#include "ui/views/controls/button/image_button.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/focus_ring.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/menu/menu_runner.h"
#include "ui/views/controls/textfield/textfield.h"
#include "ui/views/controls/textfield/textfield_controller.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/layout/flex_layout.h"
#include "ui/views/layout/flex_layout_types.h"
#include "ui/views/style/typography.h"
#include "ui/views/view.h"
#include "ui/views/view_class_properties.h"
#include "url/gurl.h"

namespace aux {
namespace {

// Two-column grid across the Site Panel's 234px content width:
//   x = 10: header icon, 16px checkbox glyph, input text, scope text, footer text
//   x = 34: header label, rule label (10 + 16 + 8)
//   trailing: × button (24px wide, 5px right inset -> center at 217 = header chevron center);
//             Add button flush to 234.
constexpr int kHeaderHeight = 34;
constexpr int kBodyRowHeight = 28;
constexpr int kLeadingInset = 10;
constexpr int kIconSize = 16;
constexpr int kIconLabelGap = 8;
constexpr int kChevronSize = 14;
constexpr int kRemoveButtonSize = 24;
constexpr int kRemoveTrailingInset = 5;
constexpr int kRemoveIconSize = 12;
constexpr int kGap = 6;
constexpr SkAlpha kQuietHot = 0x24;
constexpr SkAlpha kPrimaryHot = 0xe0;
constexpr base::TimeDelta kSubmitTimeout = base::Seconds(8);

constexpr int kScopeCommandThisSpace = 1;
constexpr int kScopeCommandAllSpaces = 2;

int HeaderCorner() {
  return std::min(frame_metrics::ControlRadius(), kHeaderHeight / 2);
}

int BodyCorner() {
  return std::min(frame_metrics::ControlRadius(), kBodyRowHeight / 2);
}

int RemoveCorner() {
  return std::min(frame_metrics::ControlRadius(), kRemoveButtonSize / 2);
}

// Lucide list-filter (ISC, vendor/aux-icons/LUCIDE-LICENSE.txt) on 24-unit grid
// at Aux's 1.75 stroke: three centered filter bars, distinct from the shield.
constexpr gfx::PathElement kAuxListFilterIconPath[] = {
    gfx::CANVAS_DIMENSIONS, 24.0f,
    gfx::STROKE, 1.75f,
    gfx::MOVE_TO, 3.0f, 6.0f,
    gfx::H_LINE_TO, 21.0f,
    gfx::MOVE_TO, 7.0f, 12.0f,
    gfx::H_LINE_TO, 17.0f,
    gfx::MOVE_TO, 10.0f, 18.0f,
    gfx::H_LINE_TO, 14.0f,
};
const gfx::VectorIconRep kAuxListFilterIconReps[] = {{kAuxListFilterIconPath}};
const gfx::VectorIcon kAuxListFilterIcon(kAuxListFilterIconReps,
                                         1,
                                         "kAuxListFilterIcon");

SkColor Ink(const views::View& view) {
  return SidebarInk(
      view, view.GetColorProvider()->GetColor(ui::kColorLabelForeground));
}

void PaintRowWell(const views::Button& row, gfx::Canvas* canvas) {
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  const PopupSurface surface = GetPopupSurface(row);
  flags.setColor(row.GetState() == views::Button::STATE_NORMAL
                     ? SkColorSetA(surface.row, 0x14)
                     : surface.row_pressed);
  canvas->DrawRoundRect(gfx::RectF(row.GetLocalBounds()), HeaderCorner(),
                        flags);
}

std::u16string LookupSpaceName(const std::string& space_id) {
  if (!space_id.empty()) {
    for (const auto& space : organization::ReadSpaceDirectory()) {
      if (space.id == space_id && !space.name.empty()) {
        return base::UTF8ToUTF16(space.name);
      }
    }
  }
  return l10n_util::GetStringUTF16(IDS_AUX_SITE_NEURAL_FILTER_THIS_SPACE);
}

// Glass-adapted text input matching aux_bookmark_bubble.cc's NameField:
// no stock outline, translucent kPopupFieldFill / kPopupFieldFocused well,
// Space-accent inner focus ring, text aligned on x = 10.
class FilterInputField final : public views::Textfield {
  METADATA_HEADER(FilterInputField, views::Textfield)

 public:
  FilterInputField() {
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, kLeadingInset)));
    StyleAuxFocusRing(this, /*inside=*/true, &BodyCorner);
    SetBackgroundEnabled(false);
    SetTextColorId(ui::kColorMenuItemForeground);
    SetPlaceholderTextColorId(ui::kColorMenuItemForegroundSecondary);
    SetPreferredSize(gfx::Size(0, kBodyRowHeight));
  }

 private:
  void OnPaintBackground(gfx::Canvas* canvas) override {
    if (!GetColorProvider()) {
      return;
    }
    PaintPopupField(canvas, *this, BodyCorner(), HasFocus());
  }

  void OnFocus() override {
    views::Textfield::OnFocus();
    SchedulePaint();
  }

  void OnBlur() override {
    views::Textfield::OnBlur();
    SchedulePaint();
  }
};
BEGIN_METADATA(FilterInputField)
END_METADATA

// Scope dropdown button styled after aux_bookmark_bubble.cc's FolderSelect:
// translucent well, text on x = 10, trailing chevron, native menu for
// choosing between the active Space and All Spaces.
class ScopeSelectButton final : public views::Button,
                                public ui::SimpleMenuModel::Delegate {
  METADATA_HEADER(ScopeSelectButton, views::Button)

 public:
  using ScopeChangedCallback = base::RepeatingCallback<void(bool is_global)>;

  ScopeSelectButton(std::u16string space_name,
                    bool is_global,
                    ScopeChangedCallback on_change)
      : views::Button(base::BindRepeating(&ScopeSelectButton::ShowMenu,
                                          base::Unretained(this))),
        space_name_(std::move(space_name)),
        is_global_(is_global),
        on_change_(std::move(on_change)) {
    SetFocusBehavior(FocusBehavior::ALWAYS);
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal,
        gfx::Insets::TLBR(0, kLeadingInset, 0, 8), 4));
    layout->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);
    label_ = AddChildView(std::make_unique<views::Label>(CurrentLabel()));
    label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    label_->SetElideBehavior(gfx::ELIDE_TAIL);
    label_->SetFontList(label_->font_list().DeriveWithSizeDelta(-1));
    label_->SetAutoColorReadabilityEnabled(false);
    label_->SetSubpixelRenderingEnabled(false);
    layout->SetFlexForView(label_, 1);
    chevron_ = AddChildView(std::make_unique<views::ImageView>());
    for (views::View* child : children()) {
      child->SetCanProcessEventsWithinSubtree(false);
    }
    StyleAuxFocusRing(this, /*inside=*/false, &BodyCorner);
    UpdateAccessibleName();
  }

  ~ScopeSelectButton() override { menu_runner_.reset(); }

  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override {
    gfx::Size size = views::Button::CalculatePreferredSize(available_size);
    return gfx::Size(std::min(size.width(), 160), kBodyRowHeight);
  }

  gfx::Size GetMaximumSize() const override {
    return gfx::Size(160, kBodyRowHeight);
  }

 private:
  std::u16string CurrentLabel() const {
    return is_global_
               ? l10n_util::GetStringUTF16(IDS_AUX_SITE_NEURAL_FILTER_ALL_SPACES)
               : space_name_;
  }

  void UpdateAccessibleName() {
    GetViewAccessibility().SetName(CurrentLabel());
    SetTooltipText(CurrentLabel());
  }

  void ShowMenu(const ui::Event& event) {
    menu_model_ = std::make_unique<ui::SimpleMenuModel>(this);
    menu_model_->AddCheckItem(kScopeCommandThisSpace, space_name_);
    menu_model_->AddCheckItem(
        kScopeCommandAllSpaces,
        l10n_util::GetStringUTF16(IDS_AUX_SITE_NEURAL_FILTER_ALL_SPACES));
    menu_runner_ = std::make_unique<views::MenuRunner>(
        menu_model_.get(), views::MenuRunner::COMBOBOX);
    menu_runner_->RunMenuAt(GetWidget(), nullptr, GetBoundsInScreen(),
                            views::MenuAnchorPosition::kTopLeft,
                            ui::GetMenuSourceTypeForEvent(event));
    SchedulePaint();
  }

  // ui::SimpleMenuModel::Delegate:
  bool IsCommandIdChecked(int command_id) const override {
    return (command_id == kScopeCommandAllSpaces) == is_global_;
  }
  bool IsCommandIdEnabled(int) const override { return true; }
  void ExecuteCommand(int command_id, int) override {
    const bool next_global = command_id == kScopeCommandAllSpaces;
    if (next_global == is_global_) {
      return;
    }
    is_global_ = next_global;
    label_->SetText(CurrentLabel());
    UpdateAccessibleName();
    if (on_change_) {
      on_change_.Run(is_global_);
    }
    PreferredSizeChanged();
    SchedulePaint();
  }
  void MenuClosed(ui::SimpleMenuModel*) override { SchedulePaint(); }

  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    UpdateColors();
  }

  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    SchedulePaint();
  }

  void UpdateColors() {
    if (!GetColorProvider()) {
      return;
    }
    const SkColor ink = Ink(*this);
    label_->SetEnabledColor(ink);
    chevron_->SetImage(ui::ImageModel::FromVectorIcon(
        vector_icons::kKeyboardArrowDownIcon, SkColorSetA(ink, 0x99),
        kChevronSize));
  }

  void OnPaintBackground(gfx::Canvas* canvas) override {
    if (!GetColorProvider()) {
      return;
    }
    const bool hot = GetState() == STATE_HOVERED ||
                     GetState() == STATE_PRESSED ||
                     (menu_runner_ && menu_runner_->IsRunning());
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(SkColorSetA(GetPopupSurface(*this).text,
                               hot ? kQuietHot : kPopupFieldFill));
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), BodyCorner(), flags);
  }

  std::u16string space_name_;
  bool is_global_ = false;
  ScopeChangedCallback on_change_;
  raw_ptr<views::Label> label_ = nullptr;
  raw_ptr<views::ImageView> chevron_ = nullptr;
  std::unique_ptr<ui::SimpleMenuModel> menu_model_;
  std::unique_ptr<views::MenuRunner> menu_runner_;
};
BEGIN_METADATA(ScopeSelectButton)
END_METADATA

// Primary Add button modeled on aux_bookmark_bubble.cc's PaneButton(primary):
// - Disabled: NO fill, ink 0x66 text (calm, never muddy next to scope well).
// - Enabled: solid ink fill (0xe0 hot) with max-contrast text.
class AddRuleButton final : public views::LabelButton {
  METADATA_HEADER(AddRuleButton, views::LabelButton)

 public:
  AddRuleButton(PressedCallback callback, const std::u16string& text)
      : views::LabelButton(std::move(callback), text) {
    SetFocusBehavior(FocusBehavior::ALWAYS);
    SetAppearDisabledInInactiveWidget(false);
    SetHorizontalAlignment(gfx::ALIGN_CENTER);
    SetMinSize(gfx::Size(0, kBodyRowHeight));
    SetMaxSize(gfx::Size(0, kBodyRowHeight));
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, 12)));
    label()->SetFontList(label()->font_list().DeriveWithSizeDelta(-1));
    label()->SetAutoColorReadabilityEnabled(false);
    label()->SetSubpixelRenderingEnabled(false);
    StyleAuxFocusRing(this, /*inside=*/false, &BodyCorner);
  }

 private:
  void OnThemeChanged() override {
    views::LabelButton::OnThemeChanged();
    UpdateColors();
  }

  void StateChanged(ButtonState old_state) override {
    views::LabelButton::StateChanged(old_state);
    UpdateColors();
    SchedulePaint();
  }

  void UpdateColors() {
    if (!GetColorProvider()) {
      return;
    }
    const SkColor ink = SkColorSetA(GetPopupSurface(*this).text, SK_AlphaOPAQUE);
    SetEnabledTextColors(color_utils::GetColorWithMaxContrast(ink));
    SetTextColor(STATE_DISABLED, SkColorSetA(ink, 0x66));
  }

  void OnPaintBackground(gfx::Canvas* canvas) override {
    if (!GetColorProvider() || GetState() == STATE_DISABLED) {
      return;
    }
    const SkColor ink = SkColorSetA(GetPopupSurface(*this).text, SK_AlphaOPAQUE);
    const bool hot = GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(hot ? SkColorSetA(ink, kPrimaryHot) : ink);
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), BodyCorner(), flags);
  }
};
BEGIN_METADATA(AddRuleButton)
END_METADATA

// Quiet footer row ("Manage in Settings" / "Turn on in Settings" /
// "Filtering unavailable"): no hairline, no chevron, text aligned on x = 10,
// ink 0x99 rising to 0xe6 on hover + subtle row well.
class SettingsLinkButton final : public views::LabelButton {
  METADATA_HEADER(SettingsLinkButton, views::LabelButton)

 public:
  SettingsLinkButton(PressedCallback callback, const std::u16string& text)
      : views::LabelButton(std::move(callback), text) {
    SetFocusBehavior(FocusBehavior::ALWAYS);
    SetAppearDisabledInInactiveWidget(false);
    SetHorizontalAlignment(gfx::ALIGN_LEFT);
    SetMinSize(gfx::Size(0, kBodyRowHeight));
    SetMaxSize(gfx::Size(0, kBodyRowHeight));
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, kLeadingInset)));
    label()->SetFontList(label()->font_list().DeriveWithSizeDelta(-1));
    label()->SetAutoColorReadabilityEnabled(false);
    label()->SetSubpixelRenderingEnabled(false);
    StyleAuxFocusRing(this, /*inside=*/false, &BodyCorner);
  }

 private:
  void OnThemeChanged() override {
    views::LabelButton::OnThemeChanged();
    UpdateColors();
  }

  void StateChanged(ButtonState old_state) override {
    views::LabelButton::StateChanged(old_state);
    UpdateColors();
    SchedulePaint();
  }

  void UpdateColors() {
    if (!GetColorProvider()) {
      return;
    }
    const SkColor ink = Ink(*this);
    const bool hot = GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;
    const SkColor fg = SkColorSetA(ink, hot ? 0xe6 : 0x99);
    SetEnabledTextColors(fg);
    SetTextColor(STATE_DISABLED, SkColorSetA(ink, 0x66));
  }

  void OnPaintBackground(gfx::Canvas* canvas) override {
    if (!GetColorProvider() || GetState() == STATE_NORMAL) {
      return;
    }
    const PopupSurface surface = GetPopupSurface(*this);
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(GetState() == STATE_PRESSED ? surface.row_pressed
                                               : surface.row);
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), BodyCorner(), flags);
  }
};
BEGIN_METADATA(SettingsLinkButton)
END_METADATA

// Header button matching FooterRow / LiveFolderRow in aux_site_panel.cc:
// 34px tall, faint well at rest, icon at x = 10, label at x = 34, chevron on
// trailing edge (center x = 217), sibling FocusRing::Install.
class FilterHeaderButton final : public views::Button {
  METADATA_HEADER(FilterHeaderButton, views::Button)

 public:
  explicit FilterHeaderButton(PressedCallback pressed)
      : views::Button(std::move(pressed)) {
    SetFocusBehavior(FocusBehavior::ALWAYS);
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal,
        gfx::Insets::VH(0, kLeadingInset), kIconLabelGap));
    layout->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);
    icon_ = AddChildView(std::make_unique<views::ImageView>());
    label_ = AddChildView(std::make_unique<views::Label>());
    label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    label_->SetAutoColorReadabilityEnabled(false);
    label_->SetSubpixelRenderingEnabled(false);
    layout->SetFlexForView(label_, 1);
    chevron_ = AddChildView(std::make_unique<views::ImageView>());
    for (views::View* child : children()) {
      child->SetCanProcessEventsWithinSubtree(false);
    }
    SetPreferredSize(gfx::Size(0, kHeaderHeight));
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(),
                                                  HeaderCorner());
    views::FocusRing::Install(this);
  }

  void UpdateSummary(bool enabled, int muted_count, bool expanded) {
    expanded_ = expanded;
    enabled_ = enabled;
    const std::u16string title =
        !enabled
            ? l10n_util::GetStringUTF16(IDS_AUX_SITE_NEURAL_FILTER_OFF)
            : muted_count > 0
                  ? l10n_util::GetStringFUTF16(
                        IDS_AUX_SITE_NEURAL_FILTER_MUTED,
                        base::FormatNumber(muted_count))
                  : l10n_util::GetStringUTF16(IDS_AUX_SITE_NEURAL_FILTER);
    label_->SetText(title);
    GetViewAccessibility().SetName(title);
    if (expanded_) {
      GetViewAccessibility().SetIsExpanded();
    } else {
      GetViewAccessibility().SetIsCollapsed();
    }
    UpdateIcons();
  }

 private:
  void UpdateIcons() {
    if (!GetColorProvider()) {
      return;
    }
    const SkColor ink = Ink(*this);
    label_->SetEnabledColor(SkColorSetA(ink, enabled_ ? 0xff : 0xb8));
    icon_->SetImage(ui::ImageModel::FromVectorIcon(
        kAuxListFilterIcon, SkColorSetA(ink, enabled_ ? 0xb8 : 0x73),
        kIconSize));
    chevron_->SetImage(ui::ImageModel::FromVectorIcon(
        expanded_ ? vector_icons::kKeyboardArrowDownIcon
                  : vector_icons::kKeyboardArrowRightFlippableIcon,
        SkColorSetA(ink, 0x99), kChevronSize));
  }

  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    UpdateIcons();
  }

  void StateChanged(ButtonState) override { SchedulePaint(); }
  void OnPaintBackground(gfx::Canvas* canvas) override {
    if (!GetColorProvider()) {
      return;
    }
    PaintRowWell(*this, canvas);
  }

  raw_ptr<views::ImageView> icon_ = nullptr;
  raw_ptr<views::Label> label_ = nullptr;
  raw_ptr<views::ImageView> chevron_ = nullptr;
  bool expanded_ = false;
  bool enabled_ = true;
};
BEGIN_METADATA(FilterHeaderButton)
END_METADATA

// Restyled views::Checkbox preserving full Checkbox role, Space-key toggle,
// and whole-label click target:
// - 16px monochrome ink glyph at x = 10; label at x = 34 (10 + 16 + 8)
// - Checked: solid ink box + max-contrast checkmark; unchecked: ink 0x66 outline
// - Owns its own hover well (separate from trailing × button so only one well lights)
class RuleCheckbox final : public views::Checkbox {
  METADATA_HEADER(RuleCheckbox, views::Checkbox)

 public:
  RuleCheckbox(const std::u16string& label_text,
               const std::u16string& raw_tooltip,
               PressedCallback callback,
               bool rule_enabled,
               bool filter_enabled)
      : views::Checkbox(label_text, std::move(callback)),
        rule_enabled_(rule_enabled),
        filter_enabled_(filter_enabled) {
    SetChecked(rule_enabled);
    SetFocusBehavior(FocusBehavior::ALWAYS);
    SetAppearDisabledInInactiveWidget(false);
    SetHorizontalAlignment(gfx::ALIGN_LEFT);
    SetElideBehavior(gfx::ELIDE_TAIL);
    if (raw_tooltip != label_text) {
      SetTooltipText(raw_tooltip);
    }
    SetImageLabelSpacing(kIconLabelGap);
    SetBorder(views::CreateEmptyBorder(
        gfx::Insets::TLBR(0, kLeadingInset, 0, 6)));
    SetMinSize(gfx::Size(0, kBodyRowHeight));
    SetMaxSize(gfx::Size(0, kBodyRowHeight));
    label()->SetAutoColorReadabilityEnabled(false);
    label()->SetSubpixelRenderingEnabled(false);
    if (auto* ink_drop = views::InkDrop::Get(this)) {
      ink_drop->SetMode(views::InkDropHost::InkDropMode::OFF);
    }
    if (auto* img_ink_drop = views::InkDrop::Get(image_container_view())) {
      img_ink_drop->SetMode(views::InkDropHost::InkDropMode::OFF);
    }
    if (auto* ring = views::FocusRing::Get(this)) {
      ring->SetPathGenerator(nullptr);
    }
    StyleAuxFocusRing(this, /*inside=*/false, &BodyCorner);
  }

 private:
  SkColor ResolveInk() const {
    return SkColorSetA(GetPopupSurface(*this).text, SK_AlphaOPAQUE);
  }

  SkColor GetIconImageColor(int icon_state) const override {
    if (!GetColorProvider()) {
      return views::Checkbox::GetIconImageColor(icon_state);
    }
    const SkColor ink = ResolveInk();
    if (icon_state & IconState::CHECKED) {
      return filter_enabled_ ? ink : SkColorSetA(ink, 0x73);
    }
    return SkColorSetA(ink, filter_enabled_ ? 0x66 : 0x40);
  }

  SkColor GetIconCheckColor(int icon_state) const override {
    if (!GetColorProvider()) {
      return views::Checkbox::GetIconCheckColor(icon_state);
    }
    return color_utils::GetColorWithMaxContrast(ResolveInk());
  }

  void OnThemeChanged() override {
    views::Checkbox::OnThemeChanged();
    UpdateColors();
    UpdateImage();
  }

  void StateChanged(ButtonState old_state) override {
    views::Checkbox::StateChanged(old_state);
    if (parent()) {
      parent()->SchedulePaint();
    }
    SchedulePaint();
  }

  void UpdateColors() {
    if (!GetColorProvider()) {
      return;
    }
    const SkColor ink = Ink(*this);
    const SkAlpha alpha =
        !filter_enabled_ ? 0x73 : (rule_enabled_ ? 0xff : 0xa6);
    const SkColor fg = SkColorSetA(ink, alpha);
    SetEnabledTextColors(fg);
    SetTextColor(STATE_DISABLED, SkColorSetA(ink, 0x73));
  }

  const bool rule_enabled_;
  const bool filter_enabled_;
};
BEGIN_METADATA(RuleCheckbox)
END_METADATA

// Rule delete button (24x24, centered on header chevron x = 217) with its own
// calm rounded hover well.
class RemoveRuleButton final : public views::ImageButton {
  METADATA_HEADER(RemoveRuleButton, views::ImageButton)

 public:
  RemoveRuleButton(PressedCallback callback,
                   const std::u16string& accessible_name)
      : views::ImageButton(std::move(callback)) {
    SetFocusBehavior(FocusBehavior::ALWAYS);
    GetViewAccessibility().SetName(accessible_name);
    SetTooltipText(accessible_name);
    SetPreferredSize(gfx::Size(kRemoveButtonSize, kRemoveButtonSize));
    SetImageHorizontalAlignment(views::ImageButton::ALIGN_CENTER);
    SetImageVerticalAlignment(views::ImageButton::ALIGN_MIDDLE);
    StyleAuxFocusRing(this, /*inside=*/false, &RemoveCorner);
  }

 private:
  void OnThemeChanged() override {
    views::ImageButton::OnThemeChanged();
    UpdateIcons();
  }

  void StateChanged(ButtonState old_state) override {
    views::ImageButton::StateChanged(old_state);
    if (parent()) {
      parent()->SchedulePaint();
    }
    SchedulePaint();
  }

  void UpdateIcons() {
    if (!GetColorProvider()) {
      return;
    }
    const SkColor ink = Ink(*this);
    const auto normal = ui::ImageModel::FromVectorIcon(
        vector_icons::kCloseIcon, SkColorSetA(ink, 0x99), kRemoveIconSize);
    const auto active = ui::ImageModel::FromVectorIcon(
        vector_icons::kCloseIcon, SkColorSetA(ink, 0xe6), kRemoveIconSize);
    SetImageModel(views::Button::STATE_NORMAL, normal);
    SetImageModel(views::Button::STATE_HOVERED, active);
    SetImageModel(views::Button::STATE_PRESSED, active);
  }

  void OnPaintBackground(gfx::Canvas* canvas) override {
    if (!GetColorProvider() || GetState() == STATE_NORMAL) {
      return;
    }
    const PopupSurface surface = GetPopupSurface(*this);
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(GetState() == STATE_PRESSED ? surface.row_pressed
                                               : surface.row);
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), RemoveCorner(), flags);
  }
};
BEGIN_METADATA(RemoveRuleButton)
END_METADATA

// Muted label whose ink follows the Space theme.
class MutedLabel final : public views::Label {
  METADATA_HEADER(MutedLabel, views::Label)

 public:
  MutedLabel(const std::u16string& text, SkAlpha alpha)
      : views::Label(text), alpha_(alpha) {
    SetHorizontalAlignment(gfx::ALIGN_LEFT);
    SetElideBehavior(gfx::ELIDE_TAIL);
    SetFontList(font_list().DeriveWithSizeDelta(-1));
    SetAutoColorReadabilityEnabled(false);
    SetSubpixelRenderingEnabled(false);
  }

 private:
  void OnThemeChanged() override {
    views::Label::OnThemeChanged();
    if (GetColorProvider()) {
      SetEnabledColor(SkColorSetA(Ink(*this), alpha_));
    }
  }

  const SkAlpha alpha_;
};
BEGIN_METADATA(MutedLabel)
END_METADATA

// Full-width (0..234) rule row owning the single hover/pressed well whenever
// the checkbox or "All Spaces" tag is hovered, while leaving × with its own
// separate 24×24 well. Clicking the tag toggles the rule just like the checkbox.
class RuleRow final : public views::View {
  METADATA_HEADER(RuleRow, views::View)

 public:
  RuleRow(const std::u16string& display_label,
          const std::u16string& raw_tooltip,
          bool rule_enabled,
          bool filter_enabled,
          bool is_global,
          base::RepeatingClosure on_toggle,
          base::RepeatingClosure on_remove,
          const std::u16string& remove_name)
      : on_toggle_(std::move(on_toggle)) {
    SetNotifyEnterExitOnChild(true);
    auto* row_layout = SetLayoutManager(std::make_unique<views::FlexLayout>());
    row_layout->SetOrientation(views::LayoutOrientation::kHorizontal)
        .SetCrossAxisAlignment(views::LayoutAlignment::kCenter)
        .SetInteriorMargin(gfx::Insets::TLBR(0, 0, 0, kRemoveTrailingInset));

    checkbox_ = AddChildView(std::make_unique<RuleCheckbox>(
        display_label, raw_tooltip,
        views::Button::PressedCallback(on_toggle_), rule_enabled,
        filter_enabled));
    // Lower Flex order (1) gets space before the optional "All Spaces" tag (2),
    // so the tag shrinks/drops before the rule label is cut off. Restrict flex
    // to kHorizontal so kUnbounded never stretches checkbox height vertically.
    checkbox_->SetProperty(
        views::kFlexBehaviorKey,
        views::FlexSpecification(views::LayoutOrientation::kHorizontal,
                                 views::MinimumFlexSizeRule::kScaleToMinimum,
                                 views::MaximumFlexSizeRule::kUnbounded)
            .WithOrder(1));

    if (is_global) {
      auto* tag = AddChildView(std::make_unique<MutedLabel>(
          l10n_util::GetStringUTF16(IDS_AUX_SITE_NEURAL_FILTER_ALL_SPACES),
          0x99));
      tag->SetCanProcessEventsWithinSubtree(false);
      // Border (not kMarginsKey) collapses cleanly to 0px when kScaleToZero hides it.
      tag->SetBorder(views::CreateEmptyBorder(gfx::Insets::TLBR(0, 4, 0, 4)));
      tag->SetProperty(
          views::kFlexBehaviorKey,
          views::FlexSpecification(views::LayoutOrientation::kHorizontal,
                                   views::MinimumFlexSizeRule::kScaleToZero,
                                   views::MaximumFlexSizeRule::kPreferred)
              .WithOrder(2));
    }

    remove_ = AddChildView(std::make_unique<RemoveRuleButton>(
        views::Button::PressedCallback(std::move(on_remove)), remove_name));
    remove_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 2, 0, 0));
  }

  views::Checkbox* checkbox() const { return checkbox_; }
  views::ImageButton* remove_button() const { return remove_; }

 private:
  void OnMouseEntered(const ui::MouseEvent&) override { SchedulePaint(); }
  void OnMouseExited(const ui::MouseEvent&) override {
    pressed_ = false;
    SchedulePaint();
  }
  void OnMouseMoved(const ui::MouseEvent&) override { SchedulePaint(); }

  bool OnMousePressed(const ui::MouseEvent& event) override {
    if (!event.IsOnlyLeftMouseButton() ||
        (remove_ && remove_->bounds().Contains(event.location()))) {
      return false;
    }
    pressed_ = true;
    SchedulePaint();
    return true;
  }

  void OnMouseReleased(const ui::MouseEvent& event) override {
    if (!std::exchange(pressed_, false)) {
      return;
    }
    SchedulePaint();
    if (HitTestPoint(event.location()) &&
        (!remove_ || !remove_->bounds().Contains(event.location())) &&
        on_toggle_) {
      on_toggle_.Run();
    }
  }

  void OnPaintBackground(gfx::Canvas* canvas) override {
    if (!GetColorProvider() || !remove_ ||
        remove_->GetState() != views::Button::STATE_NORMAL) {
      return;
    }
    const bool cb_pressed =
        checkbox_ && checkbox_->GetState() == views::Button::STATE_PRESSED;
    const bool cb_hovered =
        checkbox_ && checkbox_->GetState() == views::Button::STATE_HOVERED;
    if (!IsMouseHovered() && !cb_hovered && !cb_pressed && !pressed_) {
      return;
    }
    const PopupSurface surface = GetPopupSurface(*this);
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor((pressed_ || cb_pressed) ? surface.row_pressed
                                            : surface.row);
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), BodyCorner(), flags);
  }

  base::RepeatingClosure on_toggle_;
  raw_ptr<RuleCheckbox> checkbox_ = nullptr;
  raw_ptr<RemoveRuleButton> remove_ = nullptr;
  bool pressed_ = false;
};
BEGIN_METADATA(RuleRow)
END_METADATA

class NeuralFilterSectionView final : public views::View,
                                      public views::TextfieldController {
  METADATA_HEADER(NeuralFilterSectionView, views::View)

 public:
  NeuralFilterSectionView(Profile* profile,
                          std::optional<int> tab_id,
                          std::string space_id,
                          base::RepeatingClosure on_resize,
                          base::RepeatingClosure on_close)
      : profile_(profile),
        tab_id_(tab_id),
        space_id_(std::move(space_id)),
        on_resize_(std::move(on_resize)),
        on_close_(std::move(on_close)),
        add_global_(space_id_.empty()) {
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical));
    layout->set_between_child_spacing(0);

    header_ = AddChildView(std::make_unique<FilterHeaderButton>(
        base::BindRepeating(&NeuralFilterSectionView::ToggleExpanded,
                            base::Unretained(this))));

    body_ = AddChildView(std::make_unique<views::View>());
    auto* body_layout = body_->SetLayoutManager(
        std::make_unique<views::BoxLayout>(
            views::BoxLayout::Orientation::kVertical,
            gfx::Insets::TLBR(kGap, 0, 2, 0), kGap));
    body_layout->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kStretch);
    body_->SetVisible(false);

    rules_list_ = body_->AddChildView(std::make_unique<views::View>());
    rules_list_->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical, gfx::Insets(), 2));

    // Quick-add input: full 234px width, text aligned on x = 10.
    input_ = body_->AddChildView(std::make_unique<FilterInputField>());
    input_->set_controller(this);
    const std::u16string placeholder =
        l10n_util::GetStringUTF16(IDS_AUX_SITE_NEURAL_FILTER_PLACEHOLDER);
    input_->SetPlaceholderText(placeholder);
    input_->GetViewAccessibility().SetName(placeholder);

    add_error_label_ = body_->AddChildView(std::make_unique<MutedLabel>(
        l10n_util::GetStringUTF16(IDS_AUX_SITE_NEURAL_FILTER_ADD_ERROR), 0xa6));
    add_error_label_->SetBorder(
        views::CreateEmptyBorder(gfx::Insets::VH(0, kLeadingInset)));
    add_error_label_->SetVisible(false);

    // Action row (28px): scope chevron select on leading edge (hidden if no
    // active Space), primary Add flush on trailing edge.
    auto* actions = body_->AddChildView(std::make_unique<views::View>());
    auto* actions_layout = actions->SetLayoutManager(
        std::make_unique<views::BoxLayout>(
            views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), kGap));
    actions_layout->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);

    if (!space_id_.empty()) {
      scope_button_ = actions->AddChildView(std::make_unique<ScopeSelectButton>(
          LookupSpaceName(space_id_), add_global_,
          base::BindRepeating(&NeuralFilterSectionView::SetAddGlobal,
                              base::Unretained(this))));
    }
    auto* spacer = actions->AddChildView(std::make_unique<views::View>());
    actions_layout->SetFlexForView(spacer, 1);
    add_button_ = actions->AddChildView(std::make_unique<AddRuleButton>(
        base::BindRepeating(&NeuralFilterSectionView::SubmitRule,
                            base::Unretained(this)),
        l10n_util::GetStringUTF16(IDS_AUX_SITE_NEURAL_FILTER_ADD)));
    add_button_->SetEnabled(false);

    settings_button_ = body_->AddChildView(std::make_unique<SettingsLinkButton>(
        base::BindRepeating(&NeuralFilterSectionView::OpenSettings,
                            base::Unretained(this)),
        l10n_util::GetStringUTF16(IDS_AUX_SITE_NEURAL_FILTER_SETTINGS)));

    state_subscription_ = neural_filter::AddStateCallback(
        profile_, base::BindRepeating(&NeuralFilterSectionView::SyncFromState,
                                      base::Unretained(this)));
    SyncFromState();
  }

  ~NeuralFilterSectionView() override {
    submit_timer_.Stop();
    rule_rows_.clear();
    if (input_) {
      input_->set_controller(nullptr);
    }
  }

 private:
  void ToggleExpanded() {
    expanded_ = !expanded_;
    body_->SetVisible(expanded_);
    UpdateHeader();
    NotifyResize();
    if (expanded_ && input_) {
      input_->RequestFocus();
    }
  }

  void SetAddGlobal(bool is_global) { add_global_ = is_global; }

  void UpdateAddButtonEnabled() {
    if (!input_ || !add_button_) {
      return;
    }
    const bool has_text =
        !base::TrimWhitespace(input_->GetText(), base::TRIM_ALL).empty();
    add_button_->SetEnabled(!submitting_ && has_text);
  }

  void ShowAddError() {
    submitting_ = false;
    submit_timer_.Stop();
    pending_add_text_.clear();
    if (input_) {
      input_->SetReadOnly(false);
    }
    if (add_error_label_) {
      add_error_label_->SetVisible(true);
    }
    UpdateAddButtonEnabled();
    NotifyResize();
  }

  void SubmitRule() {
    if (!input_ || submitting_) {
      return;
    }
    const std::string text = base::UTF16ToUTF8(
        base::TrimWhitespace(input_->GetText(), base::TRIM_ALL));
    if (text.empty()) {
      return;
    }
    const std::string scope =
        (add_global_ || space_id_.empty()) ? "global" : "space";

    // Keep the typed text until the daemon confirms the new rule in SyncFromState
    // so a transient failure never silently drops the user's input.
    submitting_ = true;
    pending_add_text_ = text;
    pending_add_baseline_count_ = neural_filter::GetRules(profile_).size();
    pending_add_error_seq_ = neural_filter::GetAddErrorSeq(profile_);
    if (add_error_label_ && add_error_label_->GetVisible()) {
      add_error_label_->SetVisible(false);
      NotifyResize();
    }
    input_->SetReadOnly(true);
    UpdateAddButtonEnabled();
    submit_timer_.Start(FROM_HERE, kSubmitTimeout,
                        base::BindOnce(&NeuralFilterSectionView::ShowAddError,
                                       base::Unretained(this)));
    neural_filter::RequestAddRule(profile_, tab_id_, space_id_, text, scope);
  }

  void OpenSettings() {
    neural_filter::RequestOpenSettings(profile_, tab_id_, space_id_);
    if (on_close_) {
      on_close_.Run();
    }
  }

  void SyncFromState() {
    const auto all_rules = neural_filter::GetRules(profile_);
    if (submitting_) {
      if (neural_filter::GetAddErrorSeq(profile_) != pending_add_error_seq_) {
        ShowAddError();
      } else {
        const bool confirmed =
            all_rules.size() > pending_add_baseline_count_ ||
            std::ranges::any_of(all_rules, [&](const neural_filter::Rule& r) {
              return r.text == pending_add_text_;
            });
        if (confirmed) {
          submitting_ = false;
          submit_timer_.Stop();
          pending_add_text_.clear();
          if (input_) {
            input_->SetReadOnly(false);
            input_->SetText(std::u16string());
          }
          if (add_error_label_) {
            add_error_label_->SetVisible(false);
          }
          UpdateAddButtonEnabled();
        }
      }
    }
    UpdateHeader();
    UpdateFooter();
    RebuildRulesList(all_rules);
    NotifyResize();
  }

  void UpdateHeader() {
    const bool enabled = neural_filter::IsEnabled(profile_);
    const int muted =
        tab_id_ ? neural_filter::GetMutedCount(profile_, *tab_id_) : 0;
    header_->UpdateSummary(enabled, muted, expanded_);
  }

  void UpdateFooter() {
    if (!settings_button_) {
      return;
    }
    const bool enabled = neural_filter::IsEnabled(profile_);
    const bool available = neural_filter::IsEngineAvailable(profile_);
    const int message_id = !enabled
                               ? IDS_AUX_SITE_NEURAL_FILTER_TURN_ON
                               : !available
                                     ? IDS_AUX_SITE_NEURAL_FILTER_UNAVAILABLE
                                     : IDS_AUX_SITE_NEURAL_FILTER_SETTINGS;
    settings_button_->SetText(l10n_util::GetStringUTF16(message_id));
  }

  void RebuildRulesList(const std::vector<neural_filter::Rule>& all_rules) {
    std::optional<std::string> focused_rule_id;
    bool focused_remove = false;
    size_t focused_index = 0;
    if (auto* focus_manager = GetFocusManager()) {
      if (const views::View* focused = focus_manager->GetFocusedView()) {
        for (size_t i = 0; i < rule_rows_.size(); ++i) {
          if (focused == rule_rows_[i].checkbox) {
            focused_rule_id = rule_rows_[i].rule_id;
            focused_remove = false;
            focused_index = i;
            break;
          }
          if (focused == rule_rows_[i].remove) {
            focused_rule_id = rule_rows_[i].rule_id;
            focused_remove = true;
            focused_index = i;
            break;
          }
        }
      }
    }

    rule_rows_.clear();
    rules_list_->RemoveAllChildViews();
    const bool filter_enabled = neural_filter::IsEnabled(profile_);
    bool any = false;
    for (const auto& rule : all_rules) {
      const bool matches_space = rule.scope == "global" ||
                                 rule.space_id.empty() ||
                                 rule.space_id == space_id_;
      if (!matches_space) {
        continue;
      }
      any = true;
      const std::u16string display_label =
          base::UTF8ToUTF16(rule.display_label());
      const std::u16string raw_tooltip = base::UTF8ToUTF16(rule.text);
      const std::string rule_id = rule.id;
      const bool next_enabled = !rule.enabled;
      const std::u16string remove_name =
          l10n_util::GetStringUTF16(IDS_AUX_SITE_NEURAL_FILTER_REMOVE);

      auto* row = rules_list_->AddChildView(std::make_unique<RuleRow>(
          display_label, raw_tooltip, rule.enabled, filter_enabled,
          rule.scope == "global",
          base::BindRepeating(
              [](Profile* profile, std::optional<int> tab_id,
                 std::string space_id, std::string id, bool enabled) {
                neural_filter::RequestToggleRule(profile, tab_id, space_id, id,
                                                 enabled);
              },
              base::Unretained(profile_), tab_id_, space_id_, rule_id,
              next_enabled),
          base::BindRepeating(
              [](Profile* profile, std::optional<int> tab_id,
                 std::string space_id, std::string id) {
                neural_filter::RequestRemoveRule(profile, tab_id, space_id, id);
              },
              base::Unretained(profile_), tab_id_, space_id_, rule_id),
          remove_name));

      rule_rows_.push_back({rule_id, row->checkbox(), row->remove_button()});
    }
    rules_list_->SetVisible(any);

    if (focused_rule_id.has_value()) {
      views::View* to_focus = nullptr;
      for (const auto& entry : rule_rows_) {
        if (entry.rule_id == *focused_rule_id) {
          to_focus = focused_remove ? static_cast<views::View*>(entry.remove)
                                    : static_cast<views::View*>(entry.checkbox);
          break;
        }
      }
      if (!to_focus && !rule_rows_.empty()) {
        const size_t next = std::min(focused_index, rule_rows_.size() - 1);
        to_focus = focused_remove
                       ? static_cast<views::View*>(rule_rows_[next].remove)
                       : static_cast<views::View*>(rule_rows_[next].checkbox);
      }
      if (!to_focus && input_ && expanded_) {
        to_focus = input_;
      }
      if (to_focus) {
        to_focus->RequestFocus();
      }
    }
  }

  void NotifyResize() {
    PreferredSizeChanged();
    if (on_resize_) {
      on_resize_.Run();
    }
  }

  // views::TextfieldController:
  void ContentsChanged(views::Textfield* sender,
                       const std::u16string&) override {
    if (sender == input_) {
      if (add_error_label_ && add_error_label_->GetVisible()) {
        add_error_label_->SetVisible(false);
        NotifyResize();
      }
      UpdateAddButtonEnabled();
    }
  }

  bool HandleKeyEvent(views::Textfield* sender,
                      const ui::KeyEvent& key_event) override {
    if (sender != input_ || key_event.type() != ui::EventType::kKeyPressed) {
      return false;
    }
    if (key_event.key_code() == ui::VKEY_RETURN) {
      SubmitRule();
      return true;
    }
    if (key_event.key_code() == ui::VKEY_ESCAPE) {
      if (!input_->GetText().empty() && !submitting_) {
        input_->SetText(std::u16string());
        if (add_error_label_ && add_error_label_->GetVisible()) {
          add_error_label_->SetVisible(false);
          NotifyResize();
        }
        UpdateAddButtonEnabled();
        return true;
      }
      // Empty input: let Escape propagate to close the Site Panel.
      return false;
    }
    return false;
  }

  struct RuleRowHandle {
    std::string rule_id;
    raw_ptr<views::Checkbox> checkbox = nullptr;
    raw_ptr<views::ImageButton> remove = nullptr;
  };

  raw_ptr<Profile> profile_;
  std::optional<int> tab_id_;
  std::string space_id_;
  base::RepeatingClosure on_resize_;
  base::RepeatingClosure on_close_;
  bool expanded_ = false;
  bool add_global_ = false;
  bool submitting_ = false;
  std::string pending_add_text_;
  size_t pending_add_baseline_count_ = 0;
  uint64_t pending_add_error_seq_ = 0;
  base::OneShotTimer submit_timer_;
  raw_ptr<FilterHeaderButton> header_ = nullptr;
  raw_ptr<views::View> body_ = nullptr;
  raw_ptr<views::View> rules_list_ = nullptr;
  raw_ptr<FilterInputField> input_ = nullptr;
  raw_ptr<MutedLabel> add_error_label_ = nullptr;
  raw_ptr<ScopeSelectButton> scope_button_ = nullptr;
  raw_ptr<AddRuleButton> add_button_ = nullptr;
  raw_ptr<SettingsLinkButton> settings_button_ = nullptr;
  std::vector<RuleRowHandle> rule_rows_;
  base::CallbackListSubscription state_subscription_;
};
BEGIN_METADATA(NeuralFilterSectionView)
END_METADATA

}  // namespace

std::unique_ptr<views::View> CreateAuxNeuralFilterRow(
    BrowserWindowInterface& browser,
    content::WebContents& contents,
    base::RepeatingClosure on_resize,
    base::RepeatingClosure on_close) {
  auto* profile = Profile::FromBrowserContext(contents.GetBrowserContext());
  const GURL url = contents.GetLastCommittedURL();
  if (!profile || profile->IsOffTheRecord() || aux::ghost::IsGhost(&contents) ||
      !url.SchemeIsHTTPOrHTTPS()) {
    return nullptr;
  }
  const int raw_tab_id = sessions::SessionTabHelper::IdForTab(&contents).id();
  std::optional<int> tab_id =
      raw_tab_id >= 0 ? std::optional<int>(raw_tab_id) : std::nullopt;
  auto* controller = AuxOrganizationWindowController::FromBrowser(&browser);
  std::string space_id =
      controller ? controller->ActiveSpaceId() : std::string();
  return std::make_unique<NeuralFilterSectionView>(
      profile, tab_id, std::move(space_id), std::move(on_resize),
      std::move(on_close));
}

std::unique_ptr<views::View> CreateAuxNeuralFilterRowForTesting(
    Profile* profile,
    std::optional<int> tab_id,
    std::string space_id,
    base::RepeatingClosure on_resize,
    base::RepeatingClosure on_close) {
  return std::make_unique<NeuralFilterSectionView>(
      profile, tab_id, std::move(space_id), std::move(on_resize),
      std::move(on_close));
}

}  // namespace aux
