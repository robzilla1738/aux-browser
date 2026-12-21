// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_sidebar_view.h"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/check.h"
#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/functional/callback_helpers.h"
#include "base/i18n/rtl.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/notreached.h"
#include "base/scoped_observation.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "base/strings/utf_string_conversions.h"
#include "base/supports_user_data.h"
#include "base/task/single_thread_task_runner.h"
#include "base/timer/timer.h"
#include "base/uuid.h"
#include "base/values.h"
#include "cc/paint/paint_flags.h"
#include "chrome/app/chrome_command_ids.h"
#include "chrome/app/vector_icons/vector_icons.h"
#include "chrome/browser/aux/account_profile_prefs.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/aux/aux_experiments.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "chrome/browser/aux/profile_identity.h"
#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/lifetime/application_lifetime_desktop.h"
#include "chrome/browser/lifetime/browser_shutdown.h"
#include "chrome/browser/profiles/delete_profile_helper.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_attributes_entry.h"
#include "chrome/browser/profiles/profile_attributes_storage.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/profiles/profile_metrics.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/aux_feature_commands.h"
#include "chrome/browser/ui/aux_keyboard_shortcuts.h"
#include "chrome/browser/ui/browser.h"
#include "chrome/browser/ui/browser_commands.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/global_browser_collection.h"
#include "chrome/browser/ui/browser_window/public/profile_browser_collection.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/unload_controller.h"
#include "chrome/browser/ui/views/frame/aux_action_menu.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "chrome/browser/ui/views/frame/aux_mouse_down_monitor.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_page_tint.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_profile_switch_request.h"
#include "chrome/browser/ui/views/frame/aux_shared_collections.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/browser/ui/views/frame/aux_space_menu.h"
#include "chrome/browser/ui/views/frame/aux_space_switcher.h"
#include "chrome/browser/ui/views/frame/aux_strip_organization.h"
#include "chrome/browser/ui/views/frame/aux_theme_picker.h"
#include "chrome/browser/ui/views/frame/aux_vertical_sidebar_profile_button.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/location_bar/location_bar_view.h"
#include "chrome/browser/ui/views/profiles/aux_profile_indicator_icon.h"
#include "chrome/grit/generated_resources.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "components/bookmarks/browser/bookmark_utils.h"
#include "components/constrained_window/constrained_window_views.h"
#include "components/sessions/content/session_tab_helper.h"
#include "components/vector_icons/vector_icons.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/web_contents.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/browser/extension_registry_observer.h"
#include "extensions/common/extension.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/base_window.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/dialog_model.h"
#include "ui/base/models/image_model.h"
#include "ui/base/ui_base_types.h"
#include "ui/color/color_id.h"
#include "ui/compositor/layer.h"
#include "ui/display/display.h"
#include "ui/display/screen.h"
#include "ui/events/event.h"
#include "ui/events/event_observer.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_conversions.h"
#include "ui/gfx/image/image.h"
#include "ui/gfx/paint_vector_icon.h"
#include "ui/gfx/text_constants.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/animation/ink_drop.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "ui/views/bubble/bubble_border.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/button/image_button.h"
#include "ui/views/controls/button/image_button_factory.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/separator.h"
#include "ui/views/controls/webview/web_contents_set_background_color.h"
#include "ui/views/controls/webview/webview.h"
#include "ui/views/event_monitor.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/layout/flex_layout.h"
#include "ui/views/layout/flex_layout_types.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/view_tracker.h"
#include "ui/views/view_utils.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_observer.h"
#include "url/gurl.h"

namespace {

#include "chrome/browser/ui/views/frame/aux_live_folder_icons.inc"
#include "chrome/browser/ui/views/frame/aux_new_menu_icons.inc"
#include "chrome/browser/ui/views/frame/aux_primary_profile_menu_icons.inc"
#include "chrome/browser/ui/views/frame/aux_profile_indicator_context_icons.inc"
#include "chrome/browser/ui/views/frame/aux_space_switcher_icons.inc"

// A menu row: 32 high, its leading mark and label 12 in from the sides.
constexpr int kRowHeight = 32;
constexpr int kRowInset = 12;
constexpr int kRowIcon = 16;
constexpr int kRowGap = 8;
// A row's small trailing button (a Space's ⋯, the list's New Space).
constexpr int kRowButtonIcon = 14;
constexpr int kRowButtonGap = 4;
// The space between groups of rows, and the hairline's margin above and below.
constexpr int kMenuGap = 6;
constexpr int kDividerMargin = 4;
// Titles and their shortcuts; a menu's caption.
constexpr int kTitleSize = 14;
constexpr int kTitleLineHeight = 20;
constexpr int kDetailSize = 12;
constexpr int kDetailLineHeight = 16;
constexpr int kCaptionHeight = 24;
constexpr int kCaptionInset = 10;
// A row that can't be used now shows faintly.
constexpr float kDisabledOpacity = 0.4f;
// The widths of the menus that keep one.
constexpr int kNewMenuWidth = 240;
constexpr int kActionsMenuWidth = 200;
// The Space list fits its widest row between these.
constexpr int kSwitcherMinWidth = 164;
constexpr int kSwitcherMaxWidth = 240;
// How long a pointer rests on a row before its submenu opens or another
// closes, so a diagonal towards an open submenu doesn't replace it.
constexpr base::TimeDelta kFlyoutDelay = base::Milliseconds(110);
// How long the pointer may be outside a submenu and its row before it goes.
constexpr base::TimeDelta kFlyoutGrace = base::Milliseconds(165);
// The profile icon picker: eight tiles a line, each 28 square on a 30 pitch,
// six lines in all, with an 18 glyph inset 5.
constexpr int kIconColumns = 8;
constexpr int kIconLines = 6;
constexpr int kIconButton = 28;
constexpr int kIconPitch = 30;
constexpr int kIconGridInset = 8;
constexpr int kIconGlyph = 18;
constexpr int kIconGlyphInset = 5;
// The picker's ink: the current icon, the others, and a tile's fill.
constexpr SkAlpha kIconCurrentAlpha = 0xd9;
constexpr SkAlpha kIconOtherAlpha = 0x8c;
constexpr SkAlpha kIconFillLight = 0x14;
constexpr SkAlpha kIconFillDark = 0x1a;
// A Space row being dragged: how far it moves before it drags, how faint it
// shows, and the line where it would land.
constexpr int kDragThreshold = 6;
constexpr float kDragOpacity = 0.55f;
constexpr int kDropLine = 2;
constexpr int kDropInset = 10;
constexpr SkAlpha kDropAlpha = 0x99;
// The Space marks' ink before the sidebar's theme tints it.
constexpr SkColor kMarkInkLight = 0xd90a0a0a;
constexpr SkColor kMarkInkDark = 0xd9fafafa;

// The square a note's menu opens from, centred on the point asked.
constexpr int kNoteTrigger = 24;

// Sets a menu label's text size, keeping the face, at the line height the
// size goes with, drawn plainly and passing events through.
void StyleProfileMenuLabel(
    views::Label* label,
    int size,
    gfx::Font::Weight weight = gfx::Font::Weight::NORMAL) {
  label->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  label->SetElideBehavior(gfx::ELIDE_TAIL);
  label->SetAutoColorReadabilityEnabled(false);
  label->SetSubpixelRenderingEnabled(false);
  const gfx::FontList& base = label->font_list();
  label->SetFontList(
      base.Derive(size - base.GetFontSize(), gfx::Font::NORMAL, weight));
  label->SetLineHeight(size == kDetailSize ? kDetailLineHeight
                                           : kTitleLineHeight);
  label->SetCanProcessEventsWithinSubtree(false);
}

std::u16string ShortcutText(Profile* profile, int command) {
  ui::Accelerator accelerator;
  return aux::GetKeyboardShortcut(profile, command, &accelerator)
             ? accelerator.GetShortcutText()
             : std::u16string();
}

// The ink Space marks take in `view`'s window.
SkColor MarkInk(const views::View& view) {
  const views::Widget* widget = view.GetWidget();
  const bool dark = widget && widget->GetColorMode() ==
                                  ui::ColorProviderKey::ColorMode::kDark;
  return aux::SidebarInk(view, dark ? kMarkInkDark : kMarkInkLight);
}

// A Space's colour: its theme's while its data group's profile is loaded, else
// the one the directory keeps.
std::optional<SkColor> SpaceColor(
    const aux::organization::DirectorySpace& space) {
  ProfileManager* const manager = g_browser_process->profile_manager();
  Profile* const profile =
      manager ? manager->GetProfileByPath(
                    aux::organization::GroupPath(space.group))
              : nullptr;
  return profile ? aux_theme::SpaceColor(profile, space.id) : space.color;
}

// Whether a profile menu's choice may still run for `sender`: the window is
// still there with the profile it opened with, isn't closing, and the browser
// isn't quitting. An ordinary profile must also still be bound to the same
// account, with no cookie restore under way; an Incognito or Guest one only if
// `allow_off_the_record`.
bool IsCurrentProfileMenuSource(base::WeakPtr<BrowserWindowInterface> sender,
                                base::WeakPtr<Profile> source,
                                const std::string& epoch,
                                bool allow_off_the_record) {
  const UnloadController* unload =
      sender ? UnloadController::From(sender.get()) : nullptr;
  if (!sender || !source || sender->GetProfile() != source.get() ||
      !sender->GetWindow() || !unload ||
      unload->is_attempting_to_close_browser() ||
      unload->is_delete_scheduled() || browser_shutdown::HasShutdownStarted() ||
      browser_shutdown::IsTryingToQuit()) {
    return false;
  }
  if (source->IsOffTheRecord()) {
    return allow_off_the_record;
  }
  return !epoch.empty() && source->IsRegularProfile() &&
         aux::GetProfileCookieBindingEpoch(source.get()) == epoch &&
         !aux::IsProfileCookieRestorePending(source.get());
}

// Runs `then` for `browser` on the next turn, if the window is still there.
void RunForBrowser(base::WeakPtr<BrowserWindowInterface> browser,
                   base::OnceCallback<void(BrowserWindowInterface&)> then) {
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE,
      base::BindOnce(
          [](base::WeakPtr<BrowserWindowInterface> browser,
             base::OnceCallback<void(BrowserWindowInterface&)> then) {
            if (browser) {
              std::move(then).Run(*browser);
            }
          },
          std::move(browser), std::move(then)));
}

// Closes every window of an Incognito or Guest session.
void ClosePrivateWindows(BrowserWindowInterface& browser) {
  Profile* const profile = browser.GetProfile();
  if (profile && profile->IsIncognitoProfile()) {
    chrome::CloseAllBrowsersWithIncognitoProfile(profile);
  } else if (profile && profile->IsGuestSession()) {
    chrome::CloseAllBrowsersWithProfile(profile);
  }
}

// "Close N windows" for the Incognito or Guest session `profile` is in.
std::u16string ClosePrivateWindowsLabel(Profile* profile) {
  if (profile->IsIncognitoProfile()) {
    return l10n_util::GetPluralStringFUTF16(
        IDS_INCOGNITO_PROFILE_MENU_CLOSE_X_WINDOWS_BUTTON,
        static_cast<int>(ProfileBrowserCollection::GetForProfile(profile)
                             ->GetOffTheRecordBrowserCount()));
  }
  return l10n_util::GetPluralStringFUTF16(
      IDS_GUEST_PROFILE_MENU_CLOSE_X_WINDOWS_BUTTON,
      static_cast<int>(
          GlobalBrowserCollection::GetInstance()->GetGuestBrowserCount()));
}

// One row of Aux's own menus: an icon, a label and, after it, a shortcut, an
// arrow or a small button. It takes the popup's colours, and its background
// shows while it is hovered or pressed.
class AuxMenuRow : public views::Button {
  METADATA_HEADER(AuxMenuRow, views::Button)

 public:
  AuxMenuRow(PressedCallback callback,
             const ui::ImageModel& icon,
             const std::u16string& title)
      : views::Button(std::move(callback)), icon_model_(icon) {
    auto* layout = SetLayoutManager(std::make_unique<views::FlexLayout>());
    layout->SetOrientation(views::LayoutOrientation::kHorizontal)
        .SetCrossAxisAlignment(views::LayoutAlignment::kCenter);
    // The row runs to the menu's inset on every side, so its hover fill nests
    // in the menu's corner; its icon and name sit 16 in from the menu's edge.
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, kRowInset)));
    SetNotifyEnterExitOnChild(true);
    SetFocusBehavior(FocusBehavior::ALWAYS);
    GetViewAccessibility().SetName(title);

    icon_ = AddChildView(std::make_unique<views::ImageView>(icon));
    icon_->SetImageSize(gfx::Size(kRowIcon, kRowIcon));
    icon_->SetPreferredSize(gfx::Size(kRowIcon, kRowIcon));
    icon_->SetCanProcessEventsWithinSubtree(false);
    icon_->SetProperty(views::kMarginsKey,
                       gfx::Insets::TLBR(0, 0, 0, kRowGap));

    title_ = AddChildView(std::make_unique<views::Label>(title));
    StyleProfileMenuLabel(title_, kTitleSize);
    title_->SetProperty(
        views::kFlexBehaviorKey,
        views::FlexSpecification(views::MinimumFlexSizeRule::kScaleToMinimum,
                                 views::MaximumFlexSizeRule::kUnbounded));
    UpdateColors();
  }
  AuxMenuRow(const AuxMenuRow&) = delete;
  AuxMenuRow& operator=(const AuxMenuRow&) = delete;
  ~AuxMenuRow() override = default;

  // A shortcut or count, in the secondary colour, read left to right.
  views::Label* AddTrailingText(const std::u16string& text) {
    auto* label = AddChildView(std::make_unique<views::Label>(text));
    StyleProfileMenuLabel(label, kDetailSize);
    label->SetDirectionalityMode(gfx::DIRECTIONALITY_FORCE_LTR);
    label->SetProperty(views::kMarginsKey,
                       gfx::Insets::TLBR(0, kRowGap, 0, 0));
    trailing_text_ = label;
    UpdateColors();
    return label;
  }

  // The arrow of a row that opens a submenu, or a mark such as the current
  // Space's.
  views::ImageView* AddTrailingIcon(const gfx::VectorIcon& icon) {
    trailing_icon_ = &icon;
    auto* image = AddChildView(std::make_unique<views::ImageView>());
    image->SetCanProcessEventsWithinSubtree(false);
    image->SetProperty(views::kMarginsKey,
                       gfx::Insets::TLBR(0, kRowGap, 0, 0));
    trailing_image_ = image;
    UpdateColors();
    return image;
  }

  // A small round button of its own at the row's end.
  views::ImageButton* AddTrailingButton(const gfx::VectorIcon& icon,
                                        PressedCallback callback,
                                        const std::u16string& tooltip) {
    auto button = views::CreateVectorImageButton(std::move(callback));
    button->SetImageModel(
        views::Button::STATE_NORMAL,
        ui::ImageModel::FromVectorIcon(icon, ui::kColorSysOnSurfaceSubtle,
                                       kRowButtonIcon));
    button->GetViewAccessibility().SetName(tooltip);
    button->SetTooltipText(tooltip);
    views::InstallCircleHighlightPathGenerator(button.get());
    views::InkDrop::Get(button.get())->SetBaseColor(ui::kColorSysOnSurfaceSubtle);
    return AddChildView(std::move(button));
  }

  // A row with a submenu: the arrow after it.
  void SetSubmenu() {
    submenu_ = true;
    AddTrailingIcon(vector_icons::kKeyboardArrowRightFlippableIcon);
  }
  bool submenu() const { return submenu_; }

  // A row that can't be used now, shown faintly.
  void Dim() {
    SetEnabled(false);
    SetPaintToLayer();
    layer()->SetFillsBoundsOpaquely(false);
    layer()->SetOpacity(kDisabledOpacity);
  }

  // A header over the button that opened the menu wears that button's own
  // title: its name, marks and chevron where the button laid them out,
  // compact or elided names included, so the menu can grow to the right
  // without moving them. A button with no title keeps the row's.
  void MatchTriggerTitle(views::View& trigger) {
    auto face = std::make_unique<views::View>();
    bool has_title = false;
    for (views::View* child : trigger.children()) {
      if (!child->GetVisible() || child->bounds().IsEmpty()) {
        continue;
      }
      views::View* copy = nullptr;
      if (auto* text = views::AsViewClass<views::Label>(child)) {
        auto* label = face->AddChildView(
            std::make_unique<views::Label>(std::u16string(text->GetText())));
        label->SetHorizontalAlignment(text->GetHorizontalAlignment());
        label->SetFontList(text->font_list());
        label->SetLineHeight(text->GetLineHeight());
        label->SetSubpixelRenderingEnabled(false);
        label->SetEnabledColor(ui::kColorMenuItemForeground);
        GetViewAccessibility().SetName(std::u16string(text->GetText()));
        has_title = true;
        copy = label;
      } else if (auto* icon = views::AsViewClass<views::ImageView>(child)) {
        auto* image = face->AddChildView(
            std::make_unique<views::ImageView>(icon->GetImageModel()));
        image->SetImageSize(icon->size());
        copy = image;
      }
      if (copy) {
        copy->SetBoundsRect(child->bounds());
      }
    }
    if (!has_title) {
      return;
    }
    face->SetPreferredSize(trigger.size());
    face->SetCanProcessEventsWithinSubtree(false);
    face->SetProperty(
        views::kFlexBehaviorKey,
        views::FlexSpecification(views::MinimumFlexSizeRule::kScaleToMinimum,
                                 views::MaximumFlexSizeRule::kUnbounded));
    SetBorder(views::CreateEmptyBorder(gfx::Insets()));
    icon_->SetVisible(false);
    title_->SetVisible(false);
    AddChildView(std::move(face));
  }

  // A panel hung from the row (a submenu, the icon grid) sits beyond the
  // row's menu, clear of its outline by the menu's gutter, not over its inset.
  gfx::Rect GetAnchorBoundsInScreen() const override {
    gfx::Rect row = GetBoundsInScreen();
    if (const views::Widget* widget = GetWidget()) {
      const gfx::Rect panel = widget->GetClientAreaBoundsInScreen();
      row.set_x(panel.x() - 2);
      row.set_width(panel.width() + 4);
    }
    return row;
  }

  // Runs once the pointer has rested on the row. Crossing it on the way
  // sideways to a submenu doesn't count.
  void SetHoverCallback(base::RepeatingClosure hovered) {
    hovered_ = std::move(hovered);
  }

 protected:
  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override {
    return gfx::Size(
        views::Button::CalculatePreferredSize(available_size).width(),
        kRowHeight);
  }
  void OnMouseEntered(const ui::MouseEvent& event) override {
    views::Button::OnMouseEntered(event);
    hover_point_ = event.location();
    if (hovered_) {
      hover_.Start(FROM_HERE, kFlyoutDelay, hovered_);
    }
  }
  void OnMouseMoved(const ui::MouseEvent& event) override {
    views::Button::OnMouseMoved(event);
    const gfx::Vector2d delta = event.location() - hover_point_;
    hover_point_ = event.location();
    // Moving sideways across the row towards a submenu restarts the wait;
    // moving along the menu or stopping keeps it short.
    if (hover_.IsRunning() && std::abs(delta.x()) > std::abs(delta.y())) {
      hover_.Reset();
    }
  }
  void OnMouseExited(const ui::MouseEvent& event) override {
    hover_.Stop();
    views::Button::OnMouseExited(event);
  }
  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    UpdateColors();
  }
  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    UpdateBackground();
  }

 private:
  void UpdateBackground() {
    if (!GetWidget()) {
      return;
    }
    const aux::PopupSurface surface = aux::GetPopupSurface(*this);
    if (GetState() == STATE_PRESSED) {
      SetBackground(views::CreateRoundedRectBackground(surface.row_pressed,
                                                       aux::PopupRowRadius()));
    } else if (GetState() == STATE_HOVERED) {
      SetBackground(views::CreateRoundedRectBackground(surface.row,
                                                       aux::PopupRowRadius()));
    } else {
      SetBackground(nullptr);
    }
  }

  void UpdateColors() {
    if (!GetWidget()) {
      return;
    }
    UpdateBackground();
    const aux::PopupSurface surface = aux::GetPopupSurface(*this);
    title_->SetEnabledColor(surface.text);
    if (icon_model_.IsVectorIcon()) {
      const ui::VectorIconModel& vector = icon_model_.GetVectorIcon();
      icon_->SetImage(ui::ImageModel::FromVectorIcon(
          *vector.vector_icon(), surface.secondary, kRowIcon,
          vector.badge_icon()));
    }
    if (trailing_text_) {
      trailing_text_->SetEnabledColor(surface.secondary);
    }
    if (trailing_image_ && trailing_icon_) {
      trailing_image_->SetImage(ui::ImageModel::FromVectorIcon(
          *trailing_icon_, surface.secondary, kRowIcon));
    }
  }

  const ui::ImageModel icon_model_;
  raw_ptr<views::ImageView> icon_ = nullptr;
  raw_ptr<views::Label> title_ = nullptr;
  raw_ptr<views::Label> trailing_text_ = nullptr;
  raw_ptr<views::ImageView> trailing_image_ = nullptr;
  raw_ptr<const gfx::VectorIcon> trailing_icon_ = nullptr;
  bool submenu_ = false;
  base::RepeatingClosure hovered_;
  base::OneShotTimer hover_;
  gfx::Point hover_point_;
};

