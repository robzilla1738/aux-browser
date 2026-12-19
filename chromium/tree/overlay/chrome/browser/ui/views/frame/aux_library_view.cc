// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_library_view.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_contents_view.h"

#include <algorithm>
#include <cmath>
#include <map>
#include <set>
#include <utility>

#include "base/functional/bind.h"
#include "base/i18n/case_conversion.h"
#include "base/i18n/icubridge/date_time_formatter.h"
#include "base/i18n/icubridge/icu_bridge.h"
#include "base/memory/raw_ref.h"
#include "base/notreached.h"
#include "base/scoped_observation.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/time/time.h"
#include "cc/paint/paint_flags.h"
#include "chrome/app/vector_icons/vector_icons.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/views/frame/aux_capsule.h"
#include "chrome/browser/ui/views/frame/aux_chat_row.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/browser/ui/views/frame/aux_chats_controller.h"
#include "chrome/browser/ui/views/frame/aux_emoji_picker.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_haptics.h"
#include "chrome/browser/ui/views/frame/aux_library_folder_row.h"
#include "chrome/browser/ui/views/frame/aux_mouse_down_monitor.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_toast.h"
#include "chrome/browser/ui/views/frame/aux_section_clip_view.h"
#include "chrome/browser/ui/views/frame/aux_section_view.h"
#include "chrome/grit/aux_library_strings.h"
#include "chrome/grit/generated_resources.h"
#include "components/prefs/pref_registry_simple.h"
#include "components/prefs/pref_service.h"
#include "components/prefs/scoped_user_pref_update.h"
#include "components/vector_icons/vector_icons.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/ime/text_edit_commands.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/events/event.h"
#include "ui/events/event_handler.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/layer_animation_observer.h"
#include "ui/compositor/layer_animator.h"
#include "ui/compositor/scoped_layer_animation_settings.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/geometry/transform.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/paint_vector_icon.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/strings/grit/ui_strings.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/controls/button/image_button.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/button/menu_button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/focus/focus_manager.h"
#include "chrome/browser/ui/views/frame/aux_action_menu.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/controls/separator.h"
#include "ui/views/controls/textfield/textfield.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/layout/flex_layout.h"
#include "ui/views/style/typography.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/view_observer.h"
#include "ui/views/view_utils.h"
#include "ui/views/animation/animation_delegate_views.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/color/color_provider_key.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {
#include "chrome/browser/ui/views/frame/aux_library_icons.inc"

// Where the chats' titles start: the view's 6px inset plus a row's 8px padding.
constexpr int kRowText = 14;
// Chat actions end 8px from the row edge and have a 24px target.
constexpr int kTrailingControlCenter = 8 + 24 / 2;
constexpr int kHeaderActionWidth = 28;
// A folder's chats start under its name: past the folder icon and its gap.
constexpr int kFolderIndent = 24;
// How many chats a list shows at first, and how many more each Show more adds.
constexpr size_t kHomeChats = 3;
constexpr size_t kFolderChats = 5;
constexpr size_t kListChats = 15;

constexpr char kActivityStylePref[] = "aux.library.activity_style";
struct ShelfDescription {
  const char* key;
  int title;
  std::vector<LibraryChat> Activity::*chats;
};
constexpr ShelfDescription kActivityShelves[] = {
    {"pinned", IDS_AUX_LIBRARY_PINNED, &Activity::pinned},
    // Keep the previous keys so existing fold choices follow their groups.
    {"working", IDS_AUX_LIBRARY_ACTIVE, &Activity::active},
    {"active", IDS_AUX_LIBRARY_RECENT, &Activity::recent},
    {"snoozed", IDS_AUX_LIBRARY_SNOOZED, &Activity::snoozed},
    {"settled", IDS_AUX_LIBRARY_SETTLED, &Activity::settled},
};
constexpr char kProjectPinsPref[] = "aux.library.pinned_projects";
// Closed groups: "project:<id>" for a folder, "section:<name>" for a section
// ("section:date:<when>" for a date: today, 2026-10, 2025…).
constexpr char kCollapsedPref[] = "aux.library.collapsed";  // Legacy shared folds.
constexpr char kAccountFolds[] = "aux.library.account_folds";
// The icon chosen for a Project's folder, by Project id: an emoji or a glyph name.
constexpr char kProjectIconsPref[] = "aux.library.project_icons";
constexpr char kProjectOrderPref[] = "aux.library.project_order";

// List keys for Show more: a Project's chats, the chats in no Project, and Activity's.
constexpr char kProjectPrefix[] = "project:";
size_t ListPageSize(const std::string& key) {
  if (key.starts_with("home-")) return kHomeChats;
  return key.starts_with(kProjectPrefix) ? kFolderChats : kListChats;
}
bool ClosedByDefault(const std::string& key) {
  return key.starts_with(kProjectPrefix) || key == "section:home-recent" ||
         key == "section:home-settled" || key == "section:home-snoozed";
}
std::string ProjectList(const std::string& id) { return kProjectPrefix + id; }
// How long typing pauses before the search reads the chats' messages.
constexpr auto kMessageSearchDelay = base::Milliseconds(250);

enum LibraryCommand { kNewChatInProject = 1, kChangeIcon, kCollapseAll, kExpandAll,
                     kMoveProjectUp, kMoveProjectDown, kRestoreProjectOrder,
                     kAddProjectFolderToTabs, kToggleProjectPin,
                     kLibraryHome, kAllChats, kAllProjects, kBackToSpace, kCreateChat, kCreateProject,
                     kContinueFromTool, kNotes, kCreateNote };

// A date group's caption: Today, Yesterday, Previous 7 days, Previous 30 days,
// then the month ("October") or the year ("2025") in the user's language.
std::u16string DateTitle(const DateGroup& group) {
  switch (group.bucket) {
    case DateBucket::kToday: return l10n_util::GetStringUTF16(IDS_PAST_TIME_TODAY);
    case DateBucket::kYesterday: return l10n_util::GetStringUTF16(IDS_PAST_TIME_YESTERDAY);
    case DateBucket::kPrevious7Days: return l10n_util::GetStringUTF16(IDS_AUX_LIBRARY_PREVIOUS_7_DAYS);
    case DateBucket::kPrevious30Days: return l10n_util::GetStringUTF16(IDS_AUX_LIBRARY_PREVIOUS_30_DAYS);
    case DateBucket::kMonth:
    case DateBucket::kYear: {
      const bool month = group.bucket == DateBucket::kMonth;
      base::Time::Exploded exploded = {};
      exploded.year = group.year;
      exploded.month = month ? group.month : 1;
      exploded.day_of_month = 15;
      exploded.hour = 12;
      base::Time time;
      if (!base::Time::FromLocalExploded(exploded, &time)) return base::NumberToString16(group.year);
      // The standalone month ("October") or the year, as the user's language writes them.
      const auto& format = base::i18n::IcuBridge::GetInstance().date_time_formatter();
      return month ? format.Format(time, base::i18n::datetime_options::M::Long())
                   : format.Format(time, base::i18n::datetime_options::Y::Long());
    }
  }
  NOTREACHED();
}

PrefService* LocalState() {
  return g_browser_process ? g_browser_process->local_state() : nullptr;
}

std::vector<std::string> SavedProjects(const std::string& account, const char* pref = kProjectOrderPref) {
  const auto* state = LocalState();
  const auto* saved = state ? state->GetDict(pref).FindList(account) : nullptr;
  std::vector<std::string> result;
  if (saved) {
    for (const auto& entry : *saved)
      if (const auto* id = entry.GetIfString()) result.push_back(*id);
  }
  return result;
}

// The search pill: one surface that brightens on hover, field and icon alike,
// and focuses the field wherever it's pressed.
class SearchPill : public views::View, public views::ViewObserver {
  METADATA_HEADER(SearchPill, views::View)

 public:
  SearchPill() { SetNotifyEnterExitOnChild(true); }
  void set_field(views::Textfield* field) {
    field_ = field;
    focus_.Observe(field);
  }

  void Refresh() {
    if (!GetWidget()) return;
    using State = aux_theme::ChromeControlState;
    const SkColor surface = GetColorProvider()->GetColor(ui::kColorFrameActive);
    const SkColor ink = SidebarInk(*this, aux_theme::TintedInk(surface));
    const bool focused = field_ && field_->HasFocus();
    const State state = focused ? State::kActive
                                : IsMouseHovered() ? State::kEmphasized : State::kQuiet;
    SetBackground(CreateSidebarFieldBackground(
        aux_theme::ChromeControlFill(ink, state), surface,
        frame_metrics::ControlRadius(), focused));
  }

 protected:
  void OnViewFocused(views::View*) override { Refresh(); }
  void OnViewBlurred(views::View*) override { Refresh(); }
  void OnMouseEntered(const ui::MouseEvent&) override { Refresh(); }
  void OnMouseExited(const ui::MouseEvent&) override { Refresh(); }
  bool OnMousePressed(const ui::MouseEvent&) override {
    if (field_) field_->RequestFocus();
    return true;
  }
  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    Refresh();
  }

 private:
  raw_ptr<views::Textfield> field_ = nullptr;
  base::ScopedObservation<views::View, views::ViewObserver> focus_{this};
};
BEGIN_METADATA(SearchPill)
END_METADATA

// The search field. While the Library offers a change back (`offered`), its
// Undo (the Edit menu's, so ⌘Z) is that undo (`take_back`), before any edit
// of the search text.
class SearchField final : public views::Textfield {
  METADATA_HEADER(SearchField, views::Textfield)

 public:
  SearchField(base::RepeatingCallback<bool()> offered,
              base::RepeatingCallback<bool()> take_back)
      : offered_(std::move(offered)), take_back_(std::move(take_back)) {}

  // views::Textfield:
  bool IsTextEditCommandEnabled(ui::TextEditCommand command) const override {
    return (command == ui::TextEditCommand::UNDO && offered_.Run()) ||
           views::Textfield::IsTextEditCommandEnabled(command);
  }
  void ExecuteTextEditCommand(ui::TextEditCommand command) override {
    if (command == ui::TextEditCommand::UNDO && take_back_.Run()) return;
    views::Textfield::ExecuteTextEditCommand(command);
  }

 private:
  base::RepeatingCallback<bool()> offered_;
  base::RepeatingCallback<bool()> take_back_;
};
BEGIN_METADATA(SearchField)
END_METADATA

class LibraryLink final : public views::LabelButton {
  METADATA_HEADER(LibraryLink, views::LabelButton)
 public:
  LibraryLink(PressedCallback callback, const gfx::VectorIcon& icon, std::u16string label)
      : LabelButton(std::move(callback), label), icon_(icon) {
    SetPreferredSize(gfx::Size(0, 30));
    SetImageLabelSpacing(6);
    SetHorizontalAlignment(gfx::ALIGN_LEFT);
    LabelButton::label()->SetSubpixelRenderingEnabled(false);
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, kRowText - 6)));
    SetFocusBehavior(FocusBehavior::ALWAYS);
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(), 6);
  }
  void OnThemeChanged() override {
    LabelButton::OnThemeChanged();
    const auto ink = LibraryInk(*this, 0xd9);
    SetEnabledTextColors(ink);
    SetImageModel(STATE_NORMAL, ui::ImageModel::FromVectorIcon(*icon_, ink, 15));
  }
 private:
  raw_ref<const gfx::VectorIcon> icon_;
};
BEGIN_METADATA(LibraryLink)
END_METADATA

class LibraryMenuRow final : public views::Button {
  METADATA_HEADER(LibraryMenuRow, views::Button)

