// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_pinned_extensions_view.h"

#include <algorithm>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/i18n/rtl.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/extensions/commands/command_service.h"
#include "chrome/browser/extensions/extension_context_menu_model.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/side_panel/side_panel_entry_id.h"
#include "chrome/browser/ui/side_panel/side_panel_entry_key.h"
#include "chrome/browser/ui/side_panel/side_panel_ui.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/toolbar/toolbar_action_view_model.h"
#include "chrome/browser/ui/views/frame/aux_capsule.h"
#include "chrome/browser/ui/views/frame/aux_extension_tiles.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/grit/generated_resources.h"
#include "content/public/browser/web_contents.h"
#include "extensions/common/api/extension_action/action_info.h"
#include "extensions/common/command.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/color/color_provider_key.h"
#include "ui/events/event.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/font.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/context_menu_controller.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/menu/menu_runner.h"
#include "ui/views/layout/fill_layout.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

int ButtonRadius() {
  return std::min(frame_metrics::ControlRadius(),
                  AuxPinnedExtensionsView::kButtonSize / 2);
}

bool IsDarkWidget(const views::View& view) {
  return view.GetWidget() &&
         view.GetWidget()->GetColorMode() ==
             ui::ColorProviderKey::ColorMode::kDark;
}

SkColor ControlInk(const views::View& view) {
  const auto* colors = view.GetColorProvider();
  const SkColor fallback =
      colors ? colors->GetColor(ui::kColorLabelForeground)
             : (IsDarkWidget(view) ? SkColor(0xfffafafa) : SkColor(0xff0a0a0a));
  return SidebarInk(view, fallback);
}

void PaintControlBezel(const views::Button& button,
                       gfx::Canvas* canvas,
                       bool active) {
  const bool hovered = button.GetState() == views::Button::STATE_HOVERED;
  const bool pressed = button.GetState() == views::Button::STATE_PRESSED;
  if (!hovered && !pressed && !active) {
    return;
  }
  const bool dark = IsDarkWidget(button);
  const SkColor base_fill =
      (pressed || active)
          ? (dark ? SkColor(0x26fafafa) : SkColor(0x1a0a0a0a))
          : (dark ? SkColor(0x14fafafa) : SkColor(0x140a0a0a));
  const float radius = static_cast<float>(ButtonRadius());
  const gfx::RectF bounds(button.GetLocalBounds());
  cc::PaintFlags fill;
  fill.setAntiAlias(true);
  fill.setColor(SidebarInk(button, base_fill));
  canvas->DrawRoundRect(bounds, radius, fill);
  if (active) {
    cc::PaintFlags ring;
    ring.setAntiAlias(true);
    ring.setStyle(cc::PaintFlags::kStroke_Style);
    ring.setStrokeWidth(1.0f);
    ring.setColor(SkColorSetA(ControlInk(button), 0x59));
    gfx::RectF hairline = bounds;
    hairline.Inset(0.5f);
    canvas->DrawRoundRect(hairline, std::max(0.0f, radius - 0.5f), ring);
  }
}

std::optional<ui::Accelerator> ExtensionActionShortcut(
    Profile* profile,
    const std::string& extension_id) {
  auto* commands = profile ? extensions::CommandService::Get(profile) : nullptr;
  if (!commands) {
    return std::nullopt;
  }
  extensions::Command command;
  for (auto type : {extensions::ActionInfo::Type::kAction,
                    extensions::ActionInfo::Type::kBrowser,
                    extensions::ActionInfo::Type::kPage}) {
    if (commands->GetExtensionActionCommand(
            extension_id, type, extensions::CommandService::ACTIVE, &command,
            nullptr) &&
        !command.accelerator().IsEmpty()) {
      return command.accelerator();
    }
  }
  return std::nullopt;
}

}  // namespace