BEGIN_METADATA(AuxMenuRow)
END_METADATA

// A menu as wide as its widest row, between `minimum` and `maximum`.
int CompactMenuWidth(const views::View& rows, int minimum, int maximum) {
  int widest = 0;
  for (const views::View* row : rows.children()) {
    if (const views::LayoutManager* layout = row->GetLayoutManager()) {
      widest = std::max(widest, layout->GetPreferredSize(row).width());
    }
  }
  return std::clamp(widest + 2 * aux::kPopupInset, minimum, maximum);
}

ui::ImageModel RowIcon(const gfx::VectorIcon& icon) {
  return ui::ImageModel::FromVectorIcon(icon, ui::kColorSysOnSurfaceSubtle,
                                        kRowIcon);
}

// A menu's small caption: what it holds, or why it holds nothing.
class AuxProfileMenuCaption : public views::Label {
  METADATA_HEADER(AuxProfileMenuCaption, views::Label)

 public:
  explicit AuxProfileMenuCaption(const std::u16string& text)
      : views::Label(text) {
    StyleProfileMenuLabel(this, kDetailSize, gfx::Font::Weight::MEDIUM);
    SetPreferredSize(gfx::Size(0, kCaptionHeight));
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, kCaptionInset)));
  }

 protected:
  void OnThemeChanged() override {
    views::Label::OnThemeChanged();
    SetEnabledColor(aux::GetPopupSurface(*this).secondary);
  }
};

BEGIN_METADATA(AuxProfileMenuCaption)
END_METADATA

// The space between two groups of rows.
void AddMenuGap(views::View* menu) {
  menu->AddChildView(std::make_unique<views::View>())
      ->SetPreferredSize(gfx::Size(0, kMenuGap));
}

// The hairline between a menu's sections.
void AddMenuDivider(views::View* menu) {
  auto* separator = menu->AddChildView(std::make_unique<views::Separator>());
  separator->SetColorId(ui::kColorMenuSeparator);
  separator->SetProperty(views::kMarginsKey,
                         gfx::Insets::VH(kDividerMargin, 0));
}

std::unique_ptr<views::View> MenuColumn(gfx::Insets insets = {}) {
  auto column = std::make_unique<views::View>();
  column->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kVertical, insets));
  return column;
}

// Whether `window` is `menu`'s, or a bubble hung from it, however deep.
bool InMenuChain(const views::Widget* menu, gfx::NativeWindow window) {
  for (views::Widget* widget = views::Widget::GetWidgetForNativeWindow(window);
       widget;) {
    if (widget == menu) {
      return true;
    }
    views::WidgetDelegate* delegate = widget->widget_delegate();
    views::BubbleDialogDelegate* bubble =
        delegate ? delegate->AsBubbleDialogDelegate() : nullptr;
    views::View* anchor = bubble ? bubble->GetAnchorView() : nullptr;
    widget = anchor ? anchor->GetWidget() : nullptr;
  }
  return false;
}

// Closes a flyout once the pointer has left both it and the row that opened
// it. Neither window hears a dependable exit as the pointer crosses into the
// other, so this follows the pointer itself, and a diagonal towards the
// flyout gets time to cross the rows on its way.
class FlyoutExit final : public ui::EventObserver {
 public:
  FlyoutExit() = default;
  FlyoutExit(const FlyoutExit&) = delete;
  FlyoutExit& operator=(const FlyoutExit&) = delete;
  ~FlyoutExit() override = default;

  // Watches the row `top` down `anchor` and `child`, and runs `close` once the
  // pointer has settled outside both.
  void Watch(views::View& anchor,
             base::WeakPtr<views::Widget> child,
             int top,
             base::OnceClosure close) {
    Stop();
    if (!child || !anchor.GetWidget()) {
      return;
    }
    anchor_.SetView(&anchor);
    top_ = top;
    child_ = std::move(child);
    close_ = std::move(close);
    last_point_ = display::Screen::Get()->GetCursorScreenPoint();
    monitor_ = views::EventMonitor::CreateApplicationMonitor(
        this, anchor.GetWidget()->GetNativeWindow(),
        {ui::EventType::kMouseMoved, ui::EventType::kMouseDragged,
         ui::EventType::kMouseExited});
  }

  void Stop() {
    delay_.Stop();
    monitor_.reset();
    close_.Reset();
    anchor_.SetView(nullptr);
    child_.reset();
  }

 private:
  gfx::Rect Row() const {
    gfx::Rect row = anchor_.view()->GetBoundsInScreen();
    row.set_y(row.y() + top_);
    row.set_height(kRowHeight);
    return row;
  }

  bool Watching() const {
    return child_ && !child_->IsClosed() && anchor_.view();
  }

  bool Inside(const gfx::Point& point) const {
    return Watching() &&
           (child_->GetWindowBoundsInScreen().Contains(point) ||
            Row().Contains(point));
  }

  // Moving mostly sideways towards the flyout's near edge, within the span of
  // the row and the flyout, on whichever side the flyout opened.
  bool Approaching(const gfx::Point& point) const {
    if (!Watching()) {
      return false;
    }
    const gfx::Rect child = child_->GetWindowBoundsInScreen();
    const gfx::Rect row = Row();
    if (!gfx::UnionRects(row, child).Contains(point)) {
      return false;
    }
    const int dx = point.x() - last_point_.x();
    if (std::abs(dx) <= std::abs(point.y() - last_point_.y())) {
      return false;
    }
    return child.CenterPoint().x() > row.CenterPoint().x()
               ? dx > 0 && point.x() < child.x()
               : dx < 0 && point.x() >= child.right();
  }

  // ui::EventObserver:
  void OnEvent(const ui::Event& event) override {
    const gfx::Point point = monitor_->GetLastMouseLocation();
    if (Inside(point)) {
      delay_.Stop();
    } else if (!delay_.IsRunning() || Approaching(point)) {
      delay_.Start(FROM_HERE, kFlyoutGrace, this, &FlyoutExit::Check);
    }
    last_point_ = point;
  }

  void Check() {
    display::Screen* screen = display::Screen::Get();
    const gfx::Point point = screen->GetCursorScreenPoint();
    if (Inside(point) ||
        (child_ &&
         InMenuChain(child_.get(), screen->GetWindowAtScreenPoint(point)))) {
      return;
    }
    base::OnceClosure close = std::move(close_);
    Stop();
    std::move(close).Run();
  }

  views::ViewTracker anchor_;
  int top_ = 0;
  gfx::Point last_point_;
  base::WeakPtr<views::Widget> child_;
  base::OnceClosure close_;
  std::unique_ptr<views::EventMonitor> monitor_;
  base::OneShotTimer delay_;
};

// Every popup here: a glass pane of rows that closes on a press anywhere
// outside it and its submenu, on Escape, or once neither it nor its submenu is
// the active window. `closed` runs as it goes.
class MenuPopup;

// A menu's window and the menu it shows, kept together: the window closes as
// any bubble's does, and once it is gone both go, the window first.
class MenuWindow final : public views::WidgetObserver {
 public:
  static views::Widget* Create(std::unique_ptr<MenuPopup> menu);
  ~MenuWindow() override;

 private:
  explicit MenuWindow(std::unique_ptr<MenuPopup> menu);

  // views::WidgetObserver:
  void OnWidgetDestroyed(views::Widget* widget) override {
    observation_.Reset();
    base::SingleThreadTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE,
                                                                  this);
  }

  std::unique_ptr<MenuPopup> menu_;
  std::unique_ptr<views::Widget> widget_;
  base::ScopedObservation<views::Widget, views::WidgetObserver> observation_{
      this};
};

class MenuPopup : public aux::AuxMenuBubble, public views::WidgetObserver {
 public:
  MenuPopup(BrowserWindowInterface* browser,
            views::View* anchor,
            views::BubbleBorder::Arrow arrow,
            base::OnceClosure closed = {})
      : aux::AuxMenuBubble(anchor, arrow),
        browser_(browser ? browser->GetWeakPtr()
                         : base::WeakPtr<BrowserWindowInterface>()),
        closed_(std::move(closed)) {
    set_margins(gfx::Insets(aux::kPopupInset));
    SetShowCloseButton(false);
    SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
    set_close_on_deactivate(false);
    // A submenu opens beside its row and may run past the browser window's
    // bottom: it is kept on the screen, not inside the window.
    if (arrow == views::BubbleBorder::LEFT_TOP ||
        arrow == views::BubbleBorder::RIGHT_TOP) {
      SetUseAnchorWindowBounds(false);
    }
    rows_ = SetContentsView(MenuColumn());
    RegisterWindowClosingCallback(
        base::BindOnce(&MenuPopup::OnClosing, base::Unretained(this)));
    monitor_ = std::make_unique<aux::MouseDownMonitor>(base::BindRepeating(
        &MenuPopup::OnPress, weak_.GetWeakPtr()));
  }
  MenuPopup(const MenuPopup&) = delete;
  MenuPopup& operator=(const MenuPopup&) = delete;
  ~MenuPopup() override {
    if (flyout_) {
      flyout_->Close();
    }
  }

  // Shows the popup in its own window, and returns that window. A `toggle`
  // becomes the control that closes it again, before it shows.
  static views::Widget* Show(std::unique_ptr<MenuPopup> popup,
                             bool activate = true,
                             views::View* toggle = nullptr) {
    MenuPopup* menu = popup.get();
    views::Widget* widget = MenuWindow::Create(std::move(popup));
    menu->observation_.Observe(widget);
    if (toggle) {
      aux::SetPopupToggle(*toggle, *widget);
    }
    if (activate) {
      widget->Show();
    } else {
      widget->ShowInactive();
    }
    return widget;
  }

  BrowserWindowInterface* browser() { return browser_.get(); }
  views::View* rows() { return rows_; }

  // Closes this menu with every menu it hangs from.
  void CloseMenu() {
    if (parent_) {
      parent_->CloseMenu();
      return;
    }
    if (views::Widget* widget = GetWidget()) {
      widget->Close();
    }
  }

  // Closes this submenu alone, handing the keyboard back to the menu it hangs
  // from.
  void ReturnToParent() {
    if (parent_) {
      parent_->CloseChildMenu();
    } else {
      CloseMenu();
    }
  }

  // Closes the submenu, first making this menu the active one again while the
  // submenu still keeps it open.
  void CloseChildMenu() {
    if (flyout_ && !flyout_->IsClosed()) {
      if (views::Widget* widget = GetWidget(); widget && !widget->IsClosed()) {
        widget->Activate();
      }
    }
    CloseFlyout();
  }

  // Makes `row` open `make`'s submenu beside it when it is pressed and, if
  // `hover`, when the pointer rests on it; the submenu then goes once the
  // pointer has left it and the row.
  using FlyoutFactory =
      base::RepeatingCallback<std::unique_ptr<MenuPopup>(AuxMenuRow& row)>;
  void SetFlyout(AuxMenuRow& row, FlyoutFactory make, bool hover = true) {
    SetWidgetFlyout(
        row,
        base::BindRepeating(
            [](MenuPopup* menu, const FlyoutFactory& make,
               AuxMenuRow& row) -> base::WeakPtr<views::Widget> {
              std::unique_ptr<MenuPopup> popup = make.Run(row);
              return popup ? menu->ShowChild(row, std::move(popup)) : nullptr;
            },
            base::Unretained(this), std::move(make)),
        hover);
  }

  // As SetFlyout, for a submenu that shows its own window (a picker).
  using WidgetFlyout =
      base::RepeatingCallback<base::WeakPtr<views::Widget>(AuxMenuRow& row)>;
  void SetWidgetFlyout(AuxMenuRow& row, WidgetFlyout make, bool hover = true) {
    row.SetSubmenu();
    flyouts_[&row] = Flyout{std::move(make), hover};
    const base::RepeatingClosure open = base::BindRepeating(
        &MenuPopup::OpenFlyout, base::Unretained(this), base::Unretained(&row));
    row.SetCallback(open);
    if (hover) {
      row.SetHoverCallback(open);
    }
  }

  // Lets `row`'s submenu take over an open submenu that can also be refilled,
  // in the same window, rather than closing it and opening another. `refill`
  // fills the open one for `row`, or says it can't.
  using FlyoutRefill =
      base::RepeatingCallback<bool(AuxMenuRow& row, MenuPopup& open)>;
  void SetFlyoutRefill(AuxMenuRow& row, FlyoutRefill refill) {
    flyouts_[&row].refill = std::move(refill);
  }

  // Shows `popup` as this menu's submenu, beside `anchor`.
  base::WeakPtr<views::Widget> ShowChild(views::View& anchor,
                                         std::unique_ptr<MenuPopup> popup) {
    MenuPopup* child = popup.get();
    child->parent_ = weak_.GetWeakPtr();
    child->monitor_.reset();
    views::Widget* widget = Show(std::move(popup));
    aux::RevealFromAnchor(anchor, *widget);
    child_ = child->weak_.GetWeakPtr();
    return widget->GetWeakPtr();
  }

  // Shows `popup`, placed by itself, in place of any submenu.
  views::Widget* OpenChild(std::unique_ptr<MenuPopup> popup,
                           views::View* toggle = nullptr) {
    CloseFlyout();
    MenuPopup* child = popup.get();
    child->parent_ = weak_.GetWeakPtr();
    child->monitor_.reset();
    views::Widget* widget = Show(std::move(popup), /*activate=*/true, toggle);
    child_ = child->weak_.GetWeakPtr();
    flyout_ = widget->GetWeakPtr();
    return widget;
  }

  // Resting the pointer on `row` closes any submenu.
  void WatchHover(AuxMenuRow& row) {
    row.SetHoverCallback(
        base::BindRepeating(&MenuPopup::CloseFlyout, base::Unretained(this)));
  }

  void OpenFlyout(AuxMenuRow* row) {
    auto it = flyouts_.find(row);
    if (it == flyouts_.end()) {
      return;
    }
    if (flyout_ && flyout_row_ == row && !flyout_->IsClosed()) {
      // A pressed-open submenu comes to the front again.
      if (!it->second.hover) {
        flyout_->Activate();
      }
      return;
    }
    if (RefillFlyout(*row, it->second)) {
      return;
    }
    CloseFlyout();
    flyout_ = it->second.make.Run(*row);
    if (!flyout_) {
      return;
    }
    flyout_row_ = row;
    if (it->second.hover) {
      exit_.Watch(*row, flyout_, 0,
                  base::BindOnce(&MenuPopup::CloseFlyout, weak_.GetWeakPtr()));
    }
  }

  // Hides the submenu at once; its window goes once nothing of it is running.
  void CloseFlyout() {
    exit_.Stop();
    flyout_row_ = nullptr;
    child_ = nullptr;
    if (views::Widget* flyout = std::exchange(flyout_, nullptr).get()) {
      flyout->Hide();
      flyout->Close();
    }
  }

  // Which side a submenu opens on.
  views::BubbleBorder::Arrow FlyoutArrow() const {
    return leading_flyouts_ ? views::BubbleBorder::RIGHT_TOP
                            : views::BubbleBorder::LEFT_TOP;
  }
  void set_leading_flyouts(bool leading) { leading_flyouts_ = leading; }

 protected:
  // A submenu has no inset of its own; its rows sit in a column that has.
  void UseFlyoutInsets() {
    set_margins(gfx::Insets());
    rows_ = rows_->AddChildView(MenuColumn());
    rows_->SetBorder(views::CreateEmptyBorder(aux::kPopupInset));
  }

  // As the window closes.
  virtual void OnClosing() {
    if (closed_) {
      std::move(closed_).Run();
    }
  }

 private:
  struct Flyout {
    WidgetFlyout make;
    bool hover = true;
    FlyoutRefill refill;
  };

  // Moves the open submenu to `row` with `row`'s rows, when both can be.
  bool RefillFlyout(AuxMenuRow& row, const Flyout& next) {
    if (!next.refill || !child_ || !flyout_ || !flyout_row_ ||
        flyout_->IsClosed() || !flyout_->IsVisible()) {
      return false;
    }
    auto open = flyouts_.find(flyout_row_);
    if (open == flyouts_.end() || !open->second.refill ||
        !next.refill.Run(row, *child_)) {
      return false;
    }
    exit_.Stop();
    flyout_row_ = &row;
    if (next.hover) {
      exit_.Watch(row, flyout_, 0,
                  base::BindOnce(&MenuPopup::CloseFlyout, weak_.GetWeakPtr()));
    }
    return true;
  }