 public:
  LibraryMenuRow(PressedCallback callback, int label_id, std::optional<bool> selected,
                 const gfx::VectorIcon* icon)
      : views::Button(std::move(callback)) {
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(4, 8)));
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), 10));
    layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
    if (icon) {
      auto* image = AddChildView(std::make_unique<views::ImageView>(
          ui::ImageModel::FromVectorIcon(*icon, ui::kColorMenuItemForeground, 16)));
      image->SetCanProcessEventsWithinSubtree(false);
      SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(8, 8)));
    }
    const auto text = l10n_util::GetStringUTF16(label_id);
    auto* label = AddChildView(std::make_unique<views::Label>(text));
    const gfx::FontList font;
    label->SetFontList(font.DeriveWithSizeDelta(13 - font.GetFontSize()));
    label->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    label->SetEnabledColor(ui::kColorMenuItemForeground);
    label->SetCanProcessEventsWithinSubtree(false);
    layout->SetFlexForView(label, 1);
    if (selected.value_or(false)) {
      auto* check = AddChildView(std::make_unique<views::ImageView>());
      check->SetCanProcessEventsWithinSubtree(false);
      check->SetImage(ui::ImageModel::FromVectorIcon(kCheckIcon, ui::kColorMenuItemForeground, 14));
    }
    SetNotifyEnterExitOnChild(true);
    SetFocusBehavior(FocusBehavior::ALWAYS);
    GetViewAccessibility().SetRole(selected.has_value() ? ax::mojom::Role::kMenuItemRadio : ax::mojom::Role::kMenuItem);
    GetViewAccessibility().SetName(text);
    if (selected.has_value())
      GetViewAccessibility().SetCheckedState(*selected ? ax::mojom::CheckedState::kTrue : ax::mojom::CheckedState::kFalse);
    SetInstallFocusRingOnFocus(false);
  }

 private:
  bool OnKeyPressed(const ui::KeyEvent& event) override {
    if (event.key_code() == ui::VKEY_UP || event.key_code() == ui::VKEY_DOWN) {
      const auto& children = parent()->children();
      size_t index = parent()->GetIndexOf(this).value();
      do {
        index = (index + (event.key_code() == ui::VKEY_UP ? children.size() - 1 : 1)) % children.size();
      } while (children[index]->GetFocusBehavior() != FocusBehavior::ALWAYS);
      children[index]->RequestFocus();
      return true;
    }
    if (event.key_code() == ui::VKEY_RETURN || event.key_code() == ui::VKEY_SPACE) {
      if (!event.is_repeat()) NotifyClick(event);
      return true;
    }
    return views::Button::OnKeyPressed(event);
  }

  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    UpdateHighlight();
  }

  void OnFocus() override {
    views::Button::OnFocus();
    UpdateHighlight();
  }

  void OnBlur() override {
    views::Button::OnBlur();
    UpdateHighlight();
  }

  void UpdateHighlight() {
    const bool highlight = HasFocus() || GetState() == STATE_HOVERED ||
                           GetState() == STATE_PRESSED;
    // The popup surface's row, as on every other menu (aux_popup_surface.h).
    SetBackground(highlight ? views::CreateRoundedRectBackground(
        GetState() == STATE_PRESSED ? GetPopupSurface(*this).row_pressed
                                    : GetPopupSurface(*this).row,
        PopupRowRadius()) : nullptr);
  }
};
BEGIN_METADATA(LibraryMenuRow)
END_METADATA

struct LibraryMenuEntry {
  int label;
  std::optional<bool> selected;
  base::RepeatingClosure activate;
  bool divider_before = false;
  raw_ptr<const gfx::VectorIcon> icon = nullptr;
};

class LibraryMenuToggle final : public views::Button {
  METADATA_HEADER(LibraryMenuToggle, views::Button)
 public:
  explicit LibraryMenuToggle(PressedCallback callback) : views::Button(std::move(callback)) {}
};
BEGIN_METADATA(LibraryMenuToggle)
END_METADATA

class LibraryMenu final : public views::BubbleDialogDelegate {
 public:
  LibraryMenu(views::MenuButton* anchor, views::BubbleBorder::Arrow arrow,
              int title, std::vector<LibraryMenuEntry> entries)
      : views::BubbleDialogDelegate(anchor, arrow) {
    // Use the shared menu surface and the window's underlying blur.
    SetBackgroundColor(ui::kColorMenuBackground);
    SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
    SetShowCloseButton(false);
    set_margins(gfx::Insets(kPopupInset));
    auto contents = std::make_unique<views::View>();
    contents->GetViewAccessibility().SetRole(ax::mojom::Role::kMenu);
    contents->GetViewAccessibility().SetName(l10n_util::GetStringUTF16(title));
    SetAccessibleTitle(l10n_util::GetStringUTF16(title));
    contents->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical));
    // Keep the Library title, sort icon or + at the point of the click.
    const bool leading = arrow == views::BubbleBorder::TOP_LEFT;
    auto* toggle = contents->AddChildView(std::make_unique<LibraryMenuToggle>(
        base::BindRepeating([](LibraryMenu* menu) { menu->GetWidget()->Close(); },
                            base::Unretained(this))));
    const int edge = leading ? anchor->GetInsets().left()
                             : (anchor->width() - anchor->GetImage(views::Button::STATE_NORMAL).width()) / 2;
    auto* title_layout = toggle->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(0, edge),
        anchor->GetImageLabelSpacing()));
    title_layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
    const auto caption = leading ? std::u16string(anchor->GetText())
                                 : l10n_util::GetStringUTF16(title);
    auto* label = toggle->AddChildView(std::make_unique<views::Label>(caption));
    label->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    label->SetTextStyle(views::style::STYLE_BODY_3_EMPHASIS);
    label->SetEnabledColor(ui::kColorMenuItemForeground);
    label->SetCanProcessEventsWithinSubtree(false);
    if (!leading) title_layout->SetFlexForView(label, 1);
    auto* image = toggle->AddChildView(std::make_unique<views::ImageView>(
        anchor->GetImageModel(views::Button::STATE_NORMAL).value_or(ui::ImageModel())));
    image->SetCanProcessEventsWithinSubtree(false);
    toggle->GetViewAccessibility().SetName(caption);
    toggle->SetPreferredSize(gfx::Size(toggle->GetPreferredSize({}).width(),
                                       kPopupControlHeight));
    toggle->SetFocusBehavior(views::View::FocusBehavior::ACCESSIBLE_ONLY);
    auto* line = contents->AddChildView(std::make_unique<views::Separator>());
    line->SetColorId(ui::kColorMenuSeparator);
    line->SetProperty(views::kMarginsKey, gfx::Insets::VH(4, 8));
    for (const auto& entry : entries) {
      if (entry.divider_before) {
        auto* divider = contents->AddChildView(std::make_unique<views::Separator>());
        divider->SetOrientation(views::Separator::Orientation::kHorizontal);
        divider->SetColorId(ui::kColorMenuSeparator);
        divider->SetProperty(views::kMarginsKey, gfx::Insets::VH(4, 8));
      }
      auto* row = contents->AddChildView(std::make_unique<LibraryMenuRow>(
          base::BindRepeating([](LibraryMenu* menu, base::RepeatingClosure action,
                                   const ui::Event& event) {
            if (!event.IsLocatedEvent()) {
              if (auto* anchor = menu->GetAnchorView())
                anchor->RequestFocus();
            }
            menu->GetWidget()->Close();
            action.Run();
          }, base::Unretained(this), entry.activate), entry.label, entry.selected, entry.icon));
      if (&entry == &entries.front() || entry.selected.value_or(false)) SetInitiallyFocusedView(row);
    }
    SetCancelCallback(base::BindOnce([](LibraryMenu* menu) {
      if (auto* anchor = menu->GetAnchorView()) anchor->RequestFocus();
    }, base::Unretained(this)));
    set_fixed_width(std::max(116, contents->GetPreferredSize().width() + 2 * kPopupInset));
    SetContentsView(std::move(contents));
    outside_press_ = std::make_unique<MouseDownMonitor>(base::BindRepeating(
        [](LibraryMenu* menu, gfx::NativeWindow window, const gfx::Point& point) {
          auto* widget = menu->GetWidget();
          const auto* button = menu->GetAnchorView();
          if (widget && !widget->IsClosed() && window != widget->GetNativeWindow() &&
              (!button || !button->GetBoundsInScreen().Contains(point)))
            widget->Close();
        }, base::Unretained(this)));
  }

  gfx::Rect GetAnchorRect() const override {
    return PopupHeaderAnchor(BubbleDialogDelegate::GetAnchorRect());
  }

 private:
  std::unique_ptr<MouseDownMonitor> outside_press_;
};

// "No chats", in the sidebar's secondary ink.
class SecondaryLabel : public views::Label {
  METADATA_HEADER(SecondaryLabel, views::Label)

 public:
  explicit SecondaryLabel(const std::u16string& text) : views::Label(text) {
    SetAutoColorReadabilityEnabled(false);
    SetSubpixelRenderingEnabled(false);
    SetHorizontalAlignment(gfx::ALIGN_LEFT);
    SetBorder(views::CreateEmptyBorder(gfx::Insets::TLBR(6, kRowText - 6, 6, 0)));
  }

 protected:
  void OnThemeChanged() override {
    views::Label::OnThemeChanged();
    SetEnabledColor(LibraryInk(*this, 0x8c));
  }
};
BEGIN_METADATA(SecondaryLabel)
END_METADATA

// Show more, Open project and See All: a quiet row whose text sits where titles do.
class QuietRow : public views::LabelButton {
  METADATA_HEADER(QuietRow, views::LabelButton)

 public:
  QuietRow(PressedCallback callback, const std::u16string& text)
      : views::LabelButton(std::move(callback), text) {
    SetLeadingIndent(0);
    label()->SetSubpixelRenderingEnabled(false);
    SetMinSize(gfx::Size(0, frame_metrics::RowHeight()));
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(), 10);
  }
  // In a folder its text moves in under the folder's name; its hover fill
  // keeps the full width, as a chat row's does.
  void SetLeadingIndent(int indent) {
    SetBorder(views::CreateEmptyBorder(gfx::Insets::TLBR(6, 8 + indent, 6, 8)));
  }

 protected:
  void OnThemeChanged() override {
    views::LabelButton::OnThemeChanged();
    Refresh();
  }
  void StateChanged(ButtonState old_state) override {
    views::LabelButton::StateChanged(old_state);
    Refresh();
  }
  void OnPaintBackground(gfx::Canvas* canvas) override {
    if (GetState() == STATE_NORMAL) return;
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(LibraryInk(*this, 0x14));
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), 10, flags);
  }

 private:
  void Refresh() {
    if (GetWidget()) SetEnabledTextColors(LibraryInk(*this, 0x8c));
  }
};
BEGIN_METADATA(QuietRow)
END_METADATA

}  // namespace