class AuxPinnedExtensionsView::PinnedActionButton final
    : public views::Button,
      public views::ContextMenuController {
  METADATA_HEADER(PinnedActionButton, views::Button)

 public:
  using ShowContextMenuCallback =
      base::RepeatingCallback<void(const gfx::Point&,
                                   ui::mojom::MenuSourceType)>;

  PinnedActionButton(std::string action_id,
                     PressedCallback pressed,
                     base::RepeatingCallback<void(int)> move_by,
                     base::RepeatingCallback<bool()> is_popup_open,
                     ShowContextMenuCallback show_context_menu)
      : views::Button(std::move(pressed)),
        action_id_(std::move(action_id)),
        move_by_(std::move(move_by)),
        is_popup_open_(std::move(is_popup_open)),
        show_context_menu_(std::move(show_context_menu)) {
    SetAnimateOnStateChange(false);
    SetFocusBehavior(FocusBehavior::ALWAYS);
    SetPreferredSize(gfx::Size(kButtonSize, kButtonSize));
    SetLayoutManager(std::make_unique<views::FillLayout>());
    image_ = AddChildView(std::make_unique<views::ImageView>());
    image_->SetCanProcessEventsWithinSubtree(false);
    set_context_menu_controller(this);
    ShortcutTip::Install(*this, std::u16string());
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(),
                                                  ButtonRadius());
    StyleAuxFocusRing(this, /*inside=*/false, &ButtonRadius);
  }

  ~PinnedActionButton() override { set_context_menu_controller(nullptr); }

  const std::string& action_id() const { return action_id_; }

  void SetIconAndLabels(const ui::ImageModel& icon,
                        const std::u16string& tooltip,
                        const std::u16string& accessible_name,
                        std::optional<ui::Accelerator> keys) {
    image_->SetImage(icon);
    GetViewAccessibility().SetName(accessible_name);
    if (auto* tip = ShortcutTip::Get(*this)) {
      tip->SetLabel(tooltip);
      tip->SetKeys(std::move(keys));
    }
  }

  void ShowContextMenuAtBottom() {
    if (!context_menu_controller()) {
      return;
    }
    const gfx::Rect bounds = GetBoundsInScreen();
    const gfx::Point anchor =
        base::i18n::IsRTL() ? bounds.bottom_right() : bounds.bottom_left();
    context_menu_controller()->ShowContextMenuForView(
        this, anchor, ui::mojom::MenuSourceType::kNone);
  }

  void SetActive(bool active) {
    if (active_ == active) {
      return;
    }
    active_ = active;
    SchedulePaint();
  }

  bool ConsumeSuppressedClick() {
    return std::exchange(suppress_next_click_, false);
  }

 private:
  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    SchedulePaint();
  }

  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    SchedulePaint();
  }

  void OnPaintBackground(gfx::Canvas* canvas) override {
    PaintControlBezel(*this, canvas, active_);
  }

  bool OnMousePressed(const ui::MouseEvent& event) override {
    // Clicking the icon while its own extension popup is already showing closes
    // the popup on mouse-down; suppress the matching release click so the popup
    // toggles cleanly instead of flashing back open.
    suppress_next_click_ =
        event.IsOnlyLeftMouseButton() && is_popup_open_ && is_popup_open_.Run();
    return views::Button::OnMousePressed(event);
  }

  bool OnKeyPressed(const ui::KeyEvent& event) override {
    if (event.IsAltDown() &&
        (event.key_code() == ui::VKEY_LEFT ||
         event.key_code() == ui::VKEY_RIGHT)) {
      const bool move_earlier =
          (event.key_code() == ui::VKEY_LEFT) != base::i18n::IsRTL();
      move_by_.Run(move_earlier ? -1 : 1);
      return true;
    }
    return views::Button::OnKeyPressed(event);
  }

  void ShowContextMenuForViewImpl(views::View*,
                                  const gfx::Point& point,
                                  ui::mojom::MenuSourceType source) override {
    if (show_context_menu_) {
      // Copy before invoking: a synchronous menu action (e.g. Unpin) may
      // rebuild the strip and destroy `this` before Run() returns.
      auto show = show_context_menu_;
      show.Run(point, source);
    }
  }

  const std::string action_id_;
  base::RepeatingCallback<void(int)> move_by_;
  base::RepeatingCallback<bool()> is_popup_open_;
  ShowContextMenuCallback show_context_menu_;
  raw_ptr<views::ImageView> image_ = nullptr;
  bool active_ = false;
  bool suppress_next_click_ = false;
};
BEGIN_METADATA(AuxPinnedExtensionsView, PinnedActionButton)
END_METADATA

class AuxPinnedExtensionsView::OverflowButton final : public views::Button {
  METADATA_HEADER(OverflowButton, views::Button)