  // views::WidgetObserver:
  void OnWidgetActivationChanged(views::Widget* widget, bool active) override {
    if (!active && !widget->IsClosed()) {
      base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
          FROM_HERE,
          base::BindOnce(&MenuPopup::CloseIfInactive, weak_.GetWeakPtr()));
    }
  }
  void OnWidgetDestroying(views::Widget* widget) override {
    observation_.Reset();
  }

  // The root menu, with any submenu: still open while one of them is active.
  bool ChainActive() const {
    const views::Widget* widget = GetWidget();
    if (widget && widget->IsActive()) {
      return true;
    }
    if (!flyout_) {
      return false;
    }
    return child_ ? child_->ChainActive() : flyout_->IsActive();
  }

  void CloseIfInactive() {
    MenuPopup* root = this;
    while (root->parent_) {
      root = root->parent_.get();
    }
    if (!root->ChainActive()) {
      root->CloseMenu();
    }
  }

  bool Contains(const gfx::Point& screen) const {
    const views::Widget* widget = GetWidget();
    if (widget && widget->GetWindowBoundsInScreen().Contains(screen)) {
      return true;
    }
    if (child_) {
      return child_->Contains(screen);
    }
    return flyout_ && flyout_->GetWindowBoundsInScreen().Contains(screen);
  }

  void OnPress(gfx::NativeWindow window, const gfx::Point& screen) {
    if (!Contains(screen)) {
      CloseMenu();
    }
  }

  base::WeakPtr<BrowserWindowInterface> browser_;
  base::OnceClosure closed_;
  raw_ptr<views::View> rows_ = nullptr;
  std::unique_ptr<aux::MouseDownMonitor> monitor_;
  std::map<AuxMenuRow*, Flyout> flyouts_;
  raw_ptr<AuxMenuRow> flyout_row_ = nullptr;
  base::WeakPtr<views::Widget> flyout_;
  FlyoutExit exit_;
  // The submenu, when it is one of these menus.
  base::WeakPtr<MenuPopup> child_;
  base::WeakPtr<MenuPopup> parent_;
  bool leading_flyouts_ = false;
  base::ScopedObservation<views::Widget, views::WidgetObserver> observation_{
      this};
  base::WeakPtrFactory<MenuPopup> weak_{this};
};

views::Widget* MenuWindow::Create(std::unique_ptr<MenuPopup> menu) {
  return (new MenuWindow(std::move(menu)))->widget_.get();
}

MenuWindow::MenuWindow(std::unique_ptr<MenuPopup> menu)
    : menu_(std::move(menu)),
      widget_(views::BubbleDialogDelegate::CreateBubble(menu_.get())) {
  observation_.Observe(widget_.get());
}

MenuWindow::~MenuWindow() {
  widget_.reset();
  menu_.reset();
}

// A submenu beside a row of another menu.
class SidebarFlyout : public MenuPopup {
 public:
  SidebarFlyout(BrowserWindowInterface* browser,
                AuxMenuRow& row,
                views::BubbleBorder::Arrow arrow)
      : MenuPopup(browser, &row, arrow) {
    UseFlyoutInsets();
  }

  // Beside the row, from its top.
  gfx::Rect GetAnchorRect() const override {
    gfx::Rect rect = aux::AuxMenuBubble::GetAnchorRect();
    rect.set_height(0);
    return rect;
  }

  // A row of the submenu that runs `run` once everything has closed.
  AuxMenuRow* AddAction(const ui::ImageModel& icon,
                        int label,
                        base::OnceClosure run) {
    return rows()->AddChildView(std::make_unique<AuxMenuRow>(
        base::BindRepeating(&SidebarFlyout::Run, base::Unretained(this),
                            base::OwnedRef(std::move(run))),
        icon, l10n_util::GetStringUTF16(label)));
  }

  void set_run(base::RepeatingCallback<void(base::OnceClosure)> run) {
    run_ = std::move(run);
  }

  // Empties the submenu for new rows, moved beside `row`.
  void ClearRows(AuxMenuRow& row) {
    rows()->RemoveAllChildViews();
    if (GetAnchorView() != &row) {
      SetAnchorView(&row);
    }
  }

  // Fits the window to its rows, `width` wide.
  void Fit(int width) {
    set_fixed_width(width);
    if (GetWidget()) {
      SizeToContents();
    }
  }

 private:
  void Run(base::OnceClosure& action) {
    if (action && run_) {
      run_.Run(std::move(action));
    }
  }

  base::RepeatingCallback<void(base::OnceClosure)> run_;
};

// ----------------------------------------------------------------------------
// The New menu.

// The New menu's rows: its key in the menu requests, the label, the window
// command it runs (none for the two that open a page) and its group.
struct NewItem {
  std::string_view key;
  int label;
  int command;
  raw_ptr<const gfx::VectorIcon> icon;
  int group;
};

std::vector<NewItem> NewItems(BrowserWindowInterface& browser) {
  const bool chat = aux::CanOpenNewChat(browser);
  const bool live = aux::experiments::IsOn(
      browser.GetProfile(), aux::experiments::Experiment::kLiveFolders);
  std::vector<NewItem> items;
  items.push_back({"tab", IDS_AUX_NEW_TAB, IDC_NEW_TAB, &kNewMenuTabIcon, 0});
  items.push_back({"little", IDS_AUX_NEW_MENU_LITTLE_AUX, aux::kAuxQuickWindow,
                   &kNewMenuLittleAuxIcon, 0});
  items.push_back({"split", IDS_AUX_NEW_MENU_SPLIT, IDC_NEW_SPLIT_TAB,
                   &kNewMenuSplitIcon, 0});
  items.push_back({"stacked", IDS_AUX_MENU_SPLIT_STACKED,
                   aux::kAuxSplitPaneStacked, &kNewMenuStackedIcon, 0});
  items.push_back({"chat", IDS_AUX_NEW_CHAT, IDC_AUX_OPEN_NEW_CHAT,
                   &kNewMenuChatIcon, 1});
  if (chat) {
    items.push_back({"terminal", IDS_AUX_NEW_MENU_TERMINAL, 0,
                     &kNewMenuTerminalIcon, 1});
  }
  items.push_back({"space", IDS_AUX_NEW_SPACE, aux::kAuxNewSpace,
                   &kNewMenuSpaceIcon, 2});
  items.push_back({"folder", IDS_AUX_NEW_MENU_FOLDER, aux::kAuxNewFolder,
                   &kNewMenuFolderIcon, 2});
  if (live) {
    items.push_back({"live", IDS_AUX_NEW_MENU_LIVE_FOLDER,
                     aux::kAuxNewLiveFolder, &kLiveFeedIcon, 2});
  }
  if (chat) {
    items.push_back(
        {"widget", IDS_AUX_NEW_MENU_WIDGET, 0, &kNewMenuWidgetIcon, 2});
  }
  return items;
}

bool NewItemEnabled(BrowserWindowInterface& browser, const NewItem& item) {
  return !item.command || chrome::IsCommandEnabled(&browser, item.command);
}

// Runs a New item as the person chose it: a command if the window still
// allows it, else the page it opens.
void RunNewItem(BrowserWindowInterface& browser, const NewItem& item) {
  if (item.key == "terminal") {
    aux::OpenAccountRoute(
        browser,
        "/terminal/" + base::Uuid::GenerateRandomV4().AsLowercaseString());
    return;
  }
  if (item.key == "widget") {
    aux::OpenAccountRoute(browser, "/settings/experiments/widgets?create=1");
    return;
  }
  if (chrome::IsCommandEnabled(&browser, item.command)) {
    chrome::ExecuteCommand(&browser, item.command);
  }
}

// A row for a New item, its shortcut after it.
AuxMenuRow* AddCommandItem(views::View& menu,
                           BrowserWindowInterface& browser,
                           const NewItem& item,
                           views::Button::PressedCallback callback) {
  auto* row = menu.AddChildView(std::make_unique<AuxMenuRow>(
      std::move(callback), RowIcon(*item.icon),
      l10n_util::GetStringUTF16(item.label)));
  if (item.command) {
    if (const std::u16string shortcut =
            ShortcutText(browser.GetProfile(), item.command);
        !shortcut.empty()) {
      row->AddTrailingText(shortcut);
    }
  }
  if (!NewItemEnabled(browser, item)) {
    row->Dim();
  }
  return row;
}

// The same first row in the Desk menu and the native fallback. Close
// before handing focus to the editor or to a new panel in the browser.
void AddCompactActions(views::View& host, BrowserWindowInterface& browser) {
  enum class Action { kNewTab, kCopy, kSite };
  auto run = [](base::WeakPtr<BrowserWindowInterface> window, Action action) {
    if (!window) {
      return;
    }
    auto* view = BrowserView::GetBrowserViewForBrowser(window.get());
    if (action == Action::kSite) {
      if (view && view->GetLocationBarView()) {
        view->GetLocationBarView()->ShowAuxSitePanel();
      }
    } else if (action == Action::kNewTab) {
      RunAuxNewMenuItem(*window, "tab");
    } else {
      chrome::ExecuteCommand(window.get(), IDC_COPY_URL);
    }
  };
  auto callback = [&](Action action) {
    return base::BindRepeating(
        [](views::View* owner, base::RepeatingClosure invoke) {
          if (auto* widget = owner->GetWidget(); widget && !widget->IsClosed()) {
            widget->Close();
            base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
                FROM_HERE, std::move(invoke));
          }
        },
        base::Unretained(&host),
        base::RepeatingClosure(base::BindRepeating(run, browser.GetWeakPtr(), action)));
  };
  auto* row = host.AddChildView(std::make_unique<AuxMenuRow>(
      callback(Action::kNewTab),
      ui::ImageModel::FromVectorIcon(kPrimaryNewTabIcon, ui::kColorSysOnSurfaceSubtle, 16),
      l10n_util::GetStringUTF16(IDS_AUX_NEW_TAB)));
  auto* contents = browser.GetTabStripModel()->GetActiveWebContents();
  if (contents && contents->GetLastCommittedURL().SchemeIsHTTPOrHTTPS()) {
    row->AddTrailingButton(vector_icons::kLinkIcon, callback(Action::kCopy),
                           l10n_util::GetStringUTF16(IDS_AUX_SITE_COPY_LINK))
        ->SetPreferredSize(gfx::Size(28, 28));
  }
  row->AddTrailingButton(vector_icons::kTuneIcon, callback(Action::kSite),
                         l10n_util::GetStringUTF16(IDS_AUX_SITE_CONTROLS))
      ->SetPreferredSize(gfx::Size(28, 28));
  AddMenuDivider(&host);
}

std::unique_ptr<views::View> CompactMenuBody(BrowserWindowInterface& browser,
                                             std::unique_ptr<views::View> page) {
  auto body = std::make_unique<views::View>();
  body->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kVertical));
  auto* header = body->AddChildView(std::make_unique<views::View>());
  header->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kVertical, gfx::Insets::TLBR(4, 4, 0, 4)));
  AddCompactActions(*header, browser);
  body->AddChildView(std::move(page));
  return body;
}

// The sidebar footer's + menu. Its last row is its own header, over the
// control that opened it.
class AuxNewMenu final : public MenuPopup {
 public:
  AuxNewMenu(BrowserWindowInterface* browser, views::View* anchor, bool below)
      : MenuPopup(browser, anchor, below ? views::BubbleBorder::TOP_RIGHT
                                         : views::BubbleBorder::BOTTOM_LEFT),
        below_(below) {
    set_fixed_width(kNewMenuWidth);
    if (below_) {
      AddCompactActions(*rows(), *browser);
    }
    int group = 0;
    for (const NewItem& item : NewItems(*browser)) {
      if (below_ && item.key == "tab") {
        continue;
      }
      if (item.group != group) {
        AddMenuGap(rows());
        group = item.group;
      }
      AddCommandItem(*rows(), *browser, item,
                     base::BindRepeating(&AuxNewMenu::Run,
                                         base::Unretained(this),
                                         std::string(item.key)));
    }
    if (below_) {
      return;
    }
    AddMenuDivider(rows());
    rows()->AddChildView(std::make_unique<AuxMenuRow>(
        base::BindRepeating(&AuxNewMenu::CloseMenu, base::Unretained(this)),
        RowIcon(kPrimaryNewTabIcon),
        l10n_util::GetStringUTF16(IDS_AUX_NEW_MENU)));
  }

  gfx::Rect GetAnchorRect() const override {
    if (below_) {
      return aux::AuxMenuBubble::GetAnchorRect();
    }
    const gfx::Point center =
        aux::AuxMenuBubble::GetAnchorRect().CenterPoint();
    return gfx::Rect(center.x() - kNewMenuAnchorWidth / 2,
                     center.y() + kNewMenuAnchorDrop, kNewMenuAnchorWidth, 1);
  }

 private:
  const bool below_;

  // Where the header row lands over the + control.
  static constexpr int kNewMenuAnchorWidth = 48;
  static constexpr int kNewMenuAnchorDrop = 19;

  void Run(const std::string& key) {
    CloseMenu();
    if (BrowserWindowInterface* window = browser()) {
      RunAuxNewMenuItem(*window, key);
    }
  }
};

// ----------------------------------------------------------------------------
// The Spaces list.

class AuxSpaceListContainer;

// One Space in the list: its mark, its name, a mark if it is this window's,
// its shortcut, and its ⋯ menu. A press opens it; dragging it reorders the
// list.
class AuxSpaceRow : public views::Button {
  METADATA_HEADER(AuxSpaceRow, views::Button)

 public:
  AuxSpaceRow(AuxSpaceListContainer& list,
              aux::organization::DirectorySpace space,
              const std::u16string& tooltip,
              const std::u16string& shortcut,
              bool current);
  AuxSpaceRow(const AuxSpaceRow&) = delete;
  AuxSpaceRow& operator=(const AuxSpaceRow&) = delete;
  ~AuxSpaceRow() override = default;

  const aux::organization::DirectorySpace& space() const { return space_; }
  views::View* more() { return more_; }

 protected:
  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override {
    return gfx::Size(
        views::Button::CalculatePreferredSize(available_size).width(),
        kRowHeight);
  }
  bool OnMousePressed(const ui::MouseEvent& event) override;
  bool OnMouseDragged(const ui::MouseEvent& event) override;
  void OnMouseReleased(const ui::MouseEvent& event) override;
  void OnMouseCaptureLost() override;
  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    UpdateBackground();
  }
  void OnThemeChanged() override;

 private:
  void UpdateBackground() {
    if (!GetWidget()) {
      return;
    }
    const aux::PopupSurface surface = aux::GetPopupSurface(*this);
    if (GetState() == STATE_PRESSED) {
      SetBackground(views::CreateRoundedRectBackground(surface.row_pressed,
                                                       aux::PopupRowRadius()));
    } else if (GetState() == STATE_HOVERED) {
      SetBackground(views::CreateRoundedRectBackground(surface.row,
                                                       aux::PopupRowRadius()));
    } else {
      SetBackground(nullptr);
    }
  }

  // Where the pointer went down, down the list, and whether it is dragging.
  int PointInList(const ui::MouseEvent& event) const;
  void EndDrag();

  raw_ptr<AuxSpaceListContainer> list_;
  const aux::organization::DirectorySpace space_;
  raw_ptr<views::ImageView> mark_ = nullptr;
  raw_ptr<views::Label> name_ = nullptr;
  raw_ptr<views::Label> shortcut_ = nullptr;
  raw_ptr<views::ImageView> current_ = nullptr;
  raw_ptr<views::ImageButton> more_ = nullptr;
  int press_y_ = 0;
  bool drag_armed_ = false;
  bool dragging_ = false;
};

// The Spaces, in the browser-wide order, kept up to date while it shows. A
// row dragged up or down lands where the line shows.
class AuxSpaceListContainer : public views::View {
  METADATA_HEADER(AuxSpaceListContainer, views::View)

 public:
  using Opened = base::RepeatingCallback<void(std::string, std::string)>;
  using More = base::RepeatingCallback<void(AuxSpaceRow&)>;
  AuxSpaceListContainer(BrowserWindowInterface& browser,
                        SkColor mark_ink,
                        Opened opened,
                        More more,
                        base::RepeatingClosure drag_started,
                        base::RepeatingClosure resized)
      : browser_(browser.GetWeakPtr()),
        mark_ink_(mark_ink),
        opened_(std::move(opened)),
        more_(std::move(more)),
        drag_started_(std::move(drag_started)),
        resized_(std::move(resized)) {
    SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical));
    directory_ = aux::organization::ObserveSpaceDirectory(base::BindRepeating(
        &AuxSpaceListContainer::RebuildSpaceRowsDeferred,
        weak_.GetWeakPtr()));
    RebuildSpaceRows();
  }
  AuxSpaceListContainer(const AuxSpaceListContainer&) = delete;
  AuxSpaceListContainer& operator=(const AuxSpaceListContainer&) = delete;
  ~AuxSpaceListContainer() override = default;

  void Open(const aux::organization::DirectorySpace& space) {
    opened_.Run(space.group, space.id);
  }
  void ShowMore(AuxSpaceRow& row) { more_.Run(row); }

  // A list of one has nothing to reorder.
  bool CanDrag() const { return rows_.size() > 1; }

  // `row` starts to move with the pointer at `y` in this list.
  void BeginDrag(AuxSpaceRow& row, int y) {
    if (drag_started_) {
      drag_started_.Run();
    }
    DragTo(row, y);
  }

  // Dragging `row` with the pointer at `y` in this list: a short line shows
  // between the rows where it would land, unless that is where it is.
  void DragTo(AuxSpaceRow& row, int y) {
    target_ = TargetIndex(y);
    const size_t from = IndexOf(row);
    if (target_ == from || target_ == from + 1) {
      drop_->SetVisible(false);
      return;
    }
    int line = 0;
    if (target_ == 0) {
      line = rows_.front()->y() + 1;
    } else if (target_ < rows_.size()) {
      line = (rows_[target_ - 1]->bounds().bottom() + rows_[target_]->y()) / 2;
    } else {
      line = rows_.back()->bounds().bottom() - 1;
    }
    drop_->SetBackground(views::CreateRoundedRectBackground(
        SkColorSetA(aux::GetPopupSurface(*this).text, kDropAlpha),
        kDropLine / 2.0f));
    drop_->SetBounds(kDropInset, line - kDropLine / 2,
                     std::max(0, width() - 2 * kDropInset), kDropLine);
    drop_->SetVisible(true);
  }

  void Drop(AuxSpaceRow& row) {
    drop_->SetVisible(false);
    const size_t from = IndexOf(row);
    size_t to = target_;
    if (to > from) {
      --to;
    }
    if (from == to || from >= rows_.size()) {
      return;
    }
    aux::organization::MoveDirectorySpace(row.space().group, row.space().id,
                                          to);
  }

  void CancelDrag() { drop_->SetVisible(false); }

  size_t IndexOf(const AuxSpaceRow& row) const {
    for (size_t i = 0; i < rows_.size(); ++i) {
      if (rows_[i] == &row) {
        return i;
      }
    }
    return rows_.size();
  }

  // The ink of the Space marks: the sidebar's, taken where the list opened.
  SkColor mark_ink() const { return mark_ink_; }

 private:
  size_t TargetIndex(int y) const {
    for (size_t i = 0; i < rows_.size(); ++i) {
      if (y < rows_[i]->bounds().CenterPoint().y()) {
        return i;
      }
    }
    return rows_.size();
  }

  void RebuildSpaceRowsDeferred() {
    if (rebuild_posted_) {
      return;
    }
    rebuild_posted_ = true;
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&AuxSpaceListContainer::RebuildSpaceRows,
                                  weak_.GetWeakPtr()));
  }

  void RebuildSpaceRows() {
    rebuild_posted_ = false;
    BrowserWindowInterface* browser = browser_.get();
    if (!browser) {
      return;
    }
    for (views::View* row : rows_) {
      std::unique_ptr<views::View> removed = RemoveChildViewT(row);
    }
    rows_.clear();
    if (drop_) {
      std::unique_ptr<views::View> removed = RemoveChildViewT(drop_.get());
      drop_ = nullptr;
    }
    Profile* profile = browser->GetProfile();
    const std::string window_group =
        aux::organization::GroupOf(profile->GetOriginalProfile()->GetPath());
    std::string active;
    if (auto* controller =
            aux::AuxOrganizationWindowController::FromBrowser(browser)) {
      active = controller->ActiveSpaceId();
    }
    const std::vector<aux::organization::DirectorySpace> directory =
        aux::organization::ReadSpaceDirectory();
    // A Switch to Space chord set to a Space reaches it; one set to none
    // reaches the Space at its place in the list.
    const auto shortcut = [&](size_t index) {
      for (int command = aux::kAuxSwitchToSpaceFirst;
           command <= aux::kAuxSwitchToSpaceLast; ++command) {
        const std::optional<aux::SpaceShortcutTarget> target =
            aux::GetSpaceShortcutTarget(profile, command);
        const bool reaches =
            target ? target->group == directory[index].group &&
                         target->id == directory[index].id
                   : static_cast<size_t>(command - aux::kAuxSwitchToSpaceFirst) ==
                         index;
        if (!reaches) {
          continue;
        }
        if (std::u16string keys = ShortcutText(profile, command);
            !keys.empty()) {
          return keys;
        }
      }
      return std::u16string();
    };
    for (size_t i = 0; i < directory.size(); ++i) {
      const aux::organization::DirectorySpace& space = directory[i];
      rows_.push_back(AddChildView(std::make_unique<AuxSpaceRow>(
          *this, space,
          aux::organization::SpaceSignInTooltip(directory, space),
          shortcut(i), space.group == window_group && space.id == active)));
    }
    drop_ = AddChildView(std::make_unique<views::View>());
    drop_->SetProperty(views::kViewIgnoredByLayoutKey, true);
    drop_->SetCanProcessEventsWithinSubtree(false);
    drop_->SetVisible(false);
    PreferredSizeChanged();
    if (resized_) {
      resized_.Run();
    }
  }

  base::WeakPtr<BrowserWindowInterface> browser_;
  const SkColor mark_ink_;
  Opened opened_;
  More more_;
  base::RepeatingClosure drag_started_;
  base::RepeatingClosure resized_;
  std::vector<raw_ptr<views::View>> rows_;
  raw_ptr<views::View> drop_ = nullptr;
  size_t target_ = 0;
  bool rebuild_posted_ = false;
  base::CallbackListSubscription directory_;
  base::WeakPtrFactory<AuxSpaceListContainer> weak_{this};
};