// A group's header, and its rows in a clip that rolls them up and down the way
// the Space's own sections do. The roll plays on the compositor: the list lays
// out once, at the open end of the roll, while the clip uncovers or covers the
// rows and the groups below slide, so nothing above the list lays out again
// on every frame of it.
class AuxLibraryView::GroupView final : public views::View,
                                        public views::AnimationDelegateViews,
                                        public ui::ImplicitAnimationObserver {
  METADATA_HEADER(GroupView, views::View)

 public:
  GroupView(AuxLibraryView& owner, const Group& group)
      : views::AnimationDelegateViews(this), group_(group) {
    // An open folder sits on the sidebar folders' box while the pointer is in it.
    box_.SetSlideDuration(base::Milliseconds(150));
    box_.SetTweenType(gfx::Tween::EASE_OUT);
    SetNotifyEnterExitOnChild(true);
    auto* layout = SetLayoutManager(
        std::make_unique<views::BoxLayout>(views::BoxLayout::Orientation::kVertical));
    layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);
    if (group.kind == Group::Kind::kFolder) {
      header_ = AddChildView(std::make_unique<AuxLibraryFolderRow>(
          base::BindRepeating([](AuxLibraryView* view, const std::string& id) {
            view->Toggle(ProjectList(id));
          }, base::Unretained(&owner)),
          base::BindRepeating(&AuxLibraryView::NewChatIn, base::Unretained(&owner)),
          base::BindRepeating(&AuxLibraryView::ShowFolderContext, base::Unretained(&owner)),
          group.collapsed,
          base::BindRepeating(&AuxLibraryView::TrackProjectDrag, base::Unretained(&owner))));
    } else {
      // The Space sidebar's own section header: title, and a chevron on hover.
      auto section = std::make_unique<AuxSectionView>(
          group.title, true,
          base::BindRepeating(&AuxLibraryView::Toggle, base::Unretained(&owner), group.key),
          gfx::Insets(), base::RepeatingClosure(), nullptr, 0);
      // The Library's rows already sit in its inset; the title starts where theirs do.
      section->header_button()->SetProperty(views::kMarginsKey, gfx::Insets());
      // Center the 16px disclosure on the chat row's 24px actions target.
      section->header_button()->SetBorder(views::CreateEmptyBorder(
          gfx::Insets::TLBR(0, 0, 0, kTrailingControlCenter - 8 - 16 / 2)));
      if (group.key.starts_with("section:home-")) {
        section->SetAlwaysShowDisclosure(true);
        section->header_button()->SetFocusBehavior(views::View::FocusBehavior::ALWAYS);
      }
      // Its groups (Pinned, Needs you, Today…) read apart from the chats under them.
      section->SetEmphasized(true);
      header_ = AddChildView(std::move(section));
    }
    auto body = std::make_unique<views::View>();
    body->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical))
        ->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);
    body_ = body.get();
    clip_ = AddChildView(std::make_unique<AuxSectionClipView>(std::move(body)));
    // Its own layer, so a group above it rolling slides it on the compositor.
    SetPaintToLayer();
    layer()->SetFillsBoundsOpaquely(false);
    UpdateHeader(/*animate=*/false);
  }
  ~GroupView() override { StopObservingImplicitAnimations(); }

  // views::View:
  void OnMouseEntered(const ui::MouseEvent&) override { UpdateBox(); }
  void OnMouseExited(const ui::MouseEvent&) override { UpdateBox(); }
  void OnPaintBackground(gfx::Canvas* canvas) override {
    const double shown = box_.GetCurrentValue();
    if (shown <= 0 || !GetWidget()) return;
    const bool dark = GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
    const SkColor ink = LibraryInk(*this, 0xff);
    const auto alpha = [&](double strength) { return static_cast<SkAlpha>(std::lround(255 * strength * shown)); };
    gfx::RectF rect(GetLocalBounds());
    cc::PaintFlags fill;
    fill.setAntiAlias(true);
    fill.setColor(SkColorSetA(ink, alpha(dark ? 0.1 : 0.05)));
    canvas->DrawRoundRect(rect, 12, fill);
    rect.Inset(0.25f);
    cc::PaintFlags edge;
    edge.setAntiAlias(true);
    edge.setStyle(cc::PaintFlags::kStroke_Style);
    edge.setStrokeWidth(0.5f);
    edge.setColor(SkColorSetA(ink, alpha(0.1)));
    canvas->DrawRoundRect(rect, 11.75f, edge);
  }
  // views::AnimationDelegateViews:
  void AnimationProgressed(const gfx::Animation*) override { SchedulePaint(); }

  const Group& group() const { return group_; }
  views::View* header() { return header_; }
  views::View* body() { return body_; }
  std::vector<Item>& rows() { return rows_; }

  // Takes the group's new state. True when it opened or closed and should roll
  // (Roll), which waits until every group's rows are in place, so the roll
  // covers exactly the rows it ends with and nothing resizes under it.
  bool Update(const Group& group) {
    const bool toggled = group.collapsed != group_.collapsed;
    if (toggled) FinishRoll();
    group_ = group;
    UpdateHeader(/*animate=*/true);
    UpdateBox();
    if (toggled && gfx::Animation::ShouldRenderRichAnimation() && GetWidget() && parent()) {
      // A closing group keeps its rows laid out until its roll ends.
      closing_ = group_.collapsed;
      return true;
    }
    ApplyHeight();
    return false;
  }

  void ApplyHeight() {
    // A closing roll keeps the rows laid out until it ends.
    const bool open = !group_.collapsed || closing_;
    const int natural = body_->GetPreferredSize().height();
    clip_->SetHeights(open ? natural : 0, natural);
    clip_->SetVisible(open);
    PreferredSizeChanged();
  }

 private:
  // An open folder under the pointer shows its box; never mid-roll, where the
  // groups below slide over it.
  void UpdateBox() {
    const bool show = group_.kind == Group::Kind::kFolder && !group_.collapsed && !rolling_ &&
                      IsMouseHovered();
    if (show) box_.Show(); else box_.Hide();
  }
  // `animate` false for the group's first state, which its folder row is
  // already built with and its section header takes at once.
  void UpdateHeader(bool animate) {
    if (group_.kind == Group::Kind::kFolder)
      static_cast<AuxLibraryFolderRow*>(header_.get())->Set(*group_.project, group_.icon, group_.collapsed);
    else
      static_cast<AuxSectionView*>(header_.get())->SetDisclosureOpen(!group_.collapsed, animate);
  }
  // The groups under this one, which slide as it rolls.
  std::vector<views::View*> Below() {
    std::vector<views::View*> below;
    bool after = false;
    for (views::View* sibling : parent()->children()) {
      if (after && sibling->GetVisible()) below.push_back(sibling);
      after |= sibling == this;
    }
    return below;
  }

 public:
  void Roll() {
    // A roll already playing lands first, laid out where it was headed.
    if (rolling_) FinishRoll();
    if (!GetWidget() || !parent()) {
      closing_ = false;
      ApplyHeight();
      return;
    }
    const int natural = body_->GetPreferredSize().height();
    const bool opening = !group_.collapsed;
    rolling_ = true;
    box_.Reset(0);
    SchedulePaint();
    closing_ = !opening;
    // Opening lays out at its end now; closing keeps its rows laid out until done.
    ApplyHeight();
    GetWidget()->LayoutRootViewIfNecessary();
    const auto below = Below();
    for (views::View* view : below) {
      if (!view->layer()) {
        view->SetPaintToLayer();
        view->layer()->SetFillsBoundsOpaquely(false);
      }
    }
    const gfx::Transform covered = gfx::Transform::MakeTranslation(0, -natural);
    // A layer's empty clip rect means no clip at all, so "covered" is a one-pixel
    // strip just above the rows, which shows none of them, never an empty rect:
    // with one, the rows drew whole for the first frame of an opening roll and the
    // last of a closing one, over the groups below.
    const gfx::Rect full(clip_->width(), natural), none(0, -1, clip_->width(), 1);
    // Start from where the group stands, without animating.
    clip_->layer()->SetClipRect(opening ? none : full);
    if (opening) {
      for (views::View* view : below) view->layer()->SetTransform(covered);
    }
    {
      ui::ScopedLayerAnimationSettings settings(clip_->layer()->GetAnimator());
      settings.SetTransitionDuration(kRoll);
      settings.SetTweenType(gfx::Tween::EASE_OUT);
      settings.AddObserver(this);
      clip_->layer()->SetClipRect(opening ? full : none);
    }
    for (views::View* view : below) {
      ui::ScopedLayerAnimationSettings settings(view->layer()->GetAnimator());
      settings.SetTransitionDuration(kRoll);
      settings.SetTweenType(gfx::Tween::EASE_OUT);
      view->layer()->SetTransform(opening ? gfx::Transform() : covered);
    }
  }
  // Before this group is removed: a roll still playing lands, so the groups
  // below it are not left at the roll's shifted place. Needs parent().
  void Land() { FinishRoll(); }
 private:
  // The roll's end: a closed group lays out without its rows, and everything
  // stands where layout puts it.
  void FinishRoll() {
    if (!rolling_) return;
    rolling_ = false;
    StopObservingImplicitAnimations();
    clip_->layer()->GetAnimator()->StopAnimating();
    clip_->layer()->SetClipRect(gfx::Rect());
    const bool closed = std::exchange(closing_, false);
    if (closed) ApplyHeight();
    if (parent()) {
      for (views::View* view : Below()) {
        if (!view->layer()) continue;
        view->layer()->GetAnimator()->StopAnimating();
        view->layer()->SetTransform(gfx::Transform());
      }
    }
    if (closed && GetWidget()) GetWidget()->LayoutRootViewIfNecessary();
    UpdateBox();
  }
  // ui::ImplicitAnimationObserver:
  void OnImplicitAnimationsCompleted() override { FinishRoll(); }

  static constexpr base::TimeDelta kRoll = base::Milliseconds(180);
  Group group_;
  std::vector<Item> rows_;
  raw_ptr<views::View> header_ = nullptr;
  raw_ptr<views::View> body_ = nullptr;
  raw_ptr<AuxSectionClipView> clip_ = nullptr;
  bool rolling_ = false;
  // Closing: the rows stay laid out under the shrinking clip until it ends.
  bool closing_ = false;
  gfx::SlideAnimation box_{this};
};
BEGIN_METADATA(AuxLibraryView, GroupView)
END_METADATA

// static
void AuxLibraryView::RegisterProfilePrefs(PrefRegistrySimple* registry) {
  registry->RegisterBooleanPref(kActivityStylePref, false);
}

// static
void AuxLibraryView::RegisterLocalStatePrefs(PrefRegistrySimple* registry) {
  AuxChatsController::RegisterLocalStatePrefs(registry);
  registry->RegisterDictionaryPref(kProjectPinsPref);
  registry->RegisterListPref(kCollapsedPref);
  registry->RegisterDictionaryPref(kAccountFolds);
  registry->RegisterDictionaryPref(kProjectIconsPref);
  registry->RegisterDictionaryPref(kProjectOrderPref);
}

class AuxLibraryView::UndoKey final : public ui::EventHandler {
 public:
  explicit UndoKey(AuxLibraryView& view) : view_(view) {}

  // ui::EventHandler:
  void OnKeyEvent(ui::KeyEvent* event) override {
    // ⌘Z where the Edit menu's Undo doesn't reach (a chat row has focus); in
    // the search field it arrives as that Undo (SearchField).
    constexpr int kModifiers =
        ui::EF_COMMAND_DOWN | ui::EF_CONTROL_DOWN | ui::EF_ALT_DOWN | ui::EF_SHIFT_DOWN;
    if (event->type() == ui::EventType::kKeyPressed && event->key_code() == ui::VKEY_Z &&
        (event->flags() & kModifiers) == ui::EF_COMMAND_DOWN && view_->TakeBack())
      event->StopPropagation();
    // Escape lets go of a Settle drag without settling.
    else if (event->type() == ui::EventType::kKeyPressed &&
             event->key_code() == ui::VKEY_ESCAPE && view_->CancelSettleDrag())
      event->StopPropagation();
  }

 private:
  const raw_ref<AuxLibraryView> view_;
};