 public:
  explicit OverflowButton(PressedCallback pressed)
      : views::Button(std::move(pressed)) {
    SetAnimateOnStateChange(false);
    SetFocusBehavior(FocusBehavior::ALWAYS);
    SetPreferredSize(gfx::Size(kButtonSize, kButtonSize));
    const std::u16string name =
        l10n_util::GetStringUTF16(IDS_AUX_PINNED_EXTENSIONS_MORE);
    GetViewAccessibility().SetName(name);
    GetViewAccessibility().SetHasPopup(ax::mojom::HasPopup::kDialog);
    ShortcutTip::Install(*this, name);
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(),
                                                  ButtonRadius());
    StyleAuxFocusRing(this, /*inside=*/false, &ButtonRadius);
    SetVisible(false);
  }

  void SetOverflowCount(size_t count) {
    if (count_ == count) {
      return;
    }
    count_ = count;
    SchedulePaint();
  }

 private:
  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    SchedulePaint();
  }

  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    SchedulePaint();
  }

  void OnPaintBackground(gfx::Canvas* canvas) override {
    PaintControlBezel(*this, canvas, /*active=*/false);
  }

  void PaintButtonContents(gfx::Canvas* canvas) override {
    if (count_ == 0) {
      return;
    }
    const std::u16string label =
        count_ <= 99 ? u"+" + base::NumberToString16(count_) : u"…";
    const gfx::FontList base_font;
    const gfx::FontList font = base_font.Derive(
        11 - base_font.GetFontSize(), gfx::Font::NORMAL,
        gfx::Font::Weight::MEDIUM);
    canvas->DrawStringRectWithFlags(
        label, font, SkColorSetA(ControlInk(*this), 0xc7), GetLocalBounds(),
        gfx::Canvas::TEXT_ALIGN_CENTER);
  }

  size_t count_ = 0;
};
BEGIN_METADATA(AuxPinnedExtensionsView, OverflowButton)
END_METADATA

AuxPinnedExtensionsView::AuxPinnedExtensionsView(
    BrowserWindowInterface& browser,
    base::RepeatingClosure show_site_panel)
    : browser_(browser), show_site_panel_(std::move(show_site_panel)) {
  GetViewAccessibility().SetRole(ax::mojom::Role::kGroup);
  GetViewAccessibility().SetName(
      l10n_util::GetStringUTF16(IDS_AUX_SITE_EXTENSIONS));
  overflow_button_ =
      AddChildView(std::make_unique<OverflowButton>(show_site_panel_));
  SetVisible(false);
}

AuxPinnedExtensionsView::~AuxPinnedExtensionsView() {
  DetachFromToolbarModel();
}

void AuxPinnedExtensionsView::AttachToToolbarModel(
    ExtensionsToolbarViewModel* toolbar_model) {
  if (toolbar_model_ == toolbar_model) {
    Rebuild();
    return;
  }
  DetachFromToolbarModel();
  toolbar_model_ = toolbar_model;
  if (toolbar_model_) {
    toolbar_model_->AddObserver(this);
  }
  Rebuild();
}

void AuxPinnedExtensionsView::DetachFromToolbarModel() {
  context_menu_.Close();
  if (toolbar_model_) {
    toolbar_model_->RemoveObserver(this);
    toolbar_model_ = nullptr;
  }
  icon_updates_.clear();
  auto old_buttons = std::exchange(buttons_, {});
  for (auto& button : old_buttons) {
    RemoveChildViewT(std::exchange(button, nullptr)).reset();
  }
  if (overflow_button_) {
    overflow_button_->SetOverflowCount(0);
    overflow_button_->SetVisible(false);
  }
  if (GetVisible()) {
    SetVisible(false);
  }
  PreferredSizeChanged();
}

void AuxPinnedExtensionsView::SetInSidebar(bool in_sidebar) {
  if (in_sidebar_ == in_sidebar) {
    return;
  }
  in_sidebar_ = in_sidebar;
  PreferredSizeChanged();
  InvalidateLayout();
}

void AuxPinnedExtensionsView::UpdateIcons() {
  for (PinnedActionButton* button : buttons_) {
    UpdateButton(button->action_id());
  }
  UpdateStates();
}