BEGIN_METADATA(AuxSpaceListContainer)
END_METADATA

AuxSpaceRow::AuxSpaceRow(AuxSpaceListContainer& list,
                         aux::organization::DirectorySpace space,
                         const std::u16string& tooltip,
                         const std::u16string& shortcut,
                         bool current)
    : views::Button(base::BindRepeating(
          [](AuxSpaceRow* row) { row->list_->Open(row->space_); },
          base::Unretained(this))),
      list_(&list),
      space_(std::move(space)) {
  auto* layout = SetLayoutManager(std::make_unique<views::FlexLayout>());
  layout->SetOrientation(views::LayoutOrientation::kHorizontal)
      .SetCrossAxisAlignment(views::LayoutAlignment::kCenter);
  SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, kRowInset)));
  SetNotifyEnterExitOnChild(true);
  SetFocusBehavior(FocusBehavior::ALWAYS);
  SetTooltipText(tooltip);
  GetViewAccessibility().SetName(tooltip);

  mark_ = AddChildView(std::make_unique<views::ImageView>());
  mark_->SetImageSize(gfx::Size(kRowIcon, kRowIcon));
  mark_->SetPreferredSize(gfx::Size(kRowIcon, kRowIcon));
  mark_->SetCanProcessEventsWithinSubtree(false);
  mark_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, kRowGap));

  name_ = AddChildView(
      std::make_unique<views::Label>(base::UTF8ToUTF16(space_.name)));
  StyleProfileMenuLabel(name_, kTitleSize);
  name_->SetProperty(
      views::kFlexBehaviorKey,
      views::FlexSpecification(views::MinimumFlexSizeRule::kScaleToMinimum,
                               views::MaximumFlexSizeRule::kUnbounded));

  // The current Space's mark comes before its shortcut.
  if (current) {
    current_ = AddChildView(std::make_unique<views::ImageView>());
    current_->SetCanProcessEventsWithinSubtree(false);
    current_->SetProperty(views::kMarginsKey,
                          gfx::Insets::TLBR(0, kRowGap, 0, 0));
    GetViewAccessibility().SetCheckedState(ax::mojom::CheckedState::kTrue);
  }

  if (!shortcut.empty()) {
    shortcut_ = AddChildView(std::make_unique<views::Label>(shortcut));
    StyleProfileMenuLabel(shortcut_, kDetailSize);
    shortcut_->SetDirectionalityMode(gfx::DIRECTIONALITY_FORCE_LTR);
    shortcut_->SetProperty(views::kMarginsKey,
                           gfx::Insets::TLBR(0, kRowGap, 0, 0));
  }

  const std::u16string more = l10n_util::GetStringFUTF16(
      IDS_AUX_SPACE_MORE, base::UTF8ToUTF16(space_.name));
  auto button = views::CreateVectorImageButton(base::BindRepeating(
      [](AuxSpaceRow* row) { row->list_->ShowMore(*row); },
      base::Unretained(this)));
  button->SetImageModel(
      views::Button::STATE_NORMAL,
      ui::ImageModel::FromVectorIcon(kSpaceMoreIcon,
                                     ui::kColorSysOnSurfaceSubtle,
                                     kRowButtonIcon));
  button->GetViewAccessibility().SetName(more);
  button->SetTooltipText(more);
  views::InstallCircleHighlightPathGenerator(button.get());
  views::InkDrop::Get(button.get())->SetBaseColor(ui::kColorSysOnSurfaceSubtle);
  button->SetProperty(views::kMarginsKey,
                      gfx::Insets::TLBR(0, kRowButtonGap, 0, 0));
  more_ = AddChildView(std::move(button));
}

void AuxSpaceRow::OnThemeChanged() {
  views::Button::OnThemeChanged();
  const aux::PopupSurface surface = aux::GetPopupSurface(*this);
  name_->SetEnabledColor(surface.text);
  if (shortcut_) {
    shortcut_->SetEnabledColor(surface.secondary);
  }
  mark_->SetImage(ui::ImageModel::FromImageSkia(aux::SpaceMarkImage(
      space_.icon, SpaceColor(space_), list_->mark_ink(), kRowIcon)));
  if (current_) {
    current_->SetImage(ui::ImageModel::FromVectorIcon(
        kSpaceCurrentIcon, surface.secondary, kRowIcon));
  }
  UpdateBackground();
}

int AuxSpaceRow::PointInList(const ui::MouseEvent& event) const {
  gfx::Point point = event.location();
  views::View::ConvertPointToTarget(this, list_, &point);
  return point.y();
}

bool AuxSpaceRow::OnMousePressed(const ui::MouseEvent& event) {
  if (event.IsOnlyLeftMouseButton() && list_->CanDrag()) {
    press_y_ = PointInList(event);
    drag_armed_ = true;
    dragging_ = false;
  }
  return views::Button::OnMousePressed(event);
}

bool AuxSpaceRow::OnMouseDragged(const ui::MouseEvent& event) {
  if (!drag_armed_) {
    return views::Button::OnMouseDragged(event);
  }
  const int y = PointInList(event);
  if (!dragging_) {
    if (std::abs(y - press_y_) < kDragThreshold) {
      return views::Button::OnMouseDragged(event);
    }
    // The row stays in place, faint, while the line shows where it goes.
    dragging_ = true;
    SetState(STATE_NORMAL);
    SetPaintToLayer();
    layer()->SetFillsBoundsOpaquely(false);
    layer()->SetOpacity(kDragOpacity);
    list_->BeginDrag(*this, y);
  }
  list_->DragTo(*this, y);
  return true;
}

void AuxSpaceRow::EndDrag() {
  dragging_ = false;
  drag_armed_ = false;
  if (layer()) {
    layer()->SetOpacity(1.0f);
  }
}

void AuxSpaceRow::OnMouseReleased(const ui::MouseEvent& event) {
  if (dragging_) {
    EndDrag();
    // The list rebuilds as the directory changes, this row with it.
    list_->Drop(*this);
    return;
  }
  drag_armed_ = false;
  views::Button::OnMouseReleased(event);
}

void AuxSpaceRow::OnMouseCaptureLost() {
  if (dragging_) {
    EndDrag();
    list_->CancelDrag();
  }
  drag_armed_ = false;
  views::Button::OnMouseCaptureLost();
}

BEGIN_METADATA(AuxSpaceRow)
END_METADATA

// The Share item's mark.
const gfx::VectorIcon& ShareIcon(aux::AuxSharedCollections::Command command) {
  switch (command) {
    case aux::AuxSharedCollections::Command::kShare:
      return vector_icons::kLinkIcon;
    case aux::AuxSharedCollections::Command::kCopyLink:
      return vector_icons::kContentCopyIcon;
    case aux::AuxSharedCollections::Command::kStopSharing:
      return kCloseIcon;
    case aux::AuxSharedCollections::Command::kStopFollowing:
      return kRemoveIcon;
  }
  NOTREACHED();
}

// A Space's options, from its ⋯ in the Spaces list: its theme, icon and name,
// sharing it, its place in the list, its sign-ins, and deleting it. A choice
// closes the list and its options, then runs; moving it up or down closes only
// the options, and the list shows the new order.
class SpaceOptionsMenu final : public MenuPopup {
 public:
  // Opens with its header's ⋯ over `more`, as a sibling of the list's own
  // window under `parent`. Its submenus open towards the leading side if
  // `leftward`; `close_all` closes it with the list.
  SpaceOptionsMenu(BrowserWindowInterface* browser,
                   const views::View& more,
                   gfx::NativeView parent,
                   std::string group,
                   std::string id,
                   bool leftward,
                   base::RepeatingClosure close_all)
      : MenuPopup(browser, nullptr, views::BubbleBorder::TOP_LEFT),
        group_(std::move(group)),
        id_(std::move(id)),
        close_all_(std::move(close_all)) {
    const gfx::Point center = more.GetBoundsInScreen().CenterPoint();
    SetAnchorRect(gfx::Rect(center.x() - kHeaderMarkX,
                            center.y() - kHeaderMarkY - 1, 1, 1));
    set_parent_window(parent);
    SetUseAnchorWindowBounds(false);
    set_leading_flyouts(leftward);
    Profile* profile = browser->GetProfile();
    const bool here = aux::organization::GroupOf(
                          profile->GetOriginalProfile()->GetPath()) == group_;
    const std::vector<aux::organization::DirectorySpace> directory =
        aux::organization::ReadSpaceDirectory();
    const auto at = Find(directory);
    const bool shares_sign_ins =
        at != directory.end() &&
        !aux::organization::GroupPeers(directory, *at).empty();
    if (at != directory.end()) {
      for (const aux::organization::DirectorySpace& candidate : directory) {
        if (candidate.group != group_ &&
            !std::ranges::contains(share_targets_, candidate.group,
                                   &aux::organization::DirectorySpace::group)) {
          share_targets_.push_back(candidate);
        }
      }
    }

    const std::u16string name =
        at != directory.end()
            ? base::UTF8ToUTF16(at->name)
            : l10n_util::GetStringUTF16(IDS_DOWNLOAD_MORE_ACTIONS);
    SetAccessibleTitle(name);
    rows()->AddChildView(std::make_unique<AuxMenuRow>(
        base::BindRepeating(&SpaceOptionsMenu::ReturnToParent,
                            base::Unretained(this)),
        RowIcon(kSpaceMoreIcon), name));
    AddMenuDivider(rows());

    // The pickers act on this window's own Spaces; another's opens in its
    // own window.
    if (here) {
      AddChoice(kBrushFilledIcon, IDS_AUX_SPACE_EDIT_THEME,
                base::BindRepeating(&SpaceOptionsMenu::EditTheme));
      auto* icon = rows()->AddChildView(std::make_unique<AuxMenuRow>(
          views::Button::PressedCallback(), RowIcon(kIndicatorChangeIcon),
          l10n_util::GetStringUTF16(IDS_AUX_SPACE_CHANGE_ICON)));
      SetWidgetFlyout(*icon, base::BindRepeating(&SpaceOptionsMenu::IconPicker,
                                                 base::Unretained(this)));
      AddChoice(kPrimaryEditIcon, IDS_AUX_SPACE_RENAME,
                base::BindRepeating(&SpaceOptionsMenu::Rename));
      // Sharing as a link, as the Space's right-click menu offers it.
      if (auto* collections = aux::AuxSharedCollections::For(profile)) {
        AddMenuDivider(rows());
        for (aux::AuxSharedCollections::Command command :
             collections->CommandsFor(aux::AuxSharedCollections::Kind::kSpace,
                                      id_)) {
          AddChoice(ShareIcon(command),
                    aux::AuxSharedCollections::LabelFor(
                        command, aux::AuxSharedCollections::Kind::kSpace),
                    base::BindRepeating(&SpaceOptionsMenu::Share, command));
        }
      }
    } else {
      AddChoice(kNewMenuSpaceIcon, IDS_AUX_OPEN,
                base::BindRepeating(&SpaceOptionsMenu::Open));
    }

    if (at != directory.end() && directory.size() > 1) {
      const size_t index = static_cast<size_t>(at - directory.begin());
      AddMenuDivider(rows());
      if (index > 0) {
        AddMove(kSpaceMoveUpIcon, IDS_AUX_SPACE_MOVE_UP, /*up=*/true);
      }
      if (index + 1 < directory.size()) {
        AddMove(kSpaceMoveDownIcon, IDS_AUX_SPACE_MOVE_DOWN, /*up=*/false);
      }
    }

    if (shares_sign_ins || !share_targets_.empty()) {
      AddMenuDivider(rows());
      if (shares_sign_ins) {
        AddChoice(
            kNewMenuSpaceIcon, IDS_AUX_SPACE_USE_SEPARATE_SIGN_INS,
            base::BindRepeating(&SpaceOptionsMenu::SignIns, std::string()));
      }
      if (!share_targets_.empty()) {
        auto* with = rows()->AddChildView(std::make_unique<AuxMenuRow>(
            views::Button::PressedCallback(), RowIcon(kIndicatorChangeIcon),
            l10n_util::GetStringUTF16(IDS_AUX_SPACE_SHARE_SIGN_INS_WITH)));
        SetFlyout(*with, base::BindRepeating(&SpaceOptionsMenu::ShareWith,
                                             base::Unretained(this)));
      }
    }

    AddMenuDivider(rows());
    AddChoice(kPrimaryDeleteIcon, IDS_AUX_SPACE_DELETE,
              base::BindRepeating(&SpaceOptionsMenu::Delete));
    set_fixed_width(CompactMenuWidth(*rows(), kMinWidth, kMaxWidth));
  }

 private:
  // Where the header's ⋯ sits, from the menu's corner.
  static constexpr int kHeaderMarkX =
      aux::kPopupInset + kRowInset + kRowIcon / 2;
  static constexpr int kHeaderMarkY = aux::kPopupInset + kRowHeight / 2;
  static constexpr int kMinWidth = 124;
  static constexpr int kMaxWidth = 240;
  static constexpr int kShareMaxWidth = 220;

  // What a choice does, for the Space `group` and `id`.
  using Action = base::RepeatingCallback<void(BrowserWindowInterface&,
                                              const std::string& group,
                                              const std::string& id)>;

  std::vector<aux::organization::DirectorySpace>::const_iterator Find(
      const std::vector<aux::organization::DirectorySpace>& directory) const {
    return std::ranges::find_if(
        directory, [&](const aux::organization::DirectorySpace& space) {
          return space.group == group_ && space.id == id_;
        });
  }

  AuxMenuRow* AddChoice(const gfx::VectorIcon& icon, int label, Action action) {
    auto* row = rows()->AddChildView(std::make_unique<AuxMenuRow>(
        base::BindRepeating(&SpaceOptionsMenu::Choose, base::Unretained(this),
                            std::move(action)),
        RowIcon(icon), l10n_util::GetStringUTF16(label)));
    WatchHover(*row);
    return row;
  }

  void AddMove(const gfx::VectorIcon& icon, int label, bool up) {
    WatchHover(*rows()->AddChildView(std::make_unique<AuxMenuRow>(
        base::BindRepeating(&SpaceOptionsMenu::Move, base::Unretained(this),
                            up),
        RowIcon(icon), l10n_util::GetStringUTF16(label))));
  }

  // Closes the list and its options, then runs `action` for the window.
  void Choose(const Action& action) {
    BrowserWindowInterface* window = browser();
    close_all_.Run();
    if (window) {
      RunForBrowser(window->GetWeakPtr(),
                    base::BindOnce(
                        [](Action action, std::string group, std::string id,
                           BrowserWindowInterface& browser) {
                          action.Run(browser, group, id);
                        },
                        action, group_, id_));
    }
  }

  // Moves the Space a place up or down as the list stands now; only these
  // options close.
  void Move(bool up) {
    const std::vector<aux::organization::DirectorySpace> directory =
        aux::organization::ReadSpaceDirectory();
    const auto at = Find(directory);
    if (at == directory.end()) {
      return;
    }
    const size_t index = static_cast<size_t>(at - directory.begin());
    if (up ? index == 0 : index + 1 >= directory.size()) {
      return;
    }
    aux::organization::MoveDirectorySpace(group_, id_,
                                          up ? index - 1 : index + 1);
    ReturnToParent();
  }

  // Like the sheets, opening and deleting act only on a window still shown.
  static void Open(BrowserWindowInterface& browser,
                   const std::string& group,
                   const std::string& id) {
    if (BrowserView::GetBrowserViewForBrowser(&browser)) {
      aux::OpenSpace(browser, group, id);
    }
  }

  // The theme and name sheets open from the window.
  static void EditTheme(BrowserWindowInterface& browser,
                        const std::string& group,
                        const std::string& id) {
    if (BrowserView* view = BrowserView::GetBrowserViewForBrowser(&browser)) {
      aux::EditAuxSpaceTheme(browser, *view, id);
    }
  }

  static void Rename(BrowserWindowInterface& browser,
                     const std::string& group,
                     const std::string& id) {
    if (BrowserView* view = BrowserView::GetBrowserViewForBrowser(&browser)) {
      aux::RenameAuxSpace(browser, *view, id);
    }
  }