AuxLibraryView::AuxLibraryView(base::RepeatingCallback<AuxChatsController*()> chats,
                               base::RepeatingCallback<AuxSidebarToast*()> toast,
                               base::RepeatingClosure new_chat, base::RepeatingClosure back,
                               NotesPage notes_page, base::RepeatingClosure new_note)
    : chats_(chats), toast_(std::move(toast)), new_chat_(std::move(new_chat)),
      back_(std::move(back)), notes_page_(std::move(notes_page)), new_note_(std::move(new_note)) {
  const int inset = frame_metrics::RowTextInset();
  auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kVertical, gfx::Insets::VH(6, frame_metrics::Gutter()), 6));
  layout->SetDefaultFlex(0);

  auto header = std::make_unique<views::View>();
  auto* header_layout = header->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal));
  header_layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
  header->SetBorder(views::CreateEmptyBorder(gfx::Insets::TLBR(
      4, inset - 6, 2, kTrailingControlCenter - kHeaderActionWidth / 2)));
  page_button_ = header->AddChildView(std::make_unique<views::MenuButton>(
      base::BindRepeating(&AuxLibraryView::ShowHeaderMenu, base::Unretained(this), HeaderMenu::kNavigation),
      l10n_util::GetStringUTF16(IDS_AUX_LIBRARY)));
  page_button_->SetFocusBehavior(FocusBehavior::ALWAYS);
  // Right alignment places the image after the label. The button keeps its content width.
  page_button_->SetHorizontalAlignment(gfx::ALIGN_RIGHT);
  page_button_->SetImageLabelSpacing(4);
  page_button_->SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(2, 4)));
  page_button_->SetMinSize(gfx::Size(0, 26));
  page_button_->SetLabelStyle(views::style::STYLE_BODY_3_EMPHASIS);
  views::InstallRoundRectHighlightPathGenerator(page_button_, gfx::Insets(), 6);
  header_layout->SetFlexForView(header->AddChildView(std::make_unique<views::View>()), 1);
  auto add_menu_button = [&](HeaderMenu menu, int title) {
    auto* button = header->AddChildView(std::make_unique<views::MenuButton>(
        base::BindRepeating(&AuxLibraryView::ShowHeaderMenu, base::Unretained(this), menu)));
    const auto label = l10n_util::GetStringUTF16(title);
    button->SetAccessibleName(label);
    button->GetViewAccessibility().SetIsCollapsed();
    button->SetTooltipText(label);
    button->SetFocusBehavior(FocusBehavior::ALWAYS);
    button->SetHorizontalAlignment(gfx::ALIGN_CENTER);
    button->SetBorder(views::CreateEmptyBorder(gfx::Insets(4)));
    button->SetPreferredSize(gfx::Size(kHeaderActionWidth, 26));
    views::InstallRoundRectHighlightPathGenerator(button, gfx::Insets(), 6);
    return button;
  };
  sort_button_ = add_menu_button(HeaderMenu::kSort, IDS_AUX_LIBRARY_SORT);
  create_button_ = add_menu_button(HeaderMenu::kCreate, IDS_AUX_LIBRARY_CREATE);
  AddChildView(std::move(header));

  // The search field, the address field's shape.
  auto search = std::make_unique<SearchPill>();
  search->SetLayoutManager(std::make_unique<views::FlexLayout>())
      ->SetCrossAxisAlignment(views::LayoutAlignment::kCenter);
  // The field's icon lines up with the section captions and chat titles.
  search->SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, inset)));
  search->SetPreferredSize(gfx::Size(0, 34));
  auto search_icon = std::make_unique<views::ImageView>();
  search_icon->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, 8));
  search_icon_ = search->AddChildView(std::move(search_icon));
  auto field = std::make_unique<SearchField>(
      base::BindRepeating(&AuxLibraryView::UndoOffered, base::Unretained(this)),
      base::BindRepeating(&AuxLibraryView::TakeBack, base::Unretained(this)));
  field->SetBorder(views::NullBorder());
  field->SetBackgroundEnabled(false);
  // The size of the chats' titles under it, so the query reads as easily.
  const gfx::FontList base_font;
  field->SetFontList(base_font.Derive(14 - base_font.GetFontSize(), gfx::Font::NORMAL,
                                      gfx::Font::Weight::NORMAL));
  field->SetPlaceholderText(l10n_util::GetStringUTF16(IDS_AUX_LIBRARY_SEARCH_CHATS));
  field->GetViewAccessibility().SetName(l10n_util::GetStringUTF16(IDS_AUX_LIBRARY_SEARCH_CHATS));
  field->set_controller(this);
  // The pill hovers as one; the field's own inner hover box would sit inside it.
  field->RemoveHoverEffect();
  field->SetProperty(views::kFlexBehaviorKey,
                     views::FlexSpecification(views::MinimumFlexSizeRule::kScaleToZero,
                                              views::MaximumFlexSizeRule::kUnbounded));
  field_ = search->AddChildView(std::move(field));
  search->set_field(field_);
  auto clear = std::make_unique<views::ImageButton>(
      base::BindRepeating(&AuxLibraryView::ClearSearch, base::Unretained(this)));
  clear->SetPreferredSize(gfx::Size(22, 22));
  clear->SetImageHorizontalAlignment(views::ImageButton::ALIGN_CENTER);
  clear->SetImageVerticalAlignment(views::ImageButton::ALIGN_MIDDLE);
  clear->SetTooltipText(l10n_util::GetStringUTF16(IDS_CLEAR_SEARCH));
  clear->GetViewAccessibility().SetName(l10n_util::GetStringUTF16(IDS_CLEAR_SEARCH));
  clear->SetFocusBehavior(FocusBehavior::ALWAYS);
  clear->SetVisible(false);
  views::InstallCircleHighlightPathGenerator(clear.get());
  clear_button_ = search->AddChildView(std::move(clear));
  search_ = AddChildView(std::move(search));
  notes_link_ = AddChildView(std::make_unique<LibraryLink>(
      base::BindRepeating(&AuxLibraryView::NavigateTo, base::Unretained(this), Page::kNotes),
      kNotesIcon, l10n_util::GetStringUTF16(IDS_AUX_LIBRARY_NOTES)));

  // The chats scroll under everything above; nothing below moves.
  auto scroll = std::make_unique<views::ScrollView>();
  scroll->SetBackgroundColor(std::nullopt);
  scroll->SetHorizontalScrollBarMode(views::ScrollView::ScrollBarMode::kDisabled);
  scroll->SetOverflowGradientMask(views::ScrollView::GradientDirection::kVerticalLeading);
  scroll->SetUseContentsPreferredSize(true);
  auto rows = std::make_unique<views::View>();
  rows->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kVertical, gfx::Insets(), 0));
  rows_ = scroll->SetContents(std::move(rows));
  scroll_ = AddChildView(std::move(scroll));
  layout->SetFlexForView(scroll_, 1);
  // The last archive, unpin or move is offered back for a moment in the
  // sidebar's toast (UpdateUndo), and by ⌘Z here.
  undo_key_ = std::make_unique<UndoKey>(*this);
  AddPreTargetHandler(undo_key_.get());

  // Projects or Activity, the closed groups and the folders' icons are shared
  // by every window: a change in one shows in all of them.
  if (auto* state = LocalState()) {
    local_state_.Init(state);
    for (const char* pref : {kProjectPinsPref, kAccountFolds, kProjectIconsPref, kProjectOrderPref}) {
      local_state_.Add(pref, base::BindRepeating(
          [](AuxLibraryView* view) {
            view->UpdateColors();
            view->Rebuild();
          }, base::Unretained(this)));
    }
  }
  Reset();
}

AuxLibraryView::~AuxLibraryView() {
  if (header_menu_) header_menu_->Close();
  RemovePreTargetHandler(undo_key_.get());
}

void AuxLibraryView::Watch() {
  // Read the Library's feed while it shows; a Space switch brings another feed.
  library_changed_ = {};
  undo_changed_ = {};
  profile_state_.Reset();
  if (auto* chats = GetVisible() ? chats_.Run() : nullptr) {
    if (auto* prefs = chats->LibraryPreferences()) {
      profile_state_.Init(prefs);
      profile_state_.Add(kActivityStylePref, base::BindRepeating(
          &AuxLibraryView::Rebuild, base::Unretained(this)));
    }
    library_changed_ = chats->ObserveLibrary(base::BindRepeating(
        [](AuxLibraryView* view) {
          // A chat archived, unpinned or moved changes what the messages
          // match too: search them again.
          if (view->Searching()) view->ScheduleMessageSearch();
          view->Rebuild();
        },
        base::Unretained(this)));
    undo_changed_ = chats->ObserveUndo(base::BindRepeating(
        &AuxLibraryView::UpdateUndo, base::Unretained(this)));
  }
  UpdateUndo();
}

void AuxLibraryView::UpdateUndo() {
  auto* chats = undo_changed_ ? chats_.Run() : nullptr;
  const ChatUndo* undo = chats ? chats->undo() : nullptr;
  auto* toast = toast_.Run();
  if (!toast) return;
  if (!undo) return toast->Hide(this);
  toast->Show(this, l10n_util::GetStringUTF16(undo->message),
              base::BindRepeating(base::IgnoreResult(&AuxLibraryView::TakeBack),
                                  weak_factory_.GetWeakPtr()));
}

bool AuxLibraryView::UndoOffered() const {
  auto* chats = undo_changed_ ? chats_.Run() : nullptr;
  return chats && chats->undo();
}

bool AuxLibraryView::TakeBack() {
  if (!UndoOffered()) return false;
  chats_.Run()->Undo();
  return true;
}

std::vector<AuxChatRow*> AuxLibraryView::ShownChatRows() const {
  std::vector<AuxChatRow*> result;
  for (views::View* child : rows_->children()) {
    if (child == empty_.get()) continue;
    auto* group = static_cast<GroupView*>(child);
    if (!group->body()->IsDrawn()) continue;
    for (size_t index = 0; index < group->rows().size(); ++index)
      if (group->rows()[index].kind == Item::Kind::kChat)
        result.push_back(static_cast<AuxChatRow*>(group->body()->children()[index].get()));
  }
  return result;
}

void AuxLibraryView::SettleDragStarted(AuxChatRow& row) {
  auto* chats = chats_.Run();
  if (!chats || !row.can_settle()) return;
  CancelSettleDrag();
  settle_anchor_ = settle_end_ = row.chat().id;
  settle_account_ = chats->ActivityAccount();
  // Escape reaches the Library while the drag goes on.
  row.RequestFocus();
  UpdateSettleRange();
}

void AuxLibraryView::SettleDragMoved(const gfx::Point& screen) {
  if (settle_anchor_.empty()) return;
  // The row under the pointer, or the first or last one past either end.
  const auto rows = ShownChatRows();
  for (AuxChatRow* row : rows) {
    const gfx::Rect bounds = row->GetBoundsInScreen();
    if (screen.y() < bounds.bottom() || row == rows.back()) {
      settle_end_ = row->chat().id;
      break;
    }
  }
  UpdateSettleRange();
}

void AuxLibraryView::UpdateSettleRange() {
  if (settle_anchor_.empty()) return;
  auto* chats = chats_.Run();
  const auto rows = ShownChatRows();
  const auto anchor = std::ranges::find(rows, settle_anchor_,
      [](const AuxChatRow* row) { return row->chat().id; });
  auto end = std::ranges::find(rows, settle_end_,
      [](const AuxChatRow* row) { return row->chat().id; });
  // The chat it started on left the list, or the Library now shows another account.
  if (anchor == rows.end() || !chats || chats->ActivityAccount() != settle_account_) {
    CancelSettleDrag();
    return;
  }
  if (end == rows.end()) end = anchor;
  const size_t from = static_cast<size_t>(anchor - rows.begin());
  const size_t to = static_cast<size_t>(end - rows.begin());
  for (size_t index = 0; index < rows.size(); ++index)
    rows[index]->SetSettleHighlighted(index >= std::min(from, to) && index <= std::max(from, to));
}

void AuxLibraryView::SettleDragEnded() {
  if (settle_anchor_.empty()) return;
  std::vector<std::string> ids;
  for (AuxChatRow* row : ShownChatRows())
    if (row->settle_highlighted()) ids.push_back(row->chat().id);
  const std::string account = settle_account_;
  CancelSettleDrag();
  auto* chats = chats_.Run();
  // One request for the range; its Undo takes the range back.
  if (chats && chats->ActivityAccount() == account) chats->SettleChats(ids);
}

void AuxLibraryView::SettleDragCancelled() {
  CancelSettleDrag();
}

bool AuxLibraryView::CancelSettleDrag() {
  if (settle_anchor_.empty()) return false;
  settle_anchor_.clear();
  settle_end_.clear();
  settle_account_.clear();
  for (AuxChatRow* row : ShownChatRows()) row->SetSettleHighlighted(false);
  return true;
}

void AuxLibraryView::Reset() {
  page_ = Page::kHome;
  home_scroll_ = 0;
  before_search_scroll_.reset();
  scroll_->ScrollToOffset({});
  returns_ = {};
  Watch();
  if (!field_->GetText().empty()) SetSearchText(std::u16string());
  ClearMessageSearch();
  extra_.clear();
  // Rows bind to the feed that made them; a new feed needs new rows.
  ClearRows();
  Rebuild();
}