void AuxPinnedExtensionsView::UpdateStates() {
  if (!toolbar_model_) {
    return;
  }
  auto* panels = SidePanelUI::From(&browser_.get());
  for (PinnedActionButton* button : buttons_) {
    auto* action = toolbar_model_->GetActionModelForId(button->action_id());
    const bool panel_open =
        panels &&
        panels->IsSidePanelEntryShowing(SidePanelEntryKey(
            SidePanelEntryId::kExtension, button->action_id()));
    button->SetActive(panel_open || (action && action->IsShowingPopup()));
  }
}

views::View* AuxPinnedExtensionsView::GetAnchorViewForAction(
    const std::string& action_id) const {
  for (PinnedActionButton* button : buttons_) {
    if (button->action_id() == action_id) {
      return button->GetVisible() ? static_cast<views::View*>(button) : nullptr;
    }
  }
  return nullptr;
}

gfx::Size AuxPinnedExtensionsView::CalculatePreferredSize(
    const views::SizeBounds& available_size) const {
  if (buttons_.empty()) {
    return gfx::Size();
  }
  const int full_width =
      static_cast<int>(buttons_.size()) * kButtonSize +
      static_cast<int>(buttons_.size() - 1) * kButtonGap;
  if (in_sidebar_) {
    return gfx::Size(available_size.width().value_or(full_width), kButtonSize);
  }
  return gfx::Size(full_width, kButtonSize);
}

gfx::Size AuxPinnedExtensionsView::GetMinimumSize() const {
  if (buttons_.empty()) {
    return gfx::Size();
  }
  return gfx::Size(kButtonSize, kButtonSize);
}

void AuxPinnedExtensionsView::Layout(PassKey) {
  if (buttons_.empty()) {
    overflow_button_->SetVisible(false);
    return;
  }
  const extension_tiles::PinnedStripLayout plan =
      extension_tiles::ComputePinnedStripLayout(buttons_.size(), width(),
                                                kButtonSize, kButtonGap);
  int x = 0;
  const int y = std::max(0, (height() - kButtonSize) / 2);
  for (size_t i = 0; i < buttons_.size(); ++i) {
    const bool show = i < plan.visible_count;
    buttons_[i]->SetVisible(show);
    if (show) {
      buttons_[i]->SetBounds(x, y, kButtonSize, kButtonSize);
      x += kButtonSize + kButtonGap;
    }
  }
  const bool show_overflow = plan.overflow_count > 0 && width() >= kButtonSize;
  overflow_button_->SetOverflowCount(plan.overflow_count);
  overflow_button_->SetVisible(show_overflow);
  if (show_overflow) {
    overflow_button_->SetBounds(x, y, kButtonSize, kButtonSize);
  }
}

void AuxPinnedExtensionsView::OnActionsInitialized() {
  Rebuild();
}

void AuxPinnedExtensionsView::OnActionAdded(
    const ToolbarActionsModel::ActionId&) {
  Rebuild();
}

void AuxPinnedExtensionsView::OnActionRemoved(
    const ToolbarActionsModel::ActionId& action_id) {
  context_menu_.OnActionRemoved(action_id);
  Rebuild();
}

void AuxPinnedExtensionsView::OnActionUpdated(
    const ToolbarActionsModel::ActionId& action_id) {
  UpdateButton(action_id);
  UpdateStates();
}

void AuxPinnedExtensionsView::OnPinnedActionsChanged() {
  Rebuild();
}

void AuxPinnedExtensionsView::OnActiveWebContentsChanged(
    bool,
    content::WebContents*) {
  UpdateIcons();
}

void AuxPinnedExtensionsView::OnToolbarControlStateUpdated() {
  UpdateIcons();
}