  // Stop Sharing's sheet asks from the top of the page.
  static void Share(aux::AuxSharedCollections::Command command,
                    BrowserWindowInterface& browser,
                    const std::string& group,
                    const std::string& id) {
    if (auto* collections =
            aux::AuxSharedCollections::For(browser.GetProfile())) {
      collections->Run(browser, command,
                       aux::AuxSharedCollections::Kind::kSpace, id);
    }
  }

  static void SignIns(std::string target_group,
                      BrowserWindowInterface& browser,
                      const std::string& group,
                      const std::string& id) {
    aux::MoveAuxSpaceSignIns(browser, group, id, target_group);
  }

  static void Delete(BrowserWindowInterface& browser,
                     const std::string& group,
                     const std::string& id) {
    if (BrowserView::GetBrowserViewForBrowser(&browser)) {
      aux::DeleteAuxSpaceInGroup(browser, group, id);
    }
  }

  // The icon picker beside Change Icon; picking closes everything.
  base::WeakPtr<views::Widget> IconPicker(AuxMenuRow& row) {
    BrowserWindowInterface* window = browser();
    if (!window) {
      return nullptr;
    }
    // This menu tracks the picker's window itself; any closed callback makes
    // it the compact icon grid a submenu shows rather than the full picker.
    return aux::ChangeAuxSpaceIcon(
        *window, row, id_, base::DoNothing(),
        base::BindOnce(&SpaceOptionsMenu::CloseAll,
                       weak_options_.GetWeakPtr()));
  }

  void CloseAll() { close_all_.Run(); }

  // The other sign-in groups, each by its first Space's mark and name.
  std::unique_ptr<MenuPopup> ShareWith(AuxMenuRow& row) {
    auto flyout =
        std::make_unique<SidebarFlyout>(browser(), row, FlyoutArrow());
    const SkColor ink = MarkInk(row);
    for (const aux::organization::DirectorySpace& target : share_targets_) {
      flyout->rows()->AddChildView(std::make_unique<AuxMenuRow>(
          base::BindRepeating(
              &SpaceOptionsMenu::Choose, base::Unretained(this),
              base::BindRepeating(&SpaceOptionsMenu::SignIns, target.group)),
          ui::ImageModel::FromImageSkia(aux::SpaceMarkImage(
              target.icon, SpaceColor(target), ink, kRowIcon)),
          base::UTF8ToUTF16(target.name)));
    }
    flyout->set_fixed_width(
        CompactMenuWidth(*flyout->rows(), kMinWidth, kShareMaxWidth));
    return flyout;
  }

  const std::string group_;
  const std::string id_;
  const base::RepeatingClosure close_all_;
  std::vector<aux::organization::DirectorySpace> share_targets_;
  base::WeakPtrFactory<SpaceOptionsMenu> weak_options_{this};
};

// The top row's Space button's list (a header over the button, then every
// Space), or the same list as a submenu (every Space, then New Space).
class AuxSpaceSwitcherMenu final : public MenuPopup {
 public:
  enum class Style { kHeader, kSubmenu };
  AuxSpaceSwitcherMenu(BrowserWindowInterface* browser,
                       views::View* anchor,
                       base::OnceClosure closed,
                       Style style,
                       views::BubbleBorder::Arrow arrow)
      : MenuPopup(browser, anchor, arrow, std::move(closed)),
        style_(style),
        leftward_(arrow == views::BubbleBorder::RIGHT_TOP) {
    SetAccessibleTitle(l10n_util::GetStringUTF16(IDS_AUX_SPACES));
    if (style_ == Style::kHeader) {
      auto* header = rows()->AddChildView(std::make_unique<AuxMenuRow>(
          base::BindRepeating(&AuxSpaceSwitcherMenu::CloseMenu,
                              base::Unretained(this)),
          RowIcon(kNewMenuSpaceIcon),
          l10n_util::GetStringUTF16(IDS_AUX_SPACES)));
      header->MatchTriggerTitle(*anchor);
      header->AddTrailingButton(
          kPrimaryNewTabIcon,
          base::BindRepeating(&AuxSpaceSwitcherMenu::NewSpace,
                              base::Unretained(this)),
          l10n_util::GetStringUTF16(IDS_AUX_NEW_SPACE));
      AddMenuDivider(rows());
    }
    rows()->AddChildView(std::make_unique<AuxSpaceListContainer>(
        *browser, MarkInk(*anchor),
        base::BindRepeating(&AuxSpaceSwitcherMenu::OpenSpace,
                            base::Unretained(this)),
        base::BindRepeating(&AuxSpaceSwitcherMenu::ShowOptions,
                            base::Unretained(this)),
        base::BindRepeating(&AuxSpaceSwitcherMenu::CloseChildMenu,
                            base::Unretained(this)),
        base::BindRepeating(&AuxSpaceSwitcherMenu::Resize,
                            base::Unretained(this))));
    if (style_ == Style::kSubmenu) {
      AddMenuDivider(rows());
      rows()->AddChildView(std::make_unique<AuxMenuRow>(
          base::BindRepeating(&AuxSpaceSwitcherMenu::NewSpace,
                              base::Unretained(this)),
          RowIcon(kPrimaryNewTabIcon),
          l10n_util::GetStringUTF16(IDS_AUX_NEW_SPACE)));
    }
    FitWidth();
  }

  gfx::Rect GetAnchorRect() const override {
    const gfx::Rect bounds = aux::AuxMenuBubble::GetAnchorRect();
    return style_ == Style::kHeader ? aux::PopupHeaderAnchor(bounds) : bounds;
  }

 private:
  void FitWidth() {
    set_fixed_width(
        CompactMenuWidth(*rows(), kSwitcherMinWidth, kSwitcherMaxWidth));
  }

  void Resize() {
    if (GetWidget()) {
      FitWidth();
      SizeToContents();
    }
  }

  // Closes the list, its options and, for a submenu, the menu it hangs from.
  void CloseAll() {
    views::View* anchor =
        style_ == Style::kSubmenu ? GetAnchorView() : nullptr;
    base::WeakPtr<views::Widget> parent =
        anchor && anchor->GetWidget() ? anchor->GetWidget()->GetWeakPtr()
                                      : nullptr;
    CloseMenu();
    if (parent && !parent->IsClosed()) {
      parent->Close();
    }
  }

  // Closes everything, then runs `action` for the window, so the switch or
  // the panel it opens takes focus from a closed menu.
  void RunAfterClose(base::OnceCallback<void(BrowserWindowInterface&)> action) {
    BrowserWindowInterface* window = browser();
    CloseAll();
    if (window) {
      RunForBrowser(window->GetWeakPtr(), std::move(action));
    }
  }

  void NewSpace() {
    RunAfterClose(base::BindOnce([](BrowserWindowInterface& browser) {
      chrome::ExecuteCommand(&browser, aux::kAuxNewSpace);
    }));
  }

  void OpenSpace(std::string group, std::string id) {
    RunAfterClose(base::BindOnce(
        [](std::string group, std::string id, BrowserWindowInterface& browser) {
          aux::OpenSpace(browser, group, id);
        },
        std::move(group), std::move(id)));
  }

  void ShowOptions(AuxSpaceRow& row) {
    BrowserWindowInterface* window = browser();
    if (!window || !GetWidget()) {
      return;
    }
    views::Widget* parent = anchor_widget() ? anchor_widget() : GetWidget();
    OpenChild(std::make_unique<SpaceOptionsMenu>(
                  window, *row.more(), parent->GetNativeView(),
                  row.space().group, row.space().id, leftward_,
                  base::BindRepeating(&AuxSpaceSwitcherMenu::CloseAll,
                                      weak_switcher_.GetWeakPtr())),
              row.more());
  }

  const Style style_;
  // A list that opened on its row's leading side opens its own panels there.
  const bool leftward_;
  base::WeakPtrFactory<AuxSpaceSwitcherMenu> weak_switcher_{this};
};

// The top row's button in an Incognito or Guest window: what the window is,
// a new Incognito window, and closing the session's windows.
class AuxPrivateModeMenu final : public MenuPopup {
 public:
  AuxPrivateModeMenu(BrowserWindowInterface* browser,
                     views::View* anchor,
                     base::OnceClosure closed,
                     views::BubbleBorder::Arrow arrow)
      : MenuPopup(browser, anchor, arrow, std::move(closed)) {
    Profile* const profile = browser->GetProfile();
    const bool incognito = profile->IsIncognitoProfile();
    const std::u16string title = l10n_util::GetStringUTF16(
        incognito ? IDS_INCOGNITO_PROFILE_MENU_TITLE : IDS_GUEST_PROFILE_NAME);
    SetAccessibleTitle(title);
    rows()->AddChildView(std::make_unique<AuxMenuRow>(
        base::BindRepeating(&AuxPrivateModeMenu::CloseMenu,
                            base::Unretained(this)),
        RowIcon(kPrimaryIncognitoIcon), title));
    AddMenuDivider(rows());
    if (incognito) {
      auto* window = rows()->AddChildView(std::make_unique<AuxMenuRow>(
          base::BindRepeating(
              &AuxPrivateModeMenu::Run, base::Unretained(this),
              base::BindRepeating([](BrowserWindowInterface& browser) {
                chrome::ExecuteCommand(&browser, IDC_NEW_INCOGNITO_WINDOW);
              })),
          RowIcon(kPrimaryIncognitoIcon),
          l10n_util::GetStringUTF16(IDS_AUX_INCOGNITO_WINDOW)));
      if (const std::u16string shortcut =
              ShortcutText(profile, IDC_NEW_INCOGNITO_WINDOW);
          !shortcut.empty()) {
        window->AddTrailingText(shortcut);
      }
    }
    rows()->AddChildView(std::make_unique<AuxMenuRow>(
        base::BindRepeating(&AuxPrivateModeMenu::Run, base::Unretained(this),
                            base::BindRepeating(&ClosePrivateWindows)),
        RowIcon(kCloseIcon), ClosePrivateWindowsLabel(profile)));
    set_fixed_width(CompactMenuWidth(*rows(), kMinWidth, kMaxWidth));
  }

  gfx::Rect GetAnchorRect() const override {
    return aux::PopupHeaderAnchor(aux::AuxMenuBubble::GetAnchorRect());
  }

 private:
  static constexpr int kMinWidth = 180;
  static constexpr int kMaxWidth = 260;

  // Closes the menu, then runs `action` for the window.
  void Run(
      const base::RepeatingCallback<void(BrowserWindowInterface&)>& action) {
    BrowserWindowInterface* window = browser();
    CloseMenu();
    if (window) {
      RunForBrowser(window->GetWeakPtr(), action);
    }
  }
};

// ----------------------------------------------------------------------------
// A bookmark folder's list.

// A folder of the Space's bookmarks, listed under its chip in the strip across
// the top: its pages, each with its icon and name. A click opens the page, or
// returns to the tab already showing it. Folders inside it are listed under
// their names, and the last row bookmarks the tab in front into the folder.
class AuxFolderMenu final : public MenuPopup {
 public:
  AuxFolderMenu(BrowserWindowInterface* browser,
                views::View* anchor,
                int64_t folder,
                base::OnceClosure closed)
      : MenuPopup(browser, anchor, views::BubbleBorder::TOP_LEFT,
                  std::move(closed)) {
    bookmarks::BookmarkModel* model =
        BookmarkModelFactory::GetForBrowserContext(browser->GetProfile());
    const bookmarks::BookmarkNode* node =
        model && model->loaded()
            ? bookmarks::GetBookmarkNodeByID(model, folder)
            : nullptr;
    if (node && node->is_folder()) {
      SetAccessibleTitle(node->GetTitle());
      // The list opens under its folder's own chip, so it is headed by it.
      auto* header = rows()->AddChildView(std::make_unique<AuxMenuRow>(
          base::BindRepeating(&AuxFolderMenu::CloseMenu,
                              base::Unretained(this)),
          RowIcon(kNewMenuFolderIcon), node->GetTitle()));
      header->MatchTriggerTitle(*anchor);
      AddMenuDivider(rows());
      AddFolder(*model, *node, 0);
    }
    if (!pages_) {
      rows()->AddChildView(std::make_unique<AuxProfileMenuCaption>(
          l10n_util::GetStringUTF16(IDS_AUX_BOOKMARKS_EMPTY)));
    }
    // A long folder keeps the list a list: the rest is a click away in the
    // bookmark manager.
    if (pages_ >= kMaxPages) {
      rows()->AddChildView(std::make_unique<AuxMenuRow>(
          base::BindRepeating(
              &AuxFolderMenu::After, base::Unretained(this),
              base::BindRepeating([](BrowserWindowInterface& browser) {
                chrome::ExecuteCommand(&browser, IDC_SHOW_BOOKMARK_MANAGER);
              })),
          RowIcon(kNewMenuFolderIcon),
          l10n_util::GetStringUTF16(IDS_AUX_OPEN_BOOKMARKS)));
    }
    AddMenuDivider(rows());
    auto* bookmark = rows()->AddChildView(std::make_unique<AuxMenuRow>(
        base::BindRepeating(
            &AuxFolderMenu::After, base::Unretained(this),
            base::BindRepeating(
                [](int64_t folder, BrowserWindowInterface& browser) {
                  aux::BookmarkActiveTabInFolder(browser, folder);
                },
                folder)),
        RowIcon(kPrimaryNewTabIcon),
        l10n_util::GetStringUTF16(IDS_AUX_BOOKMARK_THIS_TAB)));
    content::WebContents* active =
        browser->GetTabStripModel()->GetActiveWebContents();
    if (!node || !active || !active->GetLastCommittedURL().is_valid()) {
      bookmark->Dim();
    }
    set_fixed_width(CompactMenuWidth(*rows(), kMinWidth, kMaxWidth));
  }

  gfx::Rect GetAnchorRect() const override {
    return aux::PopupHeaderAnchor(aux::AuxMenuBubble::GetAnchorRect());
  }

 private:
  static constexpr int kMinWidth = 200;
  static constexpr int kMaxWidth = 320;
  // The most pages listed, and how deep folders inside are followed.
  static constexpr int kMaxPages = 24;
  static constexpr int kMaxDepth = 4;

  // Lists `folder`'s pages, and those of the folders in it under their names.
  void AddFolder(bookmarks::BookmarkModel& model,
                 const bookmarks::BookmarkNode& folder,
                 int depth) {
    for (const auto& child : folder.children()) {
      if (!child->IsVisible() || pages_ >= kMaxPages) {
        continue;
      }
      if (child->is_folder()) {
        if (depth >= kMaxDepth || child->children().empty()) {
          continue;
        }
        rows()->AddChildView(std::make_unique<AuxProfileMenuCaption>(
            child->GetTitle().empty()
                ? l10n_util::GetStringUTF16(IDS_AUX_UNTITLED_FOLDER)
                : child->GetTitle()));
        AddFolder(model, *child, depth + 1);
        continue;
      }
      if (!child->url().is_valid()) {
        continue;
      }
      const gfx::Image& favicon = model.GetFavicon(child.get());
      const std::u16string name = child->GetTitle().empty()
                                      ? base::UTF8ToUTF16(child->url().spec())
                                      : child->GetTitle();
      auto* row = rows()->AddChildView(std::make_unique<AuxMenuRow>(
          base::BindRepeating(
              &AuxFolderMenu::After, base::Unretained(this),
              base::BindRepeating(
                  [](int64_t id, BrowserWindowInterface& browser) {
                    aux::OpenSpaceBookmark(browser, id);
                  },
                  child->id())),
          favicon.IsEmpty() ? RowIcon(kNewMenuTabIcon)
                            : ui::ImageModel::FromImage(favicon),
          name));
      row->SetTooltipText(name);
      ++pages_;
    }
  }

  // The list closes first, so the page it opens takes focus from a closed
  // menu.
  void After(
      const base::RepeatingCallback<void(BrowserWindowInterface&)>& action) {
    BrowserWindowInterface* window = browser();
    CloseMenu();
    if (window) {
      RunForBrowser(window->GetWeakPtr(), action);
    }
  }

  int pages_ = 0;
};

// ----------------------------------------------------------------------------
// The primary profile menu.

// The open profile menu of each window: the profile button's or a profile
// icon's. Opening one closes the other.
std::map<BrowserWindowInterface*, base::WeakPtr<views::Widget>>&
PrimaryProfileMenuOwners() {
  static base::NoDestructor<
      std::map<BrowserWindowInterface*, base::WeakPtr<views::Widget>>>
      owners;
  return *owners;
}

void ForgetOwnedPrimaryProfileMenu(BrowserWindowInterface* browser,
                                   const views::Widget* widget) {
  auto& owners = PrimaryProfileMenuOwners();
  auto it = owners.find(browser);
  if (it != owners.end() && (!it->second || it->second.get() == widget)) {
    owners.erase(it);
  }
}

// Shows `menu` as `browser`'s profile menu in place of any open one; a second
// press on `anchor` only closes it.
void ShowPrimaryProfileMenu(BrowserWindowInterface* browser,
                            views::View* anchor,
                            std::unique_ptr<MenuPopup> menu) {
  auto& owners = PrimaryProfileMenuOwners();
  if (auto it = owners.find(browser); it != owners.end()) {
    base::WeakPtr<views::Widget> open = it->second;
    owners.erase(it);
    if (open) {
      open->CloseNow();
    }
  }
  views::Widget* widget =
      MenuPopup::Show(std::move(menu), /*activate=*/true, anchor);
  owners[browser] = widget->GetWeakPtr();
}

// A menu whose choices run once it has gone, for the window it opened from,
// if that window still shows the profile it opened with (see
// IsCurrentProfileMenuSource).
class ActionPopup : public MenuPopup {
 public:
  ActionPopup(BrowserWindowInterface* browser,
              views::View* anchor,
              views::BubbleBorder::Arrow arrow)
      : MenuPopup(browser, anchor, arrow),
        source_(browser->GetProfile()->GetWeakPtr()),
        epoch_(aux::GetProfileCookieBindingEpoch(browser->GetProfile())) {}
  ~ActionPopup() override = default;

  // Closes the menu, then runs `action` for its window.
  void RunProfileMenuAction(
      base::OnceCallback<void(BrowserWindowInterface&)> action,
      bool allow_off_the_record = false) {
    pending_ = std::move(action);
    allow_off_the_record_ = allow_off_the_record;
    CloseMenu();
  }

  // Adds a row that runs `action` as RunProfileMenuAction does.
  AuxMenuRow* AddActionRow(
      const ui::ImageModel& icon,
      const std::u16string& title,
      base::RepeatingCallback<void(BrowserWindowInterface&)> action,
      bool allow_off_the_record = false) {
    return rows()->AddChildView(std::make_unique<AuxMenuRow>(
        base::BindRepeating(
            [](ActionPopup* menu,
               const base::RepeatingCallback<void(BrowserWindowInterface&)>&
                   action,
               bool allow_off_the_record) {
              menu->RunProfileMenuAction(action, allow_off_the_record);
            },
            base::Unretained(this), std::move(action), allow_off_the_record),
        icon, title));
  }