void AuxLibraryView::VisibilityChanged(views::View* starting_from, bool is_visible) {
  views::View::VisibilityChanged(starting_from, is_visible);
  if (!is_visible || !GetVisible()) {
    if (header_menu_) header_menu_->Close();
    if (menu_runner_) menu_runner_->Cancel();
    CancelProjectDrag();
    CancelSettleDrag();
    profile_state_.Reset();
    library_changed_ = {};
    undo_changed_ = {};
    UpdateUndo();
    next_change_.Stop();
    returns_ = {};
    message_search_.Stop();
    message_search_pending_ = false;
  } else if (!library_changed_) {
    Watch();
    Rebuild();
  }
}

void AuxLibraryView::ClearRows() {
  CancelProjectDrag();
  CancelSettleDrag();
  rows_->RemoveAllChildViews();
  empty_ = rows_->AddChildView(std::make_unique<SecondaryLabel>(
      l10n_util::GetStringUTF16(IDS_AUX_LIBRARY_NO_CHATS)));
  empty_->SetVisible(false);
  shown_.reset();
}

void AuxLibraryView::FocusSearch() {
  if (notes_) notes_->RequestFocus();
  else field_->RequestFocus();
}

bool AuxLibraryView::ActivityStyle() const {
  const auto* prefs = profile_state_.prefs();
  return prefs && prefs->GetBoolean(kActivityStylePref);
}

void AuxLibraryView::ShowHeaderMenu(HeaderMenu which, const ui::Event&) {
  if (!GetWidget() || (menu_runner_ && menu_runner_->IsRunning())) return;
  if (header_menu_ && !header_menu_->IsClosed()) {
    header_menu_->Close();
    if (open_menu_ == which) return;
  }
  auto action = [&](int command) {
    return base::BindRepeating(&AuxLibraryView::ExecuteCommand, weak_factory_.GetWeakPtr(), command, 0);
  };
  views::MenuButton* anchor = nullptr;
  int title = 0;
  std::vector<LibraryMenuEntry> entries;
  switch (which) {
    case HeaderMenu::kNavigation:
      anchor = page_button_;
      title = IDS_AUX_LIBRARY;
      entries = {{IDS_ACCNAME_HOME, IsCommandIdChecked(kLibraryHome), action(kLibraryHome)},
                 {IDS_AUX_LIBRARY_ALL_CHATS, IsCommandIdChecked(kAllChats), action(kAllChats)},
                 {IDS_AUX_LIBRARY_ALL_PROJECTS, IsCommandIdChecked(kAllProjects), action(kAllProjects)},
                 {IDS_AUX_LIBRARY_NOTES, IsCommandIdChecked(kNotes), action(kNotes)},
                 {IDS_AUX_LIBRARY_BACK, std::nullopt, action(kBackToSpace), true}};
      break;
    case HeaderMenu::kSort: {
      if (!profile_state_.prefs()) return;
      anchor = sort_button_;
      title = IDS_AUX_LIBRARY_SORT;
      auto select = base::BindRepeating(&AuxLibraryView::SelectSort, weak_factory_.GetWeakPtr());
      const bool activity = ActivityStyle();
      entries = {{IDS_AUX_LIBRARY_SORT_STANDARD, !activity, base::BindRepeating(select, false)},
                 {IDS_AUX_LIBRARY_SORT_ACTIVITY, activity, base::BindRepeating(select, true)}};
      break;
    }
    case HeaderMenu::kCreate:
      anchor = create_button_;
      title = IDS_AUX_LIBRARY_CREATE;
      // What starts here, then what comes in from elsewhere: a session
      // another coding tool holds (Continue in Aux).
      entries = {{IDS_AUX_NEW_CHAT, std::nullopt, action(kCreateChat), false, &vector_icons::kChatIcon},
                 {IDS_AUX_LIBRARY_NEW_NOTE, std::nullopt, action(kCreateNote), false, &kNotesIcon},
                 {IDS_AUX_LIBRARY_NEW_PROJECT, std::nullopt, action(kCreateProject), false, &kLibraryProjectsIcon},
                 {IDS_AUX_LIBRARY_CONTINUE_FROM_TOOL, std::nullopt, action(kContinueFromTool), true,
                  &vector_icons::kArrowForwardIcon}};
      break;
  }
  auto menu = std::make_unique<LibraryMenu>(anchor, which == HeaderMenu::kNavigation
      ? views::BubbleBorder::TOP_LEFT : views::BubbleBorder::TOP_RIGHT, title, std::move(entries));
  auto* widget = CreateAuxBubble(std::move(menu));
  open_menu_ = which;
  header_menu_ = widget->GetWeakPtr();
  // A second press on its button closes it.
  SetPopupToggle(*anchor, *widget);
  anchor->GetViewAccessibility().SetIsExpanded();
  widget->widget_delegate()->RegisterWindowClosingCallback(base::BindOnce(
      [](base::WeakPtr<AuxLibraryView> view, HeaderMenu which) {
        if (!view || (view->open_menu_ == which && view->header_menu_ && !view->header_menu_->IsClosed()))
          return;
        switch (which) {
          case HeaderMenu::kNavigation: view->page_button_->GetViewAccessibility().SetIsCollapsed(); break;
          case HeaderMenu::kSort: view->sort_button_->GetViewAccessibility().SetIsCollapsed(); break;
          case HeaderMenu::kCreate: view->create_button_->GetViewAccessibility().SetIsCollapsed(); break;
        }
      }, weak_factory_.GetWeakPtr(), which));
  widget->Show();
}

bool AuxLibraryView::IsCommandIdChecked(int command) const {
  switch (command) {
    case kAllChats: return page_ == Page::kChats;
    case kAllProjects: return page_ == Page::kProjects;
    case kNotes: return page_ == Page::kNotes;
    case kLibraryHome: return page_ == Page::kHome || page_ == Page::kNeedsYou || page_ == Page::kPinned;
    default: return false;
  }
}

void AuxLibraryView::SelectSort(bool activity) {
  if (auto* prefs = profile_state_.prefs())
    prefs->SetBoolean(kActivityStylePref, activity);
}

bool AuxLibraryView::ProjectsView() const {
  return page_ == Page::kProjects;
}

void AuxLibraryView::GoBack() {
  if (Searching()) {
    ClearSearch();
  } else if (page_ == Page::kHome) {
    back_.Run();
  } else {
    NavigateTo(Page::kHome);
  }
}

void AuxLibraryView::NavigateTo(Page page) {
  if (page_ == page) {
    if (Searching()) ClearSearch();
    return;
  }
  if (page_ == Page::kHome)
    home_scroll_ = before_search_scroll_.value_or(scroll_->CurrentOffset().y());
  before_search_scroll_.reset();
  page_ = page;
  extra_.clear();
  SetSearchText({});
  ClearMessageSearch();
  Rebuild();
  if (GetWidget()) GetWidget()->LayoutRootViewIfNecessary();
  scroll_->ScrollToOffset(gfx::PointF(0, page == Page::kHome ? home_scroll_ : 0));
}

bool AuxLibraryView::Collapsed(const std::string& key) const {
  const auto* state = LocalState();
  const auto* closed = state ? state->GetDict(kAccountFolds).FindList(fold_account_) : nullptr;
  if (ClosedByDefault(key))
    return !closed || !std::ranges::contains(*closed, base::Value("open:" + key));
  return closed && std::ranges::contains(*closed, base::Value(key));
}

void AuxLibraryView::SetCollapsed(const std::vector<std::string>& keys, bool collapsed) {
  auto* state = LocalState();
  auto* chats = chats_.Run();
  if (!state || !chats || fold_account_.empty() || chats->ActivityAccount() != fold_account_) return;
  ScopedDictPrefUpdate update(state, kAccountFolds);
  auto* closed = update->EnsureList(fold_account_);
  for (const auto& key : keys) {
    closed->EraseValue(base::Value(key));
    if (ClosedByDefault(key)) {
      const std::string open = "open:" + key;
      closed->EraseValue(base::Value(open));
      if (!collapsed) closed->Append(open);
    } else if (collapsed) {
      closed->Append(key);
    }
  }
}

void AuxLibraryView::Toggle(const std::string& key) {
  SetCollapsed({key}, !Collapsed(key));
}

bool AuxLibraryView::Searching() const {
  return !field_->GetText().empty();
}

bool AuxLibraryView::GroupCollapsed(const std::string& key, bool searching) const {
  return !searching && Collapsed(key);
}

void AuxLibraryView::ShowMore(const std::string& list) {
  extra_[list] += list.starts_with(kProjectPrefix) ? kFolderChats * 2 : ListPageSize(list);
  Rebuild();
}

void AuxLibraryView::CancelProjectDrag() {
  if (drag_project_.empty()) return;
  drag_project_.clear();
  drag_account_.clear();
  drag_controller_.reset();
  drag_project_slot_.reset();
  for (views::View* child : rows_->children()) {
    if (child == empty_) continue;
    auto* group = static_cast<GroupView*>(child);
    if (group->group().kind == Group::Kind::kFolder)
      static_cast<AuxLibraryFolderRow*>(group->header())->SetDropAfter(std::nullopt);
  }
}

bool AuxLibraryView::TrackProjectDrag(ProjectDragPhase phase, const std::string& source,
                                      const gfx::Point& screen) {
  if (phase == ProjectDragPhase::kPress) CancelProjectDrag();
  else if (source != drag_project_) return false;
  auto* controller = chats_.Run();
  const Library* library = controller ? controller->library() : nullptr;
  if (phase == ProjectDragPhase::kCancel || !IsDrawn() || !ProjectsView() || ActivityStyle() ||
      Searching() || !library || library->projects.size() < 2 ||
      !std::ranges::contains(library->projects, source, &LibraryProject::id)) {
    CancelProjectDrag();
    return false;
  }
  if (phase == ProjectDragPhase::kPress) {
    drag_project_ = source;
    drag_account_ = controller->ActivityAccount();
    drag_controller_ = controller->GetWeakPtr();
    return true;
  }
  if (controller != drag_controller_.get() || controller->ActivityAccount() != drag_account_) {
    CancelProjectDrag();
    return false;
  }

  gfx::Point point = screen;
  ConvertPointFromScreen(rows_, &point);
  const gfx::Rect visible = rows_->GetVisibleBounds();
  if (phase == ProjectDragPhase::kMove && visible.Contains(point)) {
    constexpr int kEdge = 18;
    const int y = point.y() < visible.y() + kEdge ? visible.y() - kEdge :
                  point.y() >= visible.bottom() - kEdge ? visible.bottom() + kEdge : point.y();
    if (y != point.y()) rows_->ScrollRectToVisible(gfx::Rect(point.x(), y, 1, 1));
  }
  std::string target;
  bool after = false;
  // The gap the line marks, counted down the Projects: the line under one and
  // the line over the next are the same gap.
  std::optional<size_t> slot;
  size_t folder = 0;
  for (views::View* child : rows_->children()) {
    if (child == empty_) continue;
    auto* group = static_cast<GroupView*>(child);
    if (group->group().kind != Group::Kind::kFolder) continue;
    auto* row = static_cast<AuxLibraryFolderRow*>(group->header());
    gfx::Point local = screen;
    ConvertPointFromScreen(row, &local);
    std::optional<bool> edge;
    if (row->project_id() != source && row->GetVisibleBounds().Contains(local)) {
      target = row->project_id();
      after = local.y() >= row->height() / 2;
      edge = after;
      slot = folder + (after ? 1 : 0);
    }
    row->SetDropAfter(edge);
    ++folder;
  }
  // Aux: the line moving to another gap is felt on the trackpad.
  if (const auto shown = std::exchange(drag_project_slot_, slot); slot && slot != shown)
    PerformHaptic(Haptic::kAlignment);
  if (phase == ProjectDragPhase::kDrop) {
    CancelProjectDrag();
    if (!target.empty()) MoveProjectRelative(source, target, after);
  }
  return true;
}

void AuxLibraryView::NewChatIn(const std::string& project_id) {
  // A new chat already in the project, not the Project's page.
  if (auto* chats = chats_.Run()) chats->OpenNewChatInProject(project_id);
}