void AuxPinnedExtensionsView::Rebuild() {
  icon_updates_.clear();
  auto old_buttons = std::exchange(buttons_, {});
  for (auto& button : old_buttons) {
    RemoveChildViewT(std::exchange(button, nullptr)).reset();
  }

  if (toolbar_model_) {
    const auto raw_pinned = toolbar_model_->GetPinnedActionIds();
    const extension_tiles::Ids pinned = extension_tiles::FilterPinnedIds(
        extension_tiles::Ids(raw_pinned.begin(), raw_pinned.end()),
        kAgentExtensionId);
    for (const std::string& id : pinned) {
      auto* action = toolbar_model_->GetActionModelForId(id);
      if (!action) {
        continue;
      }
      auto* button = AddChildViewAt(
          std::make_unique<PinnedActionButton>(
              id,
              base::BindRepeating(&AuxPinnedExtensionsView::RunAction,
                                  base::Unretained(this), id),
              base::BindRepeating(&AuxPinnedExtensionsView::MoveActionBy,
                                  base::Unretained(this), id),
              base::BindRepeating(
                  [](AuxPinnedExtensionsView* self, const std::string& id) {
                    auto* model = self->toolbar_model_
                                      ? self->toolbar_model_->GetActionModelForId(id)
                                      : nullptr;
                    return model && model->IsShowingPopup();
                  },
                  base::Unretained(this), id),
              base::BindRepeating(
                  &AuxPinnedExtensionsView::ShowContextMenuForAction,
                  base::Unretained(this), id)),
          buttons_.size());
      icon_updates_.push_back(action->RegisterIconUpdateObserver(
          base::BindRepeating(&AuxPinnedExtensionsView::UpdateButton,
                              base::Unretained(this), id)));
      buttons_.push_back(button);
      UpdateButton(id);
    }
  }

  const bool has_pinned = !buttons_.empty();
  if (!has_pinned) {
    overflow_button_->SetOverflowCount(0);
    overflow_button_->SetVisible(false);
  }
  SetVisible(has_pinned);
  UpdateStates();
  PreferredSizeChanged();
  InvalidateLayout();
}

void AuxPinnedExtensionsView::UpdateButton(const std::string& action_id) {
  if (!toolbar_model_) {
    return;
  }
  auto* action = toolbar_model_->GetActionModelForId(action_id);
  if (!action) {
    return;
  }
  PinnedActionButton* target = nullptr;
  for (PinnedActionButton* button : buttons_) {
    if (button->action_id() == action_id) {
      target = button;
      break;
    }
  }
  if (!target) {
    return;
  }
  content::WebContents* contents = GetActiveWebContents();
  target->SetIconAndLabels(
      action->GetIcon(contents, gfx::Size(kButtonSize, kButtonSize)),
      action->GetTooltip(contents),
      action->GetAccessibleName(contents),
      ExtensionActionShortcut(browser_->GetProfile(), action_id));
}

void AuxPinnedExtensionsView::RunAction(const std::string& action_id) {
  if (!toolbar_model_) {
    return;
  }
  PinnedActionButton* pressed_button = nullptr;
  for (PinnedActionButton* button : buttons_) {
    if (button->action_id() == action_id) {
      if (button->ConsumeSuppressedClick()) {
        return;
      }
      pressed_button = button;
      break;
    }
  }
  if (auto* action = toolbar_model_->GetActionModelForId(action_id)) {
    if (action->IsEnabled(GetActiveWebContents())) {
      action->ExecuteUserAction(
          ToolbarActionViewModel::InvocationSource::kToolbarButton);
    } else if (pressed_button) {
      // Match ToolbarActionView: clicking a disabled action opens its context
      // menu so the user can still unpin or manage it on any page.
      pressed_button->ShowContextMenuAtBottom();
    }
  }
}

void AuxPinnedExtensionsView::MoveActionBy(const std::string& action_id,
                                           int delta) {
  if (!toolbar_model_) {
    return;
  }
  toolbar_model_->MovePinnedActionBy(action_id, delta);
  for (PinnedActionButton* button : buttons_) {
    if (button->action_id() == action_id && button->GetVisible()) {
      button->RequestFocus();
      break;
    }
  }
}

void AuxPinnedExtensionsView::ShowContextMenuForAction(
    const std::string& action_id,
    const gfx::Point& point,
    ui::mojom::MenuSourceType source) {
  auto* action =
      toolbar_model_ ? toolbar_model_->GetActionModelForId(action_id) : nullptr;
  context_menu_.Show(GetWidget(), action, point, source);
}

content::WebContents* AuxPinnedExtensionsView::GetActiveWebContents() const {
  auto* tabs = browser_->GetTabStripModel();
  return tabs ? tabs->GetActiveWebContents() : nullptr;
}

BEGIN_METADATA(AuxPinnedExtensionsView)
END_METADATA

}  // namespace aux