  // A submenu's row: runs as RunProfileMenuAction does, closing every menu.
  base::RepeatingCallback<void(base::OnceClosure)> FlyoutRunner() {
    return base::BindRepeating(&ActionPopup::RunClosure,
                               base::Unretained(this));
  }

 protected:
  void OnClosing() override {
    if (pending_) {
      base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
          FROM_HERE,
          base::BindOnce(
              [](base::WeakPtr<BrowserWindowInterface> sender,
                 base::WeakPtr<Profile> source, std::string epoch,
                 bool allow_off_the_record,
                 base::OnceCallback<void(BrowserWindowInterface&)> action) {
                if (IsCurrentProfileMenuSource(sender, source, epoch,
                                               allow_off_the_record)) {
                  std::move(action).Run(*sender);
                }
              },
              browser() ? browser()->GetWeakPtr()
                        : base::WeakPtr<BrowserWindowInterface>(),
              source_, epoch_, allow_off_the_record_, std::move(pending_)));
    }
    MenuPopup::OnClosing();
  }

 private:
  void RunClosure(base::OnceClosure closure) {
    RunProfileMenuAction(
        base::BindOnce(
            [](base::OnceClosure closure, BrowserWindowInterface&) {
              std::move(closure).Run();
            },
            std::move(closure)),
        /*allow_off_the_record=*/true);
  }

  const base::WeakPtr<Profile> source_;
  const std::string epoch_;
  bool allow_off_the_record_ = false;
  base::OnceCallback<void(BrowserWindowInterface&)> pending_;
};

// Runs window command `command`.
base::OnceClosure WindowCommand(BrowserWindowInterface& browser, int command) {
  return base::BindOnce(
      [](base::WeakPtr<BrowserWindowInterface> browser, int command) {
        if (browser) {
          chrome::ExecuteCommand(browser.get(), command);
        }
      },
      browser.GetWeakPtr(), command);
}

// The profile button's menu: the browser's own pages in submenus, Settings,
// Report Bug, a new tab or Incognito window, and the Spaces, or in an
// Incognito or Guest window, closing its windows.
class AuxProfileMenu final : public ActionPopup {
 public:
  // `below` opens the menu under its anchor, its trailing edges aligned, and
  // its submenus towards the leading side: the tab strip's end, where the
  // footer's placement (above, opening towards the trailing side) would leave
  // the window.
  AuxProfileMenu(BrowserWindowInterface* browser,
                 views::View* anchor,
                 bool below)
      : ActionPopup(browser,
                    anchor,
                    below ? views::BubbleBorder::TOP_RIGHT
                          : views::BubbleBorder::BOTTOM_LEFT),
        below_(below) {
    set_leading_flyouts(below);
    SetAccessibleTitle(l10n_util::GetStringUTF16(IDS_AUX_PROFILE));
    Profile* profile = browser->GetProfile();

    // The footer button shows a paused sign-in as a dot, with no label, so the
    // menu says it first, in the words of the button's tooltip. Settings then
    // opens on Account, where signing in again resumes it.
    const bool paused = aux::IsAccountProfileAuthPaused(profile->GetPrefs());
    if (paused) {
      auto* note = rows()->AddChildView(std::make_unique<AuxProfileMenuCaption>(
          l10n_util::GetStringUTF16(IDS_AUX_PROFILE_PAUSED_TOOLTIP)));
      note->SetMultiLine(true);
      note->SetPreferredSize(std::nullopt);
      note->SetBorder(
          views::CreateEmptyBorder(gfx::Insets::VH(4, kCaptionInset)));
      AddMenuDivider(rows());
    }

    AddSubmenu(kPrimaryBookmarksIcon, IDS_AUX_BOOKMARKS,
               base::BindRepeating(&AuxProfileMenu::Bookmarks,
                                   base::Unretained(this)));
    AddSubmenu(kPrimaryDownloadsIcon, IDS_AUX_DOWNLOADS,
               base::BindRepeating(&AuxProfileMenu::Downloads,
                                   base::Unretained(this)));
    AddSubmenu(kPrimaryExtensionsIcon, IDS_AUX_EXTENSIONS,
               base::BindRepeating(&AuxProfileMenu::Extensions,
                                   base::Unretained(this)));
    AddSubmenu(kPrimaryHistoryIcon, IDS_AUX_HISTORY,
               base::BindRepeating(&AuxProfileMenu::History,
                                   base::Unretained(this)));
    AddSubmenu(kPrimaryDevelopersIcon, IDS_AUX_DEVELOPERS,
               base::BindRepeating(&AuxProfileMenu::Developers,
                                   base::Unretained(this)));
    // Settings keeps the Mac's own shortcut.
    AddCommandRow(kIndicatorSettingsIcon,
                  l10n_util::GetStringUTF16(IDS_AUX_SETTINGS),
                  base::BindRepeating(
                      [](bool paused, BrowserWindowInterface& browser) {
                        if (browser.GetProfile()->IsOffTheRecord()) {
                          chrome::ExecuteCommand(&browser, IDC_OPTIONS);
                        } else {
                          aux::OpenAccountRoute(browser,
                                                paused ? "/settings/account"
                                                       : "/settings/general");
                        }
                      },
                      paused),
                  u"\u2318,");
    // A report goes through the agent, so it is there only when chat is.
    if (aux::CanOpenNewChat(*browser)) {
      AddCommandRow(kPrimaryReportBugIcon,
                    l10n_util::GetStringUTF16(IDS_AUX_REPORT_BUG),
                    base::BindRepeating([](BrowserWindowInterface& browser) {
                      aux::OpenFeedbackForm(browser);
                    }),
                    std::u16string());
    }
    AddMenuDivider(rows());
    AddCommandRow(kPrimaryNewTabIcon, l10n_util::GetStringUTF16(IDS_AUX_NEW_TAB),
                  Command(IDC_NEW_TAB), ShortcutText(profile, IDC_NEW_TAB));
    AddCommandRow(kPrimaryIncognitoIcon,
                  l10n_util::GetStringUTF16(IDS_AUX_INCOGNITO_WINDOW),
                  Command(IDC_NEW_INCOGNITO_WINDOW),
                  ShortcutText(profile, IDC_NEW_INCOGNITO_WINDOW));
    AddMenuDivider(rows());
    // Spaces don't reach an Incognito or Guest window; it closes instead.
    if (profile->IsIncognitoProfile() || profile->IsGuestSession()) {
      AddCommandRow(kCloseIcon, ClosePrivateWindowsLabel(profile),
                    base::BindRepeating(&ClosePrivateWindows),
                    std::u16string());
    } else {
      AddSubmenuRow(kNewMenuSpaceIcon, IDS_AUX_SPACES,
                    base::BindRepeating(&AuxProfileMenu::Spaces,
                                        base::Unretained(this)));
    }
    // Under the footer, the button's own avatar and disclosure stay under the
    // pointer, at their own width, inside the menu.
    if (!below_) {
      if (auto* toggle =
              views::AsViewClass<aux::VerticalTabSidebarProfileButton>(
                  anchor)) {
        AddMenuDivider(rows());
        auto* foot = rows()->AddChildView(std::make_unique<views::View>());
        foot->SetLayoutManager(std::make_unique<views::BoxLayout>(
            views::BoxLayout::Orientation::kHorizontal));
        foot->AddChildView(toggle->MenuToggle(base::BindRepeating(
            &AuxProfileMenu::CloseMenu, base::Unretained(this))));
        wraps_button_ = true;
      }
    }
    set_fixed_width(CompactMenuWidth(*rows(), kMinWidth, kMaxWidth));
  }

  gfx::Rect GetAnchorRect() const override {
    gfx::Rect bounds = aux::AuxMenuBubble::GetAnchorRect();
    if (!wraps_button_) {
      return bounds;
    }
    // A line whose bottom is the menu's: its inset below the button.
    bounds.Inset(-aux::kPopupInset);
    bounds.set_y(bounds.bottom() - 1);
    bounds.set_height(1);
    return bounds;
  }

 protected:
  void OnClosing() override {
    ForgetOwnedPrimaryProfileMenu(browser(), GetWidget());
    ActionPopup::OnClosing();
  }

 private:
  using Fill = base::RepeatingCallback<void(SidebarFlyout&)>;
  using Action = base::RepeatingCallback<void(BrowserWindowInterface&)>;
  static constexpr int kMinWidth = 170;
  static constexpr int kMaxWidth = 224;
  static constexpr int kFlyoutMinWidth = 140;
  static constexpr int kFlyoutMaxWidth = 240;

  static Action Command(int command) {
    return base::BindRepeating(
        [](int command, BrowserWindowInterface& browser) {
          chrome::ExecuteCommand(&browser, command);
        },
        command);
  }

  // A row that runs `action` once the menu has closed, `shortcut` after it;
  // resting on it closes any submenu.
  void AddCommandRow(const gfx::VectorIcon& icon,
                     const std::u16string& title,
                     Action action,
                     const std::u16string& shortcut) {
    auto* row = AddActionRow(RowIcon(icon), title, std::move(action),
                             /*allow_off_the_record=*/true);
    WatchHover(*row);
    row->AddTrailingText(shortcut);
  }

  // A row whose submenu `make` makes.
  AuxMenuRow* AddSubmenuRow(const gfx::VectorIcon& icon,
                            int label,
                            FlyoutFactory make) {
    auto* row = rows()->AddChildView(std::make_unique<AuxMenuRow>(
        views::Button::PressedCallback(), RowIcon(icon),
        l10n_util::GetStringUTF16(label)));
    SetFlyout(*row, std::move(make));
    return row;
  }

  // A row whose submenu holds the rows `fill` adds.
  // Moving between two of these reuses the open submenu's window, so the
  // submenu doesn't flash.
  void AddSubmenu(const gfx::VectorIcon& icon, int label, Fill fill) {
    AuxMenuRow* row = AddSubmenuRow(
        icon, label,
        base::BindRepeating(
            [](AuxProfileMenu* menu, Fill fill,
               AuxMenuRow& row) -> std::unique_ptr<MenuPopup> {
              return menu->MakeFlyout(row, fill);
            },
            base::Unretained(this), fill));
    SetFlyoutRefill(*row,
                    base::BindRepeating(&AuxProfileMenu::RefillSubmenu,
                                        base::Unretained(this), fill));
  }

  bool RefillSubmenu(const Fill& fill, AuxMenuRow& row, MenuPopup& open) {
    if (!browser()) {
      return false;
    }
    // Only these menus' own submenus are refilled.
    auto& flyout = static_cast<SidebarFlyout&>(open);
    flyout.ClearRows(row);
    fill.Run(flyout);
    flyout.Fit(CompactMenuWidth(*flyout.rows(), kFlyoutMinWidth,
                                kFlyoutMaxWidth));
    return true;
  }

  // The Spaces submenu is the Spaces list.
  std::unique_ptr<MenuPopup> Spaces(AuxMenuRow& row) {
    if (!browser()) {
      return nullptr;
    }
    return std::make_unique<AuxSpaceSwitcherMenu>(
        browser(), &row, base::OnceClosure(),
        AuxSpaceSwitcherMenu::Style::kSubmenu, FlyoutArrow());
  }

  std::unique_ptr<MenuPopup> MakeFlyout(AuxMenuRow& row, const Fill& fill) {
    if (!browser()) {
      return nullptr;
    }
    auto flyout =
        std::make_unique<SidebarFlyout>(browser(), row, FlyoutArrow());
    flyout->set_run(FlyoutRunner());
    fill.Run(*flyout);
    flyout->set_fixed_width(CompactMenuWidth(*flyout->rows(), kFlyoutMinWidth,
                                             kFlyoutMaxWidth));
    return flyout;
  }

  void Bookmarks(SidebarFlyout& flyout) {
    BrowserWindowInterface& window = *browser();
    flyout.AddAction(RowIcon(kPrimaryAllBookmarksIcon), IDS_AUX_ALL_BOOKMARKS,
                     WindowCommand(window, IDC_SHOW_BOOKMARK_MANAGER));
    flyout.AddAction(RowIcon(kPrimaryNewTabIcon), IDS_AUX_BOOKMARK_THIS_TAB,
                     WindowCommand(window, IDC_BOOKMARK_THIS_TAB));
  }

  void Downloads(SidebarFlyout& flyout) {
    flyout.AddAction(RowIcon(kPrimaryDownloadsIcon), IDS_AUX_SHOW_ALL_DOWNLOADS,
                     WindowCommand(*browser(), IDC_SHOW_DOWNLOADS));
  }

  void Extensions(SidebarFlyout& flyout) {
    flyout.AddAction(RowIcon(kPrimaryExtensionsIcon),
                     IDS_AUX_MANAGE_EXTENSIONS,
                     WindowCommand(*browser(), IDC_MANAGE_EXTENSIONS));
  }

  void History(SidebarFlyout& flyout) {
    BrowserWindowInterface& window = *browser();
    flyout.AddAction(RowIcon(kPrimaryHistoryIcon), IDS_AUX_SHOW_FULL_HISTORY,
                     WindowCommand(window, IDC_SHOW_HISTORY));
    flyout.AddAction(ui::ImageModel(), IDS_AUX_CLEAR_BROWSING_DATA,
                     WindowCommand(window, IDC_CLEAR_BROWSING_DATA));
  }

  void Developers(SidebarFlyout& flyout) {
    BrowserWindowInterface& window = *browser();
    flyout.AddAction(RowIcon(kPrimaryDevelopersIcon), IDS_AUX_DEVELOPER_TOOLS,
                     WindowCommand(window, IDC_DEV_TOOLS));
    flyout.AddAction(ui::ImageModel(), IDS_AUX_JAVASCRIPT_CONSOLE,
                     WindowCommand(window, IDC_DEV_TOOLS_CONSOLE));
    flyout.AddAction(ui::ImageModel(), IDS_AUX_VIEW_SOURCE,
                     WindowCommand(window, IDC_VIEW_SOURCE));
    flyout.AddAction(ui::ImageModel(), IDS_AUX_TASK_MANAGER,
                     WindowCommand(window, IDC_TASK_MANAGER));
  }

  const bool below_;
  bool wraps_button_ = false;
};

// ----------------------------------------------------------------------------
// A profile's icon menu.

ProfileAttributesEntry* IndicatorEntry(const base::FilePath& path) {
  ProfileManager* manager =
      g_browser_process ? g_browser_process->profile_manager() : nullptr;
  return manager
             ? manager->GetProfileAttributesStorage()
                   .GetProfileAttributesWithPath(path)
             : nullptr;
}

// Whether the profile at `path` can be signed out of here: not this window's,
// and not the only one shown.
bool CanRemoveIndicatorProfile(BrowserWindowInterface* browser,
                               const base::FilePath& path) {
  ProfileManager* manager =
      g_browser_process ? g_browser_process->profile_manager() : nullptr;
  if (!browser || !manager || path.empty() || !browser->GetProfile() ||
      browser->GetProfile()->GetPath() == path) {
    return false;
  }
  ProfileAttributesStorage& storage = manager->GetProfileAttributesStorage();
  if (std::ranges::count_if(storage.GetAllProfilesAttributes(),
                            [](const ProfileAttributesEntry* entry) {
                              return !entry->IsOmitted();
                            }) < 2) {
    return false;
  }
  const ProfileAttributesEntry* entry =
      storage.GetProfileAttributesWithPath(path);
  return entry && !entry->IsOmitted();
}

// Whether the profile at `path` is loaded with the Agent extension, whose
// pages are its Settings.
bool IndicatorSettingsAvailable(const base::FilePath& path) {
  ProfileManager* manager =
      g_browser_process ? g_browser_process->profile_manager() : nullptr;
  Profile* profile = manager ? manager->GetProfileByPath(path) : nullptr;
  extensions::ExtensionRegistry* registry =
      profile ? extensions::ExtensionRegistry::Get(profile) : nullptr;
  return registry &&
         registry->GetExtensionById(aux::kAgentExtensionId,
                                    extensions::ExtensionRegistry::EVERYTHING);
}

// Asks, in a sheet on `browser`'s window, before signing out of the profile at
// `path`, naming it. It signs out only if, when confirmed, the window still
// shows the profile and account it asked from and the profile can still go.
void ConfirmRemoveIndicatorProfile(base::WeakPtr<BrowserWindowInterface> browser,
                                   const base::FilePath& path) {
  const base::WeakPtr<Profile> source =
      browser && browser->GetProfile() ? browser->GetProfile()->GetWeakPtr()
                                       : base::WeakPtr<Profile>();
  const std::string epoch =
      source ? aux::GetProfileCookieBindingEpoch(source.get()) : std::string();
  if (!IsCurrentProfileMenuSource(browser, source, epoch,
                                  /*allow_off_the_record=*/false) ||
      !CanRemoveIndicatorProfile(browser.get(), path)) {
    return;
  }
  const ProfileAttributesEntry* entry = IndicatorEntry(path);
  std::u16string name = entry ? entry->GetLocalProfileName() : std::u16string();
  if (name.empty() && entry) {
    name = entry->GetName();
  }
  const std::u16string body =
      name.empty() ? l10n_util::GetStringUTF16(IDS_AUX_DELETE_PROFILE_BODY)
                   : l10n_util::GetStringFUTF16(
                         IDS_AUX_DELETE_NAMED_PROFILE_BODY, name);
  auto dialog =
      ui::DialogModel::Builder()
          .SetInternalName("AuxDeleteProfileDialog")
          .SetTitle(l10n_util::GetStringUTF16(IDS_AUX_DELETE_PROFILE_TITLE))
          .AddParagraph(ui::DialogModelLabel(body))
          .AddOkButton(
              base::BindOnce(
                  [](base::WeakPtr<BrowserWindowInterface> sender,
                     base::WeakPtr<Profile> source, std::string epoch,
                     base::FilePath target) {
                    if (!IsCurrentProfileMenuSource(
                            sender, source, epoch,
                            /*allow_off_the_record=*/false) ||
                        !CanRemoveIndicatorProfile(sender.get(), target)) {
                      return;
                    }
                    g_browser_process->profile_manager()
                        ->GetDeleteProfileHelper()
                        .MaybeScheduleProfileForDeletion(
                            target, base::DoNothing(),
                            ProfileMetrics::DELETE_PROFILE_USER_MANAGER);
                  },
                  browser, source, epoch, path),
              ui::DialogModel::Button::Params().SetLabel(
                  l10n_util::GetStringUTF16(IDS_AUX_DELETE)))
          .AddCancelButton(base::DoNothing(),
                           ui::DialogModel::Button::Params().SetLabel(
                               l10n_util::GetStringUTF16(IDS_AUX_CANCEL)))
          .Build();
  constrained_window::ShowBrowserModal(std::move(dialog),
                                       browser->GetWindow()->GetNativeWindow());
}

// One icon of the picker: a tile that shows while it is the profile's, hovered
// or pressed, and the icon itself, stronger while it is the profile's.
class AuxIndicatorIconButton : public views::Button {
  METADATA_HEADER(AuxIndicatorIconButton, views::Button)