void AuxLibraryView::MoveProjectRelative(const std::string& source, const std::string& target,
                                         bool after) {
  auto* chats = chats_.Run();
  const Library* library = chats ? chats->library() : nullptr;
  auto* state = LocalState();
  if (!library || !state || !ProjectsView() || ActivityStyle() || Searching() || source == target)
    return;
  const auto account = chats->ActivityAccount();
  if (account.empty()) return;
  auto order = StandardProjectOrder(*library, SavedProjects(account));
  const auto from = std::ranges::find(order, source);
  if (from == order.end()) return;
  order.erase(from);
  const auto to = std::ranges::find(order, target);
  if (to == order.end()) return;
  order.insert(after ? to + 1 : to, source);
  base::ListValue ids;
  for (const auto& id : order) ids.Append(id);
  ScopedDictPrefUpdate update(state, kProjectOrderPref);
  update->Set(account, std::move(ids));
}

void AuxLibraryView::ShowFolderContext(views::View* anchor, const std::string& project_id,
                                       const gfx::Point& screen,
                                       ui::mojom::MenuSourceType source) {
  auto* chats = chats_.Run();
  const Library* library = chats ? chats->library() : nullptr;
  if (!library || !anchor->GetWidget()) return;
  const auto project = std::ranges::find(library->projects, project_id, &LibraryProject::id);
  if (project == library->projects.end()) return;
  menu_project_ = project_id;
  menu_project_account_ = chats->ActivityAccount();
  menu_runner_.reset();
  menu_model_ = std::make_unique<ui::SimpleMenuModel>(this);
  menu_model_->AddItem(kNewChatInProject,
      l10n_util::GetStringFUTF16(IDS_AUX_LIBRARY_NEW_CHAT_IN_PROJECT, project->name));
  const auto pins = SavedProjects(menu_project_account_, kProjectPinsPref);
  menu_model_->AddItemWithStringId(kToggleProjectPin, std::ranges::contains(pins, project_id)
      ? IDS_AUX_LIBRARY_UNPIN_PROJECT : IDS_AUX_LIBRARY_PIN_PROJECT);
  menu_model_->AddItemWithStringId(kAddProjectFolderToTabs, IDS_AUX_LIBRARY_ADD_PROJECT_TO_TABS);
  menu_model_->AddItem(kChangeIcon, l10n_util::GetStringUTF16(IDS_AUX_SPACE_CHANGE_ICON));
  if (!ActivityStyle() && ProjectsView() && !Searching() && !menu_project_account_.empty()) {
    const auto saved = SavedProjects(menu_project_account_);
    const auto order = StandardProjectOrder(*library, saved);
    const auto pos = std::ranges::find(order, project_id);
    if (order.size() > 1 || !saved.empty()) menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
    if (pos != order.end() && pos != order.begin())
      menu_model_->AddItemWithStringId(kMoveProjectUp, IDS_SETTINGS_LANGUAGES_LANGUAGES_LIST_MOVE_UP);
    if (pos != order.end() && pos + 1 != order.end())
      menu_model_->AddItemWithStringId(kMoveProjectDown, IDS_SETTINGS_LANGUAGES_LANGUAGES_LIST_MOVE_DOWN);
    if (!saved.empty())
      menu_model_->AddItemWithStringId(kRestoreProjectOrder, IDS_AUX_LIBRARY_RESET_PROJECT_ORDER);
  }
  menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
  menu_model_->AddItem(kCollapseAll, l10n_util::GetStringUTF16(IDS_AUX_LIBRARY_COLLAPSE_ALL));
  menu_model_->AddItem(kExpandAll, l10n_util::GetStringUTF16(IDS_AUX_LIBRARY_EXPAND_ALL));
  menu_runner_ = std::make_unique<ActionMenu>(menu_model_.get());
  menu_runner_->Run(anchor->GetWidget(), gfx::Rect(screen, gfx::Size()), source);
}

void AuxLibraryView::ExecuteCommand(int command, int) {
  auto* chats = chats_.Run();
  const Library* library = chats ? chats->library() : nullptr;
  switch (command) {
    case kLibraryHome: NavigateTo(Page::kHome); break;
    case kAllChats: NavigateTo(Page::kChats); break;
    case kAllProjects: NavigateTo(Page::kProjects); break;
    case kNotes: NavigateTo(Page::kNotes); break;
    case kCreateNote: new_note_.Run(); break;
    case kBackToSpace: back_.Run(); break;
    case kCreateChat:
      if (ProjectsView() && chats) chats->OpenNewChatPickingProject();
      else new_chat_.Run();
      break;
    case kCreateProject:
      if (chats) chats->OpenNewProject();
      break;
    case kContinueFromTool:
      if (chats) chats->OpenContinueInAux();
      break;
    case kNewChatInProject:
      NewChatIn(menu_project_);
      break;
    case kToggleProjectPin: {
      if (!library || menu_project_account_.empty() ||
          chats->ActivityAccount() != menu_project_account_) break;
      ScopedDictPrefUpdate update(LocalState(), kProjectPinsPref);
      auto* pins = update->EnsureList(menu_project_account_);
      if (!pins->EraseValue(base::Value(menu_project_)))
        pins->Insert(pins->begin(), base::Value(menu_project_));
      break;
    }
    case kAddProjectFolderToTabs: {
      if (!library || menu_project_account_.empty() ||
          chats->ActivityAccount() != menu_project_account_) break;
      const auto project = std::ranges::find(library->projects, menu_project_, &LibraryProject::id);
      if (project != library->projects.end()) chats->AddProjectFolderToTabs(*project);
      break;
    }
    case kChangeIcon:
      ChooseProjectIcon(menu_project_);
      break;
    case kMoveProjectUp:
    case kMoveProjectDown:
    case kRestoreProjectOrder: {
      if (!library || ActivityStyle() || !ProjectsView() || Searching() ||
          menu_project_account_.empty() || chats->ActivityAccount() != menu_project_account_)
        break;
      if (command == kRestoreProjectOrder) {
        if (auto* state = LocalState()) {
          ScopedDictPrefUpdate update(state, kProjectOrderPref);
          update->Remove(menu_project_account_);
        }
        break;
      }
      const auto order = StandardProjectOrder(*library, SavedProjects(menu_project_account_));
      const auto pos = std::ranges::find(order, menu_project_);
      if (pos == order.end()) break;
      if (command == kMoveProjectUp && pos != order.begin())
        MoveProjectRelative(menu_project_, *(pos - 1), false);
      if (command == kMoveProjectDown && pos + 1 != order.end())
        MoveProjectRelative(menu_project_, *(pos + 1), true);
      break;
    }
    case kCollapseAll:
    case kExpandAll: {
      if (!library) break;
      std::vector<std::string> keys;
      for (const auto& project : library->projects) keys.push_back(ProjectList(project.id));
      SetCollapsed(keys, command == kCollapseAll);
      break;
    }
  }
}

std::string AuxLibraryView::ProjectIcon(const std::string& project_id) const {
  const auto* state = LocalState();
  const std::string* icon = state ? state->GetDict(kProjectIconsPref).FindString(project_id) : nullptr;
  return icon ? *icon : std::string();
}

void AuxLibraryView::ChooseProjectIcon(const std::string& project_id) {
  for (views::View* child : rows_->children()) {
    if (child == empty_.get()) continue;
    auto* group = static_cast<GroupView*>(child);
    if (group->group().kind != Group::Kind::kFolder || group->group().project->id != project_id) continue;
    ShowAuxEmojiPicker(group->header(), base::BindOnce(
        [](base::WeakPtr<AuxLibraryView> view, std::string id, std::u16string icon) {
          auto* state = LocalState();
          if (!view || !state) return;
          {
            ScopedDictPrefUpdate update(state, kProjectIconsPref);
            if (icon.empty())
              update->Remove(id);
            else
              update->Set(id, base::UTF16ToUTF8(icon));
          }
          view->Rebuild();
        },
        weak_factory_.GetWeakPtr(), project_id));
    return;
  }
}

std::vector<AuxLibraryView::Item> AuxLibraryView::Chats(const std::string& list,
                                                        const std::vector<LibraryChat>& chats,
                                                        bool more, bool indented,
                                                        bool searching) const {
  const bool folder = list.starts_with(kProjectPrefix);
  size_t shown = chats.size();
  if (!searching) {
    const auto extra = extra_.find(list);
    shown = std::min(shown, ListPageSize(list) +
                                (extra == extra_.end() ? 0 : extra->second));
  }
  std::vector<Item> items;
  for (size_t index = 0; index < shown; ++index) {
    items.push_back({.kind = Item::Kind::kChat, .key = "chat:" + chats[index].chat.id,
                     .chat = chats[index].chat, .indented = indented});
  }
  if (shown < chats.size()) {
    items.push_back({.kind = Item::Kind::kShowMore, .key = "more:" + list,
                     .text = l10n_util::GetStringUTF16(IDS_AUX_LIBRARY_SHOW_MORE),
                     .indented = indented});
  } else if (more && !searching) {
    // Past what the Library holds: the Project's page, or every chat.
    items.push_back({.kind = Item::Kind::kOpenProject, .key = "open:" + list,
                     .text = l10n_util::GetStringUTF16(folder ? IDS_AUX_LIBRARY_OPEN_PROJECT
                                                              : IDS_AUX_LIBRARY_SEE_ALL),
                     .indented = indented});
  }
  return items;
}

AuxLibraryView::Group AuxLibraryView::Section(const std::string& name, int title,
                                              std::vector<Item> rows, bool searching) const {
  return Section(name, l10n_util::GetStringUTF16(title), std::move(rows), searching);
}

AuxLibraryView::Group AuxLibraryView::Section(const std::string& name, std::u16string title,
                                              std::vector<Item> rows, bool searching) const {
  const std::string key = "section:" + name;
  return {.kind = Group::Kind::kSection, .key = key, .title = std::move(title),
          .collapsed = GroupCollapsed(key, searching), .rows = std::move(rows)};
}

std::vector<AuxLibraryView::Group> AuxLibraryView::StandardChatGroups(
    const Library& found, const Library& library, bool searching) const {
  std::map<std::string, std::u16string> names;
  for (const auto& project : library.projects) names.emplace(project.id, project.name);
  std::vector<Group> groups;
  for (const auto& date : GroupByDate(found, now_)) {
    const std::string name = "date:" + DateGroupKey(date);
    auto rows = Chats(name, date.chats, false, false, searching);
    for (size_t i = 0; i < rows.size() && rows[i].chat; ++i) {
      if (const auto project = names.find(date.chats[i].project_id); project != names.end())
        rows[i].text = project->second;
    }
    groups.push_back(Section(name, DateTitle(date), std::move(rows), searching));
  }
  if (!library.has_activity_inventory && !searching &&
      (library.loose_more || std::ranges::any_of(library.projects, &LibraryProject::more))) {
    const auto open = std::ranges::find(groups.rbegin(), groups.rend(), false, &Group::collapsed);
    if (open != groups.rend())
      open->rows.push_back({.kind = Item::Kind::kOpenProject, .key = "open:all",
                            .text = l10n_util::GetStringUTF16(IDS_AUX_LIBRARY_SEE_ALL)});
  }
  return groups;
}