 public:
  AuxIndicatorIconButton(PressedCallback callback,
                         const aux::ProfileIndicatorIconDescriptor& icon,
                         bool current)
      : views::Button(std::move(callback)),
        icon_(icon.icon),
        current_(current) {
    SetAnimateOnStateChange(false);
    SetFocusBehavior(FocusBehavior::ALWAYS);
    SetPreferredSize(gfx::Size(kIconButton, kIconButton));
    const std::u16string name = l10n_util::GetStringUTF16(icon.label_id);
    SetTooltipText(name);
    GetViewAccessibility().SetName(name);
    views::InstallRoundRectHighlightPathGenerator(
        this, gfx::Insets(), aux::PopupRadiusAt(kIconGridInset));
  }

 protected:
  void PaintButtonContents(gfx::Canvas* canvas) override {
    const bool dark = GetWidget() && GetWidget()->GetColorMode() ==
                                         ui::ColorProviderKey::ColorMode::kDark;
    const SkColor ink = aux::SidebarInk(
        *this, GetColorProvider()->GetColor(ui::kColorSysOnSurface));
    if (current_ || GetState() == STATE_HOVERED ||
        GetState() == STATE_PRESSED) {
      cc::PaintFlags flags;
      flags.setAntiAlias(true);
      flags.setColor(SkColorSetA(ink, dark ? kIconFillDark : kIconFillLight));
      canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()),
                            aux::PopupRadiusAt(kIconGridInset), flags);
    }
    canvas->DrawImageInt(
        gfx::CreateVectorIcon(
            *icon_, kIconGlyph,
            SkColorSetA(ink, current_ ? kIconCurrentAlpha : kIconOtherAlpha)),
        kIconGlyphInset, kIconGlyphInset);
  }
  void StateChanged(ButtonState old_state) override { SchedulePaint(); }

 private:
  const raw_ptr<const gfx::VectorIcon> icon_;
  const bool current_;
};

BEGIN_METADATA(AuxIndicatorIconButton)
END_METADATA

// The icon picker: every profile icon, a line of eight at a time. The arrow
// keys move between them, a line up or down too, wrapping round.
class AuxIndicatorIconGrid : public views::View {
  METADATA_HEADER(AuxIndicatorIconGrid, views::View)

 public:
  AuxIndicatorIconGrid(std::string_view current,
                       base::RepeatingCallback<void(std::string)> chosen) {
    SetBorder(views::CreateEmptyBorder(gfx::Insets(kIconGridInset)));
    SetPreferredSize(gfx::Size(
        2 * kIconGridInset + kIconColumns * kIconPitch - (kIconPitch - kIconButton),
        2 * kIconGridInset + kIconLines * kIconPitch - (kIconPitch - kIconButton)));
    for (const aux::ProfileIndicatorIconDescriptor& icon :
         aux::ProfileIndicatorIcons()) {
      AddChildView(std::make_unique<AuxIndicatorIconButton>(
          base::BindRepeating(chosen, std::string(icon.name)), icon,
          icon.name == current));
    }
  }

  void Layout(PassKey) override {
    int index = 0;
    for (views::View* child : children()) {
      child->SetBounds(kIconGridInset + (index % kIconColumns) * kIconPitch,
                       kIconGridInset + (index / kIconColumns) * kIconPitch,
                       kIconButton, kIconButton);
      ++index;
    }
  }

  bool OnKeyPressed(const ui::KeyEvent& event) override {
    int step = 0;
    switch (event.key_code()) {
      case ui::VKEY_LEFT:
        step = base::i18n::IsRTL() ? 1 : -1;
        break;
      case ui::VKEY_UP:
        step = -kIconColumns;
        break;
      case ui::VKEY_RIGHT:
        step = base::i18n::IsRTL() ? -1 : 1;
        break;
      case ui::VKEY_DOWN:
        step = kIconColumns;
        break;
      default:
        return false;
    }
    views::View* focused =
        GetFocusManager() ? GetFocusManager()->GetFocusedView() : nullptr;
    const auto found = std::ranges::find(children(), focused);
    if (found == children().end()) {
      return false;
    }
    const int count = static_cast<int>(children().size());
    const int index = static_cast<int>(found - children().begin());
    children()[(index + step + count) % count]->RequestFocus();
    return true;
  }
};

BEGIN_METADATA(AuxIndicatorIconGrid)
END_METADATA

// A profile icon's menu: Change Icon, with the picker beside it, Settings when
// the profile is loaded, and Sign Out.
class AuxProfileIndicatorMenu final : public ActionPopup {
 public:
  AuxProfileIndicatorMenu(BrowserWindowInterface* browser,
                          views::View* anchor,
                          const base::FilePath& path)
      : ActionPopup(browser, anchor, views::BubbleBorder::BOTTOM_LEFT),
        path_(path) {
    set_fixed_width(kActionsMenuWidth);
    SetAccessibleTitle(
        l10n_util::GetStringUTF16(IDS_AUX_PROFILE_INDICATOR_MENU));
    // The picker opens on a press and stays until the menu goes.
    auto* change = rows()->AddChildView(std::make_unique<AuxMenuRow>(
        views::Button::PressedCallback(), IndicatorRowIcon(kIndicatorChangeIcon),
        l10n_util::GetStringUTF16(IDS_AUX_CHANGE_ICON)));
    SetFlyout(*change,
              base::BindRepeating(&AuxProfileIndicatorMenu::IconPicker,
                                  base::Unretained(this)),
              /*hover=*/false);
    if (IndicatorSettingsAvailable(path_)) {
      rows()->AddChildView(std::make_unique<AuxMenuRow>(
          base::BindRepeating(&AuxProfileIndicatorMenu::OpenSettings,
                              base::Unretained(this)),
          IndicatorRowIcon(kIndicatorSettingsIcon),
          l10n_util::GetStringUTF16(IDS_AUX_SETTINGS)));
    }
    AddMenuGap(rows());
    auto* sign_out = rows()->AddChildView(std::make_unique<AuxMenuRow>(
        base::BindRepeating(&AuxProfileIndicatorMenu::SignOut,
                            base::Unretained(this)),
        IndicatorRowIcon(kIndicatorSignOutIcon),
        l10n_util::GetStringUTF16(IDS_AUX_SIGN_OUT)));
    sign_out->SetEnabled(CanRemoveIndicatorProfile(browser, path_));
  }

 protected:
  void OnClosing() override {
    ForgetOwnedPrimaryProfileMenu(browser(), GetWidget());
    ActionPopup::OnClosing();
  }

 private:
  // This menu's icons take the full text colour.
  static ui::ImageModel IndicatorRowIcon(const gfx::VectorIcon& icon) {
    return ui::ImageModel::FromVectorIcon(icon, ui::kColorSysOnSurface,
                                          kRowIcon);
  }

  std::unique_ptr<MenuPopup> IconPicker(AuxMenuRow& row) {
    ProfileAttributesEntry* entry = IndicatorEntry(path_);
    if (!entry) {
      return nullptr;
    }
    auto flyout =
        std::make_unique<SidebarFlyout>(browser(), row, FlyoutArrow());
    // The grid is the whole submenu, its own inset its only margin.
    flyout->rows()->SetBorder(nullptr);
    flyout->rows()->AddChildView(std::make_unique<AuxIndicatorIconGrid>(
        entry->GetAuxProfileIndicatorIconName(),
        base::BindRepeating(&AuxProfileIndicatorMenu::Choose,
                            base::Unretained(this))));
    return flyout;
  }

  // Writes an icon the picker knows, if it changes anything, once every menu
  // has gone.
  void Choose(std::string name) {
    const bool known = std::ranges::any_of(
        aux::ProfileIndicatorIcons(),
        [&name](const aux::ProfileIndicatorIconDescriptor& icon) {
          return icon.name == name;
        });
    if (!known || !IndicatorEntry(path_)) {
      CloseMenu();
      return;
    }
    RunProfileMenuAction(base::BindOnce(
        [](base::FilePath path, std::string name, BrowserWindowInterface&) {
          ProfileAttributesEntry* entry = IndicatorEntry(path);
          if (entry && entry->GetAuxProfileIndicatorIconName() != name) {
            entry->SetAuxProfileIndicatorIconName(name);
          }
        },
        path_, std::move(name)));
  }

  // Settings opens in a window of the profile, on General.
  void OpenSettings() {
    if (!browser() || !IndicatorSettingsAvailable(path_)) {
      CloseMenu();
      return;
    }
    RunProfileMenuAction(base::BindOnce(
        [](base::FilePath path, BrowserWindowInterface& browser) {
          aux::ProfileSwitchRequest::Dispatch(
              browser.GetWeakPtr(), path, base::BindOnce([](Browser* opened) {
                if (opened) {
                  aux::OpenAccountRoute(*opened, "/settings/general");
                }
              }));
        },
        path_));
  }

  void SignOut() {
    if (browser() && CanRemoveIndicatorProfile(browser(), path_)) {
      RunProfileMenuAction(base::BindOnce(
          [](base::FilePath path, BrowserWindowInterface& browser) {
            ConfirmRemoveIndicatorProfile(browser.GetWeakPtr(), path);
          },
          path_));
      return;
    }
    CloseMenu();
  }

  const base::FilePath path_;
};

// ----------------------------------------------------------------------------
// Agent desk pages.

// A page of the Agent extension's desk (aux-desk.html) at `route`, loaded once
// the extension is ready, on a clear ground. It closes as the page does.
class DeskSurface : public views::WebView,
                    public extensions::ExtensionRegistryObserver {
  METADATA_HEADER(DeskSurface, views::WebView)

 public:
  DeskSurface(Profile* profile,
              std::string route,
              base::OnceClosure closed = {})
      : views::WebView(profile),
        profile_(profile->GetWeakPtr()),
        route_(std::move(route)),
        closed_(std::move(closed)) {
    auto* registry = extensions::ExtensionRegistry::Get(profile);
    if (const extensions::Extension* extension =
            registry->GetExtensionById(aux::kAgentExtensionId,
                                       extensions::ExtensionRegistry::ENABLED)) {
      Load(*extension);
    } else {
      registry_.Observe(registry);
    }
  }
  DeskSurface(const DeskSurface&) = delete;
  DeskSurface& operator=(const DeskSurface&) = delete;
  ~DeskSurface() override = default;

  // extensions::ExtensionRegistryObserver:
  void OnExtensionLoaded(content::BrowserContext* browser_context,
                         const extensions::Extension* extension) override {
    if (extension->id() != aux::kAgentExtensionId) {
      return;
    }
    registry_.Reset();
    Load(*extension);
  }
  void OnShutdown(extensions::ExtensionRegistry* registry) override {
    registry_.Reset();
  }

  // Sizes the page to its content, up to `maximum`, from its first painted
  // frame, and at `initial` until then. The blank document before it is only
  // its minimum height: following that would show a cropped first frame and
  // move the rows under a pointer that hasn't moved.
  void SizeFromPage(gfx::Size initial, gfx::Size maximum) {
    SetPreferredSize(initial);
    maximum_ = maximum;
  }

  // content::WebContentsObserver:
  void DidFirstVisuallyNonEmptyPaint() override {
    if (!maximum_.IsEmpty()) {
      EnableSizingFromWebContents(
          gfx::Size(maximum_.width(), kMinimumHeight), maximum_);
    }
  }

  // content::WebContentsDelegate:
  void CloseContents(content::WebContents* source) override {
    if (closed_) {
      std::move(closed_).Run();
    }
  }

 private:
  static constexpr int kMinimumHeight = 108;

  void Load(const extensions::Extension& extension) {
    if (!profile_) {
      return;
    }
    if (content::WebContents* contents = GetWebContents()) {
      views::WebContentsSetBackgroundColor::CreateForWebContentsWithColor(
          contents, SK_ColorTRANSPARENT);
      aux::RefreshAuxPageTints(*contents);
    }
    LoadInitialURL(extension.GetResourceURL("aux-desk.html#" + route_));
  }

  base::WeakPtr<Profile> profile_;
  const std::string route_;
  base::OnceClosure closed_;
  gfx::Size maximum_;
  base::ScopedObservation<extensions::ExtensionRegistry,
                          extensions::ExtensionRegistryObserver>
      registry_{this};
};

BEGIN_METADATA(DeskSurface)
END_METADATA

bool IsDeskSection(std::string_view section) {
  return section == "windows" || section == "tools" ||
         section == "organize" || section == "tabs";
}

// The Add page's section that lists a New item.
std::string_view NewItemSection(std::string_view key) {
  if (key == "tab" || key == "little" || key == "split" || key == "stacked") {
    return "windows";
  }
  if (key == "space" || key == "folder" || key == "live") {
    return "organize";
  }
  return "tools";
}

// The flyout beside the Add page's hovered section: native rows, or the open
// tabs page. One window serves every section and only its content changes, so
// nothing flashes as the pointer moves between sections.
class DeskFlyout final : public aux::AuxMenuBubble {
 public:
  DeskFlyout(views::View* anchor, bool leading)
      : aux::AuxMenuBubble(anchor, leading ? views::BubbleBorder::RIGHT_TOP
                                           : views::BubbleBorder::LEFT_TOP) {
    SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
    SetShowCloseButton(false);
    SetUseAnchorWindowBounds(false);
    set_margins(gfx::Insets());
    SetCanActivate(false);
    set_close_on_deactivate(false);
    set_focus_traversable_from_anchor_view(false);
    auto host = std::make_unique<views::View>();
    host->SetUseDefaultFillLayout(true);
    SetContentsView(std::move(host));
  }
  DeskFlyout(const DeskFlyout&) = delete;
  DeskFlyout& operator=(const DeskFlyout&) = delete;
  ~DeskFlyout() override = default;

  base::WeakPtr<DeskFlyout> GetWeakPtr() { return weak_.GetWeakPtr(); }

  // Shows `content`, `width` wide, level with the row `top` down the anchor.
  void ShowContent(std::unique_ptr<views::View> content, int width, int top) {
    top_ = top;
    set_fixed_width(width);
    views::View* host = GetContentsView();
    host->RemoveAllChildViews();
    host->AddChildView(std::move(content));
    if (GetWidget()) {
      SizeToContents();
    }
  }

  // Hands back what it shows, so it can be shown again later.
  std::unique_ptr<views::View> TakeContent() {
    views::View* host = GetContentsView();
    if (host->children().empty()) {
      return nullptr;
    }
    return host->RemoveChildViewT(host->children().front().get());
  }

  gfx::Rect GetAnchorRect() const override {
    gfx::Rect rect = aux::AuxMenuBubble::GetAnchorRect();
    rect.set_y(rect.y() + top_);
    rect.set_height(kRowHeight);
    return rect;
  }

 private:
  int top_ = 0;
  base::WeakPtrFactory<DeskFlyout> weak_{this};
};

class DeskAddMenu;

// The Add page's menu, and the one flyout it has open.
class DeskMenuOwner : public base::SupportsUserData::Data {
 public:
  static constexpr char kKey[] = "aux-desk-menu-owner";
  static DeskMenuOwner* From(content::WebContents& contents) {
    return static_cast<DeskMenuOwner*>(contents.GetUserData(kKey));
  }
  static DeskMenuOwner& For(content::WebContents& contents) {
    DeskMenuOwner* owner = From(contents);
    if (!owner) {
      auto created = std::make_unique<DeskMenuOwner>();
      owner = created.get();
      contents.SetUserData(kKey, std::move(created));
    }
    return *owner;
  }
  ~DeskMenuOwner() override {
    if (popup_) {
      popup_->Close();
    }
  }

  DeskAddMenu* menu() const { return menu_.get(); }
  void set_menu(base::WeakPtr<DeskAddMenu> menu) { menu_ = std::move(menu); }

  views::Widget* popup() const { return popup_.get(); }

  void Replace(views::Widget* popup) {
    if (popup_ && popup_.get() != popup) {
      std::exchange(popup_, nullptr)->Close();
    }
    popup_ = popup ? popup->GetWeakPtr() : nullptr;
  }

 private:
  base::WeakPtr<DeskAddMenu> menu_;
  base::WeakPtr<views::Widget> popup_;
};

// The sidebar footer's + menu as the desk's Add page for the `active` tab,
// growing up from the control that opened it, with focus in the page. Its
// sections open flyouts beside it. A press anywhere but in it or its flyout
// closes it, as the page can, and its flyout goes with it.
class DeskAddMenu final : public aux::AuxMenuBubble {
 public:
  DeskAddMenu(BrowserWindowInterface& browser, views::View* anchor,
              int active, bool below)
      : aux::AuxMenuBubble(anchor,
                           below ? views::BubbleBorder::TOP_RIGHT
                                 : views::BubbleBorder::BOTTOM_LEFT,
                           views::BubbleBorder::DIALOG_SHADOW,
                           /*autosize=*/true),
        below_(below),
        outside_press_(base::BindRepeating(&DeskAddMenu::OnPress,
                                           base::Unretained(this))) {
    SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
    SetShowCloseButton(false);
    set_margins(gfx::Insets());
    RegisterWindowClosingCallback(
        base::BindOnce(&DeskAddMenu::CloseFlyout, weak_.GetWeakPtr()));
    auto surface = std::make_unique<DeskSurface>(
        browser.GetProfile(),
        "add:" + base::NumberToString(active) + ":" +
            base::NumberToString(browser.GetSessionID().id()),
        base::BindOnce(&DeskAddMenu::Close, weak_.GetWeakPtr()));
    surface->GetViewAccessibility().SetName(u"Add");
    // Inside the window, and from the start at the height the page usually
    // measures, so its foot stays put as it settles.
    const gfx::Size window =
        anchor->GetWidget()->GetWindowBoundsInScreen().size();
    const int width = std::clamp(window.width() - 16, 260, 352);
    const int height = std::clamp(window.height() - (below ? 144 : 100), 180, 520);
    const int initial =
        kUsualHeight +
        (browser.GetTabStripModel()->count() > 1 ? kRowHeight : 0);
    surface->SizeFromPage(gfx::Size(width, std::min(initial, height)),
                          gfx::Size(width, height));
    surface_ = surface.get();
    if (below_) {
      SetContentsView(CompactMenuBody(browser, std::move(surface)));
    } else {
      SetContentsView(std::move(surface));
    }
    DeskMenuOwner::For(*surface_->GetWebContents())
        .set_menu(weak_.GetWeakPtr());
  }

  // The page's own + lands over the control that opened it.
  gfx::Rect GetAnchorRect() const override {
    if (below_) {
      return aux::AuxMenuBubble::GetAnchorRect();
    }
    const gfx::Point center = aux::AuxMenuBubble::GetAnchorRect().CenterPoint();
    return gfx::Rect(center.x() - kAnchorWidth / 2, center.y() + kAnchorDrop,
                     kAnchorWidth, 1);
  }

  void Focus() { surface_->RequestFocus(); }

  // Starts the open tabs page while the menu is still opening, so its flyout
  // shows at once.
  void PrepareTabs(BrowserWindowInterface& browser, int active) {
    tabs_ = std::make_unique<DeskSurface>(
        browser.GetProfile(),
        "flyout:" + base::NumberToString(active) + ":tabs:" +
            base::NumberToString(browser.GetSessionID().id()),
        base::BindOnce(&DeskAddMenu::Close, weak_.GetWeakPtr()));
    tabs_->GetViewAccessibility().SetName(u"Add");
  }