std::vector<AuxLibraryView::Group> AuxLibraryView::ProjectGroups(
    const Library& found, const Library& library, bool searching, const Activity* activity) const {
  const auto* chats = chats_.Run();
  const auto saved = !activity && chats ? SavedProjects(chats->ActivityAccount())
                                             : std::vector<std::string>{};
  const auto order = StandardProjectOrder(library, saved);
  std::map<std::string, std::vector<Item>> activity_rows;
  if (activity) {
    for (const auto& shelf : kActivityShelves) {
      std::map<std::string, std::vector<LibraryChat>> members;
      for (const auto& row : (*activity).*shelf.chats)
        if (!row.project_id.empty()) members[row.project_id].push_back(row);
      for (const auto& [id, rows] : members) {
        const std::string key = ProjectList(id) + "/" + shelf.key;
        auto& items = activity_rows[id];
        items.push_back({.kind = Item::Kind::kShelfHeading, .key = "shelf:" + key,
                         .text = l10n_util::GetStringUTF16(shelf.title), .indented = true});
        auto page = Chats(key, rows, false, true, searching);
        for (auto& item : page) items.push_back(std::move(item));
      }
    }
  }
  std::vector<Group> groups;
  for (auto& project : ProjectFolders(found, library, order, searching, activity != nullptr)) {
    const std::string key = ProjectList(project.id);
    auto rows = activity ? std::move(activity_rows[project.id])
                         : Chats(key, project.chats, project.more, true, searching);
    if (activity && project.more && !searching)
      rows.push_back({.kind = Item::Kind::kOpenProject, .key = "open:" + key,
                      .text = l10n_util::GetStringUTF16(IDS_AUX_LIBRARY_OPEN_PROJECT), .indented = true});
    if (rows.empty()) {
      rows.push_back({.kind = Item::Kind::kEmpty, .key = "empty",
                      .text = l10n_util::GetStringUTF16(IDS_AUX_LIBRARY_NO_CHATS), .indented = true});
    }
    const auto icon = ProjectIcon(project.id);
    groups.push_back({.kind = Group::Kind::kFolder, .key = key, .project = std::move(project),
                      .icon = icon, .collapsed = GroupCollapsed(key, searching),
                      .rows = std::move(rows)});
  }
  return groups;
}

std::vector<AuxLibraryView::Group> AuxLibraryView::ActivityGroups(
    const Activity& activity, const Library& library, bool searching) const {
  std::map<std::string, std::u16string> project_names;
  for (const auto& project : library.projects) project_names.emplace(project.id, project.name);
  std::vector<Group> groups;
  auto section = [&](const char* key, int title, const std::vector<LibraryChat>& chats) {
    if (chats.empty()) return;
    auto rows = Chats(key, chats, false, false, searching);
    for (size_t i = 0; i < rows.size() && rows[i].chat; ++i) {
      if (auto project = project_names.find(chats[i].project_id); project != project_names.end())
        rows[i].text = project->second;
    }
    groups.push_back(Section(key, title, std::move(rows), searching));
  };
  for (const auto& shelf : kActivityShelves)
    section(shelf.key, shelf.title, activity.*shelf.chats);
  return groups;
}

std::vector<AuxLibraryView::Group> AuxLibraryView::HomeGroups(
    const Library& library, const Activity& activity) const {
  const HomeInventory inventory = page_ == Page::kNeedsYou ? HomeInventory::kAllDecisions
      : page_ == Page::kPinned ? HomeInventory::kAllPins : HomeInventory::kLanding;
  const auto home = BuildLibraryHome(library, activity, chats_.Run()->OpenedChats(),
      SavedProjects(fold_account_, kProjectPinsPref), inventory);
  std::vector<Group> groups;
  auto append = [&](std::string key, int label, std::vector<Item> items) {
    if (!items.empty()) groups.push_back(Section(key, label, std::move(items), false));
  };
  // Working leads Home: what runs now, newest start first, then what waits on you.
  if (page_ == Page::kHome)
    append("home-active", IDS_AUX_LIBRARY_WORKING,
           Chats("home-active", home.active, false, false, false));
  if (page_ != Page::kPinned) {
    auto needs = Chats("needs", home.decisions, false, false, true);
    if (home.decision_count > needs.size())
      needs.push_back({.kind = Item::Kind::kAllNeedsYou, .key = "needs-all",
                       .text = l10n_util::GetStringUTF16(IDS_AUX_LIBRARY_VIEW_ALL)});
    append(page_ == Page::kHome ? "home-needs" : "all-needs", IDS_AUX_LIBRARY_NEEDS_YOU, std::move(needs));
  }
  if (page_ != Page::kNeedsYou) {
    std::vector<Item> items;
    for (const auto& pin : home.pins) {
      if (pin.project) {
        const auto it = std::ranges::find(library.projects, pin.id, &LibraryProject::id);
        items.push_back({.kind = Item::Kind::kProject, .key = ProjectList(pin.id), .text = it->name});
      } else {
        const auto it = std::ranges::find_if(library.pinned,
            [&](const LibraryChat& row) { return row.chat.id == pin.id; });
        items.push_back({.kind = Item::Kind::kChat, .key = "chat:" + pin.id, .chat = it->chat});
      }
    }
    if (home.pin_count > items.size())
      items.push_back({.kind = Item::Kind::kAllPinned, .key = "pins-all",
                       .text = l10n_util::GetStringUTF16(IDS_AUX_LIBRARY_VIEW_ALL)});
    append(page_ == Page::kHome ? "home-pinned" : "all-pinned", IDS_AUX_LIBRARY_PINNED, std::move(items));
  }
  if (page_ == Page::kHome) {
    append("home-recent", IDS_AUX_LIBRARY_RECENT, Chats("home-recent", home.recent, false, false, false));
    append("home-settled", IDS_AUX_LIBRARY_SETTLED, Chats("home-settled", home.settled, false, false, false));
    append("home-snoozed", IDS_AUX_LIBRARY_SNOOZED, Chats("home-snoozed", home.snoozed, false, false, false));
  }
  return groups;
}

std::vector<AuxLibraryView::Group> AuxLibraryView::SearchGroups(
    const Library& library, std::u16string_view query) const {
  std::vector<Group> groups;
  const auto needle = base::i18n::ToLower(query);
  std::vector<Item> projects;
  for (const auto& project : library.projects) {
    if (base::i18n::ToLower(project.name).contains(needle))
      projects.push_back({.kind = Item::Kind::kProject, .key = ProjectList(project.id),
                          .text = project.name});
  }
  if (!projects.empty())
    groups.push_back(Section("matching-projects", IDS_AUX_LIBRARY_VIEW_PROJECTS,
                             std::move(projects), true));
  auto found = FilterLibrary(library, query);
  std::vector<Item> titles;
  for (const auto* row : LibraryChats(found))
    titles.push_back({.kind = Item::Kind::kChat, .key = "chat:" + row->chat.id,
                      .chat = row->chat});
  if (!titles.empty())
    groups.push_back(Section("matching-titles", IDS_AUX_LIBRARY_CHATS, std::move(titles), true));
  return groups;
}

std::unique_ptr<views::View> AuxLibraryView::MakeView(const Item& item) {
  switch (item.kind) {
    case Item::Kind::kAllNeedsYou:
    case Item::Kind::kAllPinned:
      return std::make_unique<QuietRow>(base::BindRepeating(&AuxLibraryView::NavigateTo,
          base::Unretained(this), item.kind == Item::Kind::kAllNeedsYou
              ? Page::kNeedsYou : Page::kPinned), item.text);
    case Item::Kind::kProject: {
      auto* chats = chats_.Run();
      return std::make_unique<LibraryLink>(base::BindRepeating(&AuxChatsController::OpenProject,
          chats->GetWeakPtr(), item.key.substr(std::string_view(kProjectPrefix).size())),
          kLibraryProjectsIcon, item.text);
    }
    case Item::Kind::kShelfHeading: {
      auto heading = std::make_unique<SecondaryLabel>(item.text);
      const auto& font = heading->font_list();
      heading->SetFontList(font.Derive(11 - font.GetFontSize(), gfx::Font::NORMAL,
                                       gfx::Font::Weight::MEDIUM));
      heading->SetLineHeight(14);
      heading->SetBorder(views::CreateEmptyBorder(gfx::Insets::TLBR(4, kRowText - 6, 4, 0)));
      heading->GetViewAccessibility().SetRole(ax::mojom::Role::kHeading);
      return heading;
    }
    case Item::Kind::kEmpty:
      return std::make_unique<SecondaryLabel>(item.text);
    case Item::Kind::kChat: {
      auto* chats = chats_.Run();
      if (!chats) return std::make_unique<views::View>();
      auto row = chats->MakeLibraryRow(*item.chat, field_->GetText());
      row->SetLibraryPresentation(item.text, item.wake_at);
      return row;
    }
    case Item::Kind::kShowMore:
      return std::make_unique<QuietRow>(
          base::BindRepeating(&AuxLibraryView::ShowMore, base::Unretained(this),
                              item.key.substr(std::string_view("more:").size())),
          item.text);
    case Item::Kind::kOpenProject: {
      const std::string list = item.key.substr(std::string_view("open:").size());
      return std::make_unique<QuietRow>(
          base::BindRepeating(
              [](AuxLibraryView* view, std::string list) {
                auto* chats = view->chats_.Run();
                if (!chats) return;
                if (list.starts_with(kProjectPrefix))
                  chats->OpenProject(list.substr(std::string_view(kProjectPrefix).size()));
                else
                  chats->ShowAll();
              },
              base::Unretained(this), list),
          item.text);
    }
  }
  NOTREACHED();
}

void AuxLibraryView::ReconcileRows(GroupView& group, const std::vector<Item>& items) {
  views::View* body = group.body();
  std::vector<Item>& shown = group.rows();
  if (shown == items) return;
  // Rows that still show the same thing stay, so a hovered or pressed row lives
  // through updates.
  std::map<std::string, std::pair<Item, views::View*>> previous;
  for (size_t index = 0; index < shown.size(); ++index)
    previous.emplace(shown[index].key, std::pair(shown[index], body->children()[index].get()));
  for (size_t index = 0; index < items.size(); ++index) {
    const Item& item = items[index];
    views::View* view = nullptr;
    if (auto kept = previous.find(item.key); kept != previous.end()) {
      const Item& before = kept->second.first;
      if (before == item) {
        view = kept->second.second;
        body->ReorderChildView(view, index);
        previous.erase(kept);
      }
    }
    if (!view) view = body->AddChildViewAt(MakeView(item), index);
    // A folder's chats and its Show more keep the full width, their contents
    // moved in; the sidebar's own folders select the same way.
    // Give shelf contents a small inset while retaining the full hit target.
    const int indent = item.indented ? kFolderIndent : 8;
    int margin = 0;
    if (auto* chat = views::AsViewClass<AuxChatRow>(view)) {
      chat->SetLeadingIndent(indent);
      auto* chats = chats_.Run();
      chat->SetSettleDrag(chats && chats->CanSettle(chat->chat().id) ? this : nullptr);
    }
    else if (auto* quiet = views::AsViewClass<QuietRow>(view))
      quiet->SetLeadingIndent(indent);
    else
      margin = indent;
    view->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(kSidebarRowGap, margin, 0, 0));
  }
  for (auto& [key, kept] : previous) body->RemoveChildViewT(kept.second);
  shown = items;
  group.ApplyHeight();
}

void AuxLibraryView::Rebuild() {
  if (!drag_project_.empty() && (!ProjectsView() || ActivityStyle() || Searching() ||
      !drag_controller_ || drag_controller_.get() != chats_.Run() ||
      drag_controller_->ActivityAccount() != drag_account_ || !drag_controller_->library() ||
      !std::ranges::contains(drag_controller_->library()->projects, drag_project_, &LibraryProject::id)))
    CancelProjectDrag();
  now_ = base::Time::Now();
  base::Time next = (now_ + base::Days(1)).LocalMidnight() + base::Seconds(1);
  auto* chats = chats_.Run();
  const Library* library = chats ? chats->library() : nullptr;
  std::vector<Group> groups;
  const std::u16string query(field_->GetText());
  const bool projects = ProjectsView();
  const bool activity_style = ActivityStyle();
  const bool home = page_ == Page::kHome;
  int title = IDS_AUX_LIBRARY;
  switch (page_) {
    case Page::kHome: break;
    case Page::kNotes: title = IDS_AUX_LIBRARY_NOTES; break;
    case Page::kChats: title = IDS_AUX_LIBRARY_ALL_CHATS; break;
    case Page::kProjects: title = IDS_AUX_LIBRARY_ALL_PROJECTS; break;
    case Page::kNeedsYou: title = IDS_AUX_LIBRARY_NEEDS_YOU; break;
    case Page::kPinned: title = IDS_AUX_LIBRARY_PINNED; break;
  }
  page_button_->SetText(l10n_util::GetStringUTF16(title));
  sort_button_->SetVisible(page_ == Page::kProjects || page_ == Page::kChats);
  const bool notes = page_ == Page::kNotes;
  notes_link_->SetVisible(home && query.empty());
  create_button_->SetVisible(!notes);
  search_->SetVisible(!notes);
  scroll_->SetVisible(!notes);
  if (notes) {
    // Notes are profile-bound extension documents. Keep one list through
    // incoming chat updates and release it before switching profiles.
    if (!notes_) {
      auto page = notes_page_.Run(base::BindRepeating(
          &AuxLibraryView::NavigateTo, weak_factory_.GetWeakPtr(), Page::kHome));
      if (!page) {
        NavigateTo(Page::kHome);
        return;
      }
      notes_ = AddChildView(std::move(page));
      static_cast<views::BoxLayout*>(GetLayoutManager())->SetFlexForView(notes_, 1);
    }
    return;
  }
  if (notes_) RemoveChildViewT(notes_.ExtractAsDangling());
  const auto prompt = l10n_util::GetStringUTF16(projects ? IDS_AUX_LIBRARY_SEARCH_PROJECTS
      : page_ == Page::kChats ? IDS_AUX_LIBRARY_SEARCH_CHATS : IDS_AUX_LIBRARY_SEARCH_ALL);
  if (field_->GetPlaceholderText() != prompt) {
    field_->SetPlaceholderText(prompt);
    field_->GetViewAccessibility().SetName(prompt);
  }
  empty_->SetText(l10n_util::GetStringUTF16(
      !query.empty() ? IDS_AUX_LIBRARY_NO_MATCHES : projects ? IDS_AUX_LIBRARY_NO_PROJECTS : IDS_AUX_LIBRARY_NO_CHATS));
  fold_account_ = chats ? chats->ActivityAccount() : std::string();
  if (library) {
    // Carry the old sidebar's closed groups into the first account that opens it.
    auto* state = LocalState();
    if (state && !fold_account_.empty() && state->GetDict(kAccountFolds).empty() &&
        !state->GetList(kCollapsedPref).empty()) {
      ScopedDictPrefUpdate(state, kAccountFolds)->Set(
          fold_account_, state->GetList(kCollapsedPref).Clone());
    }
    const int64_t at = now_.InMillisecondsSinceUnixEpoch();
    const auto dispositions = chats->Dispositions();
    returns_.Observe(*library, dispositions, at);
    std::optional<Library> filtered;
    if (!query.empty()) filtered = FilterLibrary(*library, query, projects, message_hits_);
    const Library& found = filtered ? *filtered : *library;
    const Activity activity = ArrangeActivity(found, dispositions, at,
        returns_.returned_at(), returns_.holding_working());
    for (int64_t deadline : {returns_.next_change_at(), activity.next_change_at}) {
      if (deadline > at) next = std::min(next, base::Time::FromMillisecondsSinceUnixEpoch(deadline));
    }
    if (page_ != Page::kChats && !projects)
      groups = query.empty() ? HomeGroups(*library, activity) : SearchGroups(*library, query);
    else if (projects)
      groups = ProjectGroups(found, *library, !query.empty(), activity_style ? &activity : nullptr);
    else if (activity_style)
      groups = ActivityGroups(activity, *library, !query.empty());
    else
      groups = StandardChatGroups(found, *library, !query.empty());
    std::set<std::string_view> snoozed;
    for (const auto& chat : activity.snoozed) snoozed.insert(chat.chat.id);
    for (auto& group : groups) {
      for (auto& row : group.rows) {
        if (row.chat && snoozed.contains(row.chat->id))
          row.wake_at = dispositions.at(row.chat->id).snoozed_until;
      }
    }
  }
  if (GetVisible()) next_change_.Start(FROM_HERE, next, this, &AuxLibraryView::Rebuild);
  if (library && !projects && !query.empty()) {
    // Below the title matches, the chats only their messages match.
    std::set<std::string> listed;
    for (const auto& group : groups)
      for (const auto& row : group.rows)
        if (row.chat) listed.insert(row.chat->id);
    std::vector<Item> rows;
    for (const auto& chat : message_hits_) {
      if (home || !listed.contains(chat.id))
        rows.push_back({.kind = Item::Kind::kChat, .key = "chat:" + chat.id, .chat = chat});
    }
    if (!rows.empty())
      groups.push_back(Section("messages", IDS_AUX_LIBRARY_IN_MESSAGES, std::move(rows), true));
  }
  // Until the first read there is nothing to say, not even "No chats"; nor
  // while the messages are still being searched.
  const bool empty = library && groups.empty() && !message_search_pending_ && (!home || !query.empty());
  // The feed reports every change; rebuilding unchanged rows would destroy the
  // one under the pointer, dropping its hover and any press waiting for release.
  if (shown_ == groups && empty_->GetVisible() == empty) {
    UpdateSelection();
    return;
  }

  std::map<std::string, GroupView*> previous;
  for (views::View* child : rows_->children()) {
    if (child == empty_.get()) continue;
    auto* group = static_cast<GroupView*>(child);
    previous.emplace(group->group().key, group);
  }
  // A group that is going away lands its roll first, while the groups below it
  // are still below it.
  for (auto& [key, view] : previous) {
    const auto kept = std::ranges::find(groups, key, &Group::key);
    if (kept == groups.end() || kept->kind != view->group().kind) view->Land();
  }
  std::vector<GroupView*> rolls;
  for (size_t index = 0; index < groups.size(); ++index) {
    const Group& group = groups[index];
    GroupView* view = nullptr;
    if (auto kept = previous.find(group.key);
        kept != previous.end() && kept->second->group().kind == group.kind) {
      view = kept->second;
      previous.erase(kept);
      rows_->ReorderChildView(view, index);
      if (view->Update(group)) rolls.push_back(view);
    } else {
      view = rows_->AddChildViewAt(std::make_unique<GroupView>(*this, group), index);
    }
    ReconcileRows(*view, group.rows);
    const int top = index == 0 ? 0 : group.kind == Group::Kind::kSection ? 10 : 2;
    view->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(top, 0, 0, 0));
  }
  for (auto& [key, view] : previous) rows_->RemoveChildViewT(view);
  rows_->ReorderChildView(empty_, groups.size());
  empty_->SetVisible(empty);
  shown_ = std::move(groups);
  UpdateSelection();
  UpdateSettleRange();
  rows_->InvalidateLayout();
  // With every group's rows in place (a See All or Show more row moves to the
  // last open group), the groups that opened or closed roll.
  for (GroupView* view : rolls) view->Roll();
}

void AuxLibraryView::UpdateSelection() {
  auto* chats = chats_.Run();
  const std::optional<std::string> selected = chats ? chats->selected_chat() : std::nullopt;
  for (views::View* child : rows_->children()) {
    if (child == empty_.get()) continue;
    auto* group = static_cast<GroupView*>(child);
    for (size_t index = 0; index < group->rows().size(); ++index) {
      const Item& item = group->rows()[index];
      if (item.kind == Item::Kind::kChat)
        static_cast<AuxChatRow*>(group->body()->children()[index].get())
            ->SetSelected(item.chat->id == selected);
    }
  }
}

void AuxLibraryView::OnThemeChanged() {
  views::View::OnThemeChanged();
  UpdateColors();
}

void AuxLibraryView::UpdateColors() {
  if (!GetWidget()) return;
  const SkColor text = LibraryInk(*this, 0xd9), secondary = LibraryInk(*this, 0x8c);
  page_button_->SetEnabledTextColors(text);
  page_button_->SetImageModel(views::Button::STATE_NORMAL,
      ui::ImageModel::FromVectorIcon(vector_icons::kKeyboardArrowDownIcon, secondary, 14));
  sort_button_->SetImageModel(views::Button::STATE_NORMAL,
      ui::ImageModel::FromVectorIcon(vector_icons::kTuneIcon, secondary, 16));
  sort_button_->SetImageModel(views::Button::STATE_HOVERED,
      ui::ImageModel::FromVectorIcon(vector_icons::kTuneIcon, text, 16));
  create_button_->SetImageModel(views::Button::STATE_NORMAL,
      ui::ImageModel::FromVectorIcon(vector_icons::kAdd2Icon, secondary, 16));
  create_button_->SetImageModel(views::Button::STATE_HOVERED,
      ui::ImageModel::FromVectorIcon(vector_icons::kAdd2Icon, text, 16));
  field_->SetColor(text);
  field_->SetPlaceholderTextColorId(ui::kColorSysOnSurfaceSubtle);
  static_cast<SearchPill*>(search_.get())->Refresh();
  search_icon_->SetImage(ui::ImageModel::FromVectorIcon(vector_icons::kSearchIcon, secondary, 16));
  clear_button_->SetImageModel(views::Button::STATE_NORMAL,
      ui::ImageModel::FromVectorIcon(vector_icons::kCloseIcon, secondary, 16));
  clear_button_->SetImageModel(views::Button::STATE_HOVERED,
      ui::ImageModel::FromVectorIcon(vector_icons::kCloseIcon, text, 16));

}

void AuxLibraryView::ContentsChanged(views::Textfield*, const std::u16string&) {
  if (!before_search_scroll_ && Searching())
    before_search_scroll_ = scroll_->CurrentOffset().y();
  message_hits_.clear();
  UpdateClearButton();
  ScheduleMessageSearch();
  Rebuild();
  if (!Searching() && before_search_scroll_) {
    if (GetWidget()) GetWidget()->LayoutRootViewIfNecessary();
    scroll_->ScrollToOffset(gfx::PointF(0, *before_search_scroll_));
    before_search_scroll_.reset();
  }
}

void AuxLibraryView::ScheduleMessageSearch() {
  if (field_->GetText().empty()) {
    ClearMessageSearch();
    return;
  }
  message_search_pending_ = true;
  message_search_.Start(FROM_HERE, kMessageSearchDelay,
                        base::BindOnce(&AuxLibraryView::SearchMessages, base::Unretained(this)));
}

void AuxLibraryView::SearchMessages() {
  auto* chats = chats_.Run();
  const std::u16string query(field_->GetText());
  if (!chats || query.empty()) {
    message_search_pending_ = false;
    Rebuild();
    return;
  }
  chats->SearchChats(query, base::BindOnce(
      [](base::WeakPtr<AuxLibraryView> view, std::u16string query,
         std::optional<std::vector<Chat>> hits) {
        // An answer to an earlier search is dropped.
        if (!view || view->field_->GetText() != query) return;
        view->message_search_pending_ = false;
        view->message_hits_ = hits ? std::move(*hits) : std::vector<Chat>();
        view->Rebuild();
      },
      weak_factory_.GetWeakPtr(), query));
}

void AuxLibraryView::ClearMessageSearch() {
  message_search_.Stop();
  message_search_pending_ = false;
  message_hits_.clear();
}

void AuxLibraryView::SetSearchText(const std::u16string& text) {
  field_->SetText(text);
  UpdateClearButton();
}

void AuxLibraryView::UpdateClearButton() {
  clear_button_->SetVisible(!field_->GetText().empty());
}

void AuxLibraryView::ClearSearch() {
  SetSearchText(std::u16string());
  ClearMessageSearch();
  Rebuild();
  if (before_search_scroll_) {
    if (GetWidget()) GetWidget()->LayoutRootViewIfNecessary();
    scroll_->ScrollToOffset(gfx::PointF(0, *before_search_scroll_));
    before_search_scroll_.reset();
  }
  field_->RequestFocus();
}

bool AuxLibraryView::HandleKeyEvent(views::Textfield*, const ui::KeyEvent& event) {
  if (event.type() != ui::EventType::kKeyPressed) return false;
  if (event.key_code() == ui::VKEY_ESCAPE) {
    if (!field_->GetText().empty()) {
      ClearSearch();
    } else {
      GoBack();
    }
    return true;
  }
  return false;
}

BEGIN_METADATA(AuxLibraryView)
END_METADATA
}  // namespace aux