  // Shows `section`'s flyout level with the row `top` down the page, `rows`
  // rows tall for the open tabs; an empty section closes it.
  bool ShowFlyout(BrowserWindowInterface& browser,
                  int active,
                  std::string_view section,
                  int top,
                  int rows) {
    views::Widget* widget = GetWidget();
    if (!widget || widget->IsClosed()) {
      return false;
    }
    if (section.empty()) {
      CloseFlyout();
      return true;
    }
    if (!IsDeskSection(section) || top < 0 || top >= surface_->height()) {
      return false;
    }
    views::Widget* open = owner() ? owner()->popup() : nullptr;
    const bool reuse = panel_ && open && !open->IsClosed();
    if (reuse && section_ == section && top_ == top) {
      return true;
    }
    std::unique_ptr<views::View> content;
    if (section == "tabs") {
      if (reuse && section_ == "tabs") {
        tabs_ = panel_->TakeContent();
      }
      if (!tabs_) {
        PrepareTabs(browser, active);
      }
      tabs_->SetPreferredSize(
          gfx::Size(kTabsWidth, 2 * aux::kPopupInset +
                                    kRowHeight * std::clamp(rows, 1, kTabsRows)));
      content = std::move(tabs_);
    } else {
      content = MenuColumn(gfx::Insets(aux::kPopupInset));
      for (const NewItem& item : NewItems(browser)) {
        if (NewItemSection(item.key) != section) {
          continue;
        }
        AddCommandItem(*content, browser, item,
                       base::BindRepeating(&DeskAddMenu::Run,
                                           weak_.GetWeakPtr(),
                                           browser.GetWeakPtr(), active,
                                           std::string(item.key)));
      }
      if (content->children().empty()) {
        return false;
      }
      if (reuse && section_ == "tabs") {
        tabs_ = panel_->TakeContent();
      }
    }
    const int width = section == "tabs" ? kTabsWidth : kFlyoutWidth;
    section_ = std::string(section);
    top_ = top;
    if (reuse) {
      panel_->ShowContent(std::move(content), width, top);
      WatchFlyout();
      return true;
    }
    auto panel = std::make_unique<DeskFlyout>(surface_.get(), below_);
    panel_ = panel->GetWeakPtr();
    panel->ShowContent(std::move(content), width, top);
    views::Widget* flyout = aux::CreateAuxBubble(std::move(panel));
    DeskMenuOwner::For(*surface_->GetWebContents()).Replace(flyout);
    // On macOS an inactive window misses hover and the first click unless it
    // floats.
    flyout->SetZOrderLevel(ui::ZOrderLevel::kFloatingWindow);
    flyout->ShowInactive();
    aux::RevealFromAnchor(*surface_, *flyout);
    WatchFlyout();
    return true;
  }

  // `closed` runs once the flyout now showing goes; one waiting before it
  // runs now.
  void OnFlyoutClosed(base::OnceClosure closed) {
    closed_ = base::ScopedClosureRunner(std::move(closed));
  }

 private:
  // Six actions, the section links and search.
  static constexpr int kUsualHeight = 372;
  static constexpr int kAnchorWidth = 44;
  static constexpr int kAnchorDrop = 21;
  // The flyouts' widths, and the most open tabs shown before the page
  // scrolls.
  static constexpr int kFlyoutWidth = 280;
  static constexpr int kTabsWidth = 320;
  static constexpr int kTabsRows = 12;

  DeskMenuOwner* owner() {
    content::WebContents* contents = surface_->web_contents();
    return contents ? DeskMenuOwner::From(*contents) : nullptr;
  }

  void Close() {
    if (views::Widget* widget = GetWidget(); widget && !widget->IsClosed()) {
      widget->Close();
    }
  }

  // Runs a row's item, if the tab the menu opened for is still the active one.
  void Run(base::WeakPtr<BrowserWindowInterface> browser,
           int active,
           const std::string& key) {
    content::WebContents* page =
        browser ? browser->GetTabStripModel()->GetActiveWebContents() : nullptr;
    const bool current =
        page && sessions::SessionTabHelper::IdForTab(page).id() == active;
    Close();
    if (current) {
      RunAuxNewMenuItem(*browser, key);
    }
  }

  void WatchFlyout() {
    views::Widget* flyout = owner() ? owner()->popup() : nullptr;
    if (!flyout) {
      return;
    }
    exit_.Watch(*surface_, flyout->GetWeakPtr(), top_,
                base::BindOnce(&DeskAddMenu::CloseFlyout, weak_.GetWeakPtr()));
  }

  void CloseFlyout() {
    exit_.Stop();
    if (DeskMenuOwner* menus = owner()) {
      menus->Replace(nullptr);
    }
    panel_.reset();
    section_.clear();
    closed_.RunAndReset();
  }

  void OnPress(gfx::NativeWindow window, const gfx::Point& screen) {
    views::Widget* widget = GetWidget();
    if (!widget || widget->IsClosed() || window == widget->GetNativeWindow()) {
      return;
    }
    if (DeskMenuOwner* menus = owner()) {
      views::Widget* flyout = menus->popup();
      if (flyout && window == flyout->GetNativeWindow()) {
        return;
      }
    }
    widget->Close();
  }

  const bool below_;
  raw_ptr<DeskSurface> surface_ = nullptr;
  aux::MouseDownMonitor outside_press_;
  // The open tabs page while no flyout shows it.
  std::unique_ptr<views::View> tabs_;
  base::WeakPtr<DeskFlyout> panel_;
  std::string section_;
  int top_ = 0;
  FlyoutExit exit_;
  base::ScopedClosureRunner closed_;
  base::WeakPtrFactory<DeskAddMenu> weak_{this};
};

// Note actions from the Notes library: a native menu of `labels`, one of which
// may hold the `targets` to move a note to, at a point of the library's page.
// It answers once with the chosen command (1-based across labels and then
// targets), or 0 when nothing was chosen. Only labels cross from the page; the
// menu lives with the page and never holds its objects.
class NoteMenu final : public base::SupportsUserData::Data,
                       public ui::SimpleMenuModel::Delegate {
 public:
  static constexpr char kKey[] = "aux-note-menu";

  // The last label, after another, is set apart by a line.
  NoteMenu(const base::ListValue& labels,
           const base::ListValue& targets,
           int move,
           base::OnceCallback<void(int)> selected)
      : selected_(std::move(selected)) {
    const int count = static_cast<int>(labels.size());
    int command = 0;
    for (const base::Value& value : labels) {
      const std::u16string label = base::UTF8ToUTF16(value.GetString());
      if (++command == move) {
        model_.AddSubMenu(command, label, &targets_);
        continue;
      }
      if (command > 1 && command == count) {
        model_.AddSeparator(ui::NORMAL_SEPARATOR);
      }
      model_.AddItem(command, label);
    }
    for (const base::Value& target : targets) {
      targets_.AddItem(++command, base::UTF8ToUTF16(target.GetString()));
    }
    runner_ = std::make_unique<aux::ActionMenu>(
        &model_, base::BindRepeating(&NoteMenu::Closed, weak_.GetWeakPtr()));
  }
  ~NoteMenu() override {
    weak_.InvalidateWeakPtrs();
    runner_.reset();
    Answer(0);
  }

  void Run(views::Widget* owner, const gfx::Rect& trigger) {
    const base::WeakPtr<NoteMenu> alive = weak_.GetWeakPtr();
    runner_->Run(owner, trigger, ui::mojom::MenuSourceType::kMouse);
    if (alive && !runner_->IsRunning()) {
      Closed();
    }
  }

  // ui::SimpleMenuModel::Delegate:
  void ExecuteCommand(int command_id, int event_flags) override {
    Answer(command_id);
  }

 private:
  void Closed() {
    // A chosen item is executed as the menu closes; answer 0 only if none was.
    // It stays with the page until the next request or the page goes.
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&NoteMenu::Answer, weak_.GetWeakPtr(), 0));
  }

  void Answer(int command) {
    if (selected_) {
      std::move(selected_).Run(command);
    }
  }

  base::OnceCallback<void(int)> selected_;
  ui::SimpleMenuModel targets_{this};
  ui::SimpleMenuModel model_{this};
  std::unique_ptr<aux::ActionMenu> runner_;
  base::WeakPtrFactory<NoteMenu> weak_{this};
};

// A list of strings, none of them empty.
bool IsLabelList(const base::ListValue& list) {
  return std::ranges::all_of(list, [](const base::Value& value) {
    return value.is_string() && !value.GetString().empty();
  });
}

}  // namespace

void ShowAuxNoteMenu(content::WebContents& sender,
                     const base::DictValue& request,
                     base::OnceCallback<void(int)> selected) {
  views::Widget* owner =
      views::Widget::GetWidgetForNativeWindow(sender.GetTopLevelNativeWindow());
  const gfx::Rect page = sender.GetContainerBounds();
  const base::ListValue* labels = request.FindList("labels");
  const base::ListValue* targets = request.FindList("targets");
  const int move = request.FindInt("move").value_or(0);
  // Where the page asked, as fractions of its own view, so it holds across
  // zoom and screen scale.
  const double x = request.FindDouble("x").value_or(-1);
  const double y = request.FindDouble("y").value_or(-1);
  if (!owner || !owner->IsVisible() || page.IsEmpty() ||
      !(x >= 0 && x <= 1 && y >= 0 && y <= 1) || !labels || labels->empty() ||
      !targets || !IsLabelList(*labels) || !IsLabelList(*targets) ||
      move < 0 || move > static_cast<int>(labels->size()) ||
      (move == 0) != targets->empty()) {
    std::move(selected).Run(0);
    return;
  }
  // The menu opens from a small square centred on that point.
  const gfx::Rect trigger(
      page.x() + std::lround(page.width() * x) - kNoteTrigger / 2,
      page.y() + std::lround(page.height() * y) - kNoteTrigger / 2,
      kNoteTrigger, kNoteTrigger);
  // A new request replaces one still open, which answers 0.
  auto menu = std::make_unique<NoteMenu>(*labels, *targets, move,
                                         std::move(selected));
  NoteMenu* running = menu.get();
  sender.SetUserData(NoteMenu::kKey, std::move(menu));
  running->Run(owner, trigger);
}

void ShowAuxProfileMenu(BrowserWindowInterface* browser,
                        views::View* anchor,
                        bool below) {
  if (!browser || !anchor || !anchor->GetWidget()) {
    return;
  }
  ShowPrimaryProfileMenu(
      browser, anchor,
      std::make_unique<AuxProfileMenu>(browser, anchor, below));
}

bool IsAuxProfileMenuShowing(BrowserWindowInterface* browser) {
  auto& owners = PrimaryProfileMenuOwners();
  auto it = owners.find(browser);
  return it != owners.end() && it->second && it->second->IsVisible();
}

std::unique_ptr<views::View> CreateAuxSplitObserver(
    BrowserWindowInterface& browser) {
  // A window's own desk page keeps unsent chat attachments in step as panes
  // change. It has no row, focus or space of its own.
  auto surface = std::make_unique<DeskSurface>(
      browser.GetProfile(),
      "sidebar:" + base::NumberToString(browser.GetSessionID().id()));
  surface->SetVisible(false);
  surface->SetFocusBehavior(views::View::FocusBehavior::NEVER);
  surface->GetViewAccessibility().SetName(u"Split tabs");
  return surface;
}

bool ShowAuxNewSubmenu(content::WebContents* sender,
                       BrowserWindowInterface& browser,
                       int active,
                       std::string_view section,
                       int top,
                       int rows,
                       base::OnceClosure closed) {
  if (!sender || (!section.empty() && !IsDeskSection(section))) {
    return false;
  }
  // Only the desk's own New menu, for this window, opens its submenus.
  const GURL& url = sender->GetLastCommittedURL();
  const std::string window = base::NumberToString(browser.GetSessionID().id());
  const std::vector<std::string> parts = base::SplitString(
      url.ref(), ":", base::KEEP_WHITESPACE, base::SPLIT_WANT_ALL);
  if (url.host() != aux::kAgentExtensionId || url.path() != "/aux-desk.html" ||
      parts.size() != 3 || parts[0] != "add" ||
      parts[1] != base::NumberToString(active) || parts[2] != window) {
    return false;
  }
  DeskMenuOwner* owner = DeskMenuOwner::From(*sender);
  DeskAddMenu* menu = owner ? owner->menu() : nullptr;
  if (!menu || !menu->ShowFlyout(browser, active, section, top, rows)) {
    return false;
  }
  if (!section.empty()) {
    menu->OnFlyoutClosed(std::move(closed));
  }
  return true;
}

base::ListValue AuxNewMenuItems(BrowserWindowInterface& browser) {
  base::ListValue items;
  for (const NewItem& item : NewItems(browser)) {
    items.Append(
        base::DictValue()
            .Set("key", item.key)
            .Set("label", l10n_util::GetStringUTF8(item.label))
            .Set("shortcut",
                 item.command ? base::UTF16ToUTF8(ShortcutText(
                                    browser.GetProfile(), item.command))
                              : std::string())
            .Set("enabled", NewItemEnabled(browser, item)));
  }
  return items;
}

bool RunAuxNewMenuItem(BrowserWindowInterface& browser, std::string_view key) {
  for (const NewItem& item : NewItems(browser)) {
    if (item.key != key) {
      continue;
    }
    if (!NewItemEnabled(browser, item)) {
      return false;
    }
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE,
        base::BindOnce(
            [](base::WeakPtr<BrowserWindowInterface> browser, NewItem item) {
              if (browser && NewItemEnabled(*browser, item)) {
                RunNewItem(*browser, item);
              }
            },
            browser.GetWeakPtr(), item));
    return true;
  }
  return false;
}

base::WeakPtr<views::Widget> ShowAuxNewMenu(BrowserWindowInterface* browser,
                                            views::View* anchor,
                                            bool below) {
  if (!browser || !anchor || !anchor->GetWidget()) {
    return nullptr;
  }
  // The desk's Add page for an ordinary window's active tab. The native list
  // in private windows and other kinds of window, for a ghost tab, while the
  // window closes, and until the Agent extension and the window's
  // organization are ready.
  Profile* profile = browser->GetProfile();
  TabStripModel* model = browser->GetTabStripModel();
  content::WebContents* active =
      model ? model->GetActiveWebContents() : nullptr;
  auto* registry = extensions::ExtensionRegistry::Get(profile);
  if (!profile->IsOffTheRecord() && active && !model->closing_all() &&
      browser->GetType() == BrowserWindowInterface::TYPE_NORMAL &&
      !aux::ghost::IsGhost(active) && registry &&
      registry->GetExtensionById(aux::kAgentExtensionId,
                                 extensions::ExtensionRegistry::ENABLED) &&
      aux::AuxOrganizationWindowController::FromBrowser(browser)) {
    auto menu = std::make_unique<DeskAddMenu>(
        *browser, anchor, sessions::SessionTabHelper::IdForTab(active).id(),
        below);
    DeskAddMenu* add = menu.get();
    views::Widget* widget = aux::CreateAuxBubble(std::move(menu));
    if (model->count() > 1) {
      add->PrepareTabs(*browser,
                       sessions::SessionTabHelper::IdForTab(active).id());
    }
    widget->Show();
    add->Focus();
    return widget->GetWeakPtr();
  }
  views::Widget* widget =
      MenuPopup::Show(std::make_unique<AuxNewMenu>(browser, anchor, below));
  return widget->GetWeakPtr();
}

base::WeakPtr<views::Widget> ShowAuxSpaceSwitcher(
    BrowserWindowInterface* browser,
    views::View* anchor,
    base::OnceClosure closed) {
  if (!browser || !anchor || !anchor->GetWidget()) {
    return nullptr;
  }
  // From a button in the window's trailing half (the tab strip's end, with
  // tabs across the top) the list hangs by its right edge, so it stays inside
  // the window; from the sidebar's top row it hangs by its left.
  const bool trailing =
      anchor->GetBoundsInScreen().CenterPoint().x() >
      anchor->GetWidget()->GetWindowBoundsInScreen().CenterPoint().x();
  const views::BubbleBorder::Arrow arrow =
      trailing ? views::BubbleBorder::TOP_RIGHT : views::BubbleBorder::TOP_LEFT;
  // An Incognito or Guest window has no Spaces; its button says what the
  // window is instead.
  Profile* profile = browser->GetProfile();
  std::unique_ptr<MenuPopup> menu;
  if (profile->IsIncognitoProfile() || profile->IsGuestSession()) {
    menu = std::make_unique<AuxPrivateModeMenu>(browser, anchor,
                                                std::move(closed), arrow);
  } else {
    menu = std::make_unique<AuxSpaceSwitcherMenu>(
        browser, anchor, std::move(closed),
        AuxSpaceSwitcherMenu::Style::kHeader, arrow);
  }
  return MenuPopup::Show(std::move(menu))->GetWeakPtr();
}

base::WeakPtr<views::Widget> ShowAuxFolderMenu(BrowserWindowInterface* browser,
                                               views::View* anchor,
                                               int64_t folder,
                                               base::OnceClosure closed) {
  if (!browser || !anchor || !anchor->GetWidget()) {
    return nullptr;
  }
  views::Widget* widget = MenuPopup::Show(std::make_unique<AuxFolderMenu>(
      browser, anchor, folder, std::move(closed)));
  return widget->GetWeakPtr();
}

base::WeakPtr<views::Widget> ShowAuxSpaceSwitcherSubmenu(
    BrowserWindowInterface* browser,
    views::View* anchor,
    base::OnceClosure closed,
    bool leftward) {
  if (!browser || !anchor || !anchor->GetWidget()) {
    return nullptr;
  }
  // The list opens on the side asked for when it fits there, else on the
  // other, its top level with the anchor's.
  const gfx::Rect bounds = anchor->GetBoundsInScreen();
  const gfx::Rect screen =
      display::Screen::Get()->GetDisplayMatching(bounds).work_area();
  if (leftward && bounds.x() - kSwitcherMaxWidth < screen.x()) {
    leftward = false;
  } else if (!leftward && bounds.right() + kSwitcherMaxWidth > screen.right() &&
             bounds.x() - kSwitcherMaxWidth >= screen.x()) {
    leftward = true;
  }
  auto menu = std::make_unique<AuxSpaceSwitcherMenu>(
      browser, anchor, std::move(closed),
      AuxSpaceSwitcherMenu::Style::kSubmenu,
      leftward ? views::BubbleBorder::RIGHT_TOP
               : views::BubbleBorder::LEFT_TOP);
  menu->set_adjust_if_offscreen(false);
  views::Widget* widget = MenuPopup::Show(std::move(menu));
  aux::RevealFromAnchor(*anchor, *widget);
  return widget->GetWeakPtr();
}

void ShowAuxProfileActions(BrowserWindowInterface* browser,
                           views::View* anchor,
                           const base::FilePath& path) {
  if (!browser || !anchor || !anchor->GetWidget() || path.empty() ||
      !IndicatorEntry(path)) {
    return;
  }
  ShowPrimaryProfileMenu(
      browser, anchor,
      std::make_unique<AuxProfileIndicatorMenu>(browser, anchor, path));
}
