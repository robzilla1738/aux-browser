// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#include "chrome/browser/ui/views/frame/aux_vertical_sidebar_profile_header.h"

#include "chrome/browser/ui/views/location_bar/aux_agent_button.h"
#include "chrome/browser/ui/views/frame/aux_compact_tabs.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"

#include <algorithm>
#include <utility>

#include "base/functional/bind.h"
#include "base/task/single_thread_task_runner.h"
#include "base/timer/timer.h"
#include "ui/events/event.h"
#include "ui/views/widget/widget.h"
#include "chrome/browser/ui/views/frame/aux_profile_search_button.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_view.h"
#include "chrome/browser/ui/views/frame/aux_vertical_sidebar_profile_button.h"
#include "chrome/browser/ui/views/frame/aux_vertical_sidebar_profile_button_controller.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/scoped_layer_animation_settings.h"
#include "ui/gfx/aux_continuous_corners.h"
#include "ui/gfx/geometry/rrect_f.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/paint_vector_icon.h"
#include "cc/paint/paint_flags.h"
#include "third_party/skia/include/core/SkPathBuilder.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "ui/color/color_provider_key.h"
#include "chrome/app/chrome_command_ids.h"
#include "chrome/app/vector_icons/vector_icons.h"
#include "chrome/browser/ui/browser_commands.h"
#include "chrome/browser/ui/views/download/bubble/download_toolbar_ui_controller.h"
#include "chrome/browser/download/bubble/download_display_controller.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/views/frame/aux_download_fly.h"
#include "chrome/browser/ui/views/frame/aux_download_ring.h"
#include "chrome/browser/ui/views/frame/aux_downloads_shelf.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/gfx/animation/animation.h"
#include "chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/view_utils.h"
#include "ui/views/view_tracker.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "content/public/browser/web_contents.h"
#include "chrome/grit/generated_resources.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/mojom/dialog_button.mojom.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/controls/link.h"
#include "ui/views/controls/label.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/border.h"
#include <array>
#include <cmath>
#include <numbers>
#include "chrome/browser/ui/views/frame/aux_chat_row.h"
#include "chrome/browser/ui/views/frame/aux_chats_controller.h"
#include "chrome/browser/ui/views/frame/aux_mouse_down_monitor.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/display/screen.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/views/controls/menu/menu_controller.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/scoped_canvas.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "cc/paint/paint_shader.h"
#include "third_party/skia/include/core/SkRRect.h"
#include "ui/gfx/geometry/skia_conversions.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/animation/ink_drop.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/view_targeter.h"
#include "ui/views/view_targeter_delegate.h"

namespace aux {
namespace {
#include "chrome/browser/ui/views/frame/aux_footer_icons.inc"
constexpr int kFooterButtonGap = 4;

// The footer groups the profile, Agent, Downloads and New controls in one row.
constexpr int kRowHeight = 38;
// Room over the row, so it never meets the list above.
constexpr int kHeadroom = 6;
// The row's center over the window's edge.
constexpr int kRowLift = 25;
// The footer buttons' hover well, which the Agent's glow fills while a chat runs.
constexpr float kWellRadius = 10;
// The ring around the Agent's well that opens the list stays easy to hit while
// the sidebar moves under the pointer.
constexpr float kHitOutset = 4.f;
// Open, a card rises out of the Agent's well over the row and lists the
// running chats; it stays clear of the window's rounded corners.
constexpr float kCardCorner = 14;
constexpr int kListRow = 32;
constexpr int kListPad = 6;
constexpr int kListRows = 6;
// The card's foot above the window's edge: clear of the Agent's top.
constexpr int kCardFoot = 48;
constexpr base::TimeDelta kOpenDuration = base::Milliseconds(260);
// The pointer rests this long on the Agent before the list opens, and the list
// goes once this many looks in a row find the pointer off the Agent and the list.
constexpr base::TimeDelta kPeekAfter = base::Milliseconds(350);
constexpr base::TimeDelta kPointerLook = base::Milliseconds(150);
constexpr int kLooksAwayToClose = 2;
// The dither: fine dots on an ordered (Bayer) pattern, densest along the
// well's foot and fading out smoothly up it, drifting slowly.
constexpr int kGlowStep = 2;
constexpr std::array<std::array<float, 4>, 4> kBayer = {{{0, 8, 2, 10}, {12, 4, 14, 6}, {3, 11, 1, 9}, {15, 7, 13, 5}}};

// Hover to preview recent downloads or click to open the shelf.
class DownloadsButton final : public ProfileSearchButton {
  METADATA_HEADER(DownloadsButton, ProfileSearchButton)

 public:
  DownloadsButton(BrowserView& view, const std::u16string& name)
      : ProfileSearchButton(base::BindRepeating(&DownloadsButton::Pressed, base::Unretained(this)),
                            kFooterDownloadIcon, name),
        view_(view.GetAsWeakPtr()) {
    // The pointer's answer here is the shelf itself, rising where the tip
    // would show: the tip, with ⇧⌘J, is for the keyboard.
    ShortcutTip::Install(*this, name, IDC_SHOW_DOWNLOADS).ShowOnFocusOnly();
  }
  void OnMouseEntered(const ui::MouseEvent& event) override {
    ProfileSearchButton::OnMouseEntered(event);
    if (PopupHoverSuppressed(*this)) return;
    if (auto* shelf = Shelf()) {
      if (shelf->shown()) {
        shelf->StayOpen();
        return;
      }
      shelf->WarmUp();
    }
    hover_.Start(FROM_HERE, base::Milliseconds(200), base::BindOnce([](DownloadsButton* button) {
      if (auto* shelf = button->Shelf()) shelf->Peek();
    }, base::Unretained(this)));
  }
  void OnMouseExited(const ui::MouseEvent& event) override {
    ProfileSearchButton::OnMouseExited(event);
    hover_.Stop();
    if (IsMouseHovered()) return;
    if (auto* shelf = shelf_.view()) static_cast<AuxDownloadsShelf*>(shelf)->LeaveSoon();
  }
  void Started(content::WebContents* contents) {
    const bool flying = ShowAuxDownloadFly(
        contents, *this,
        base::BindOnce(&DownloadsButton::Landed, weak_factory_.GetWeakPtr()));
    if (auto* shelf = Shelf()) {
      shelf->AnnounceAfter(flying ? kDownloadFly : base::TimeDelta());
    }
  }
  void Finished() {
    SetIcon(kFooterDoneIcon);
    done_.Start(FROM_HERE, kDownloadDoneShown, base::BindOnce([](DownloadsButton* button) {
      button->SetIcon(kFooterDownloadIcon);
    }, base::Unretained(this)));
    if (auto* shelf = Shelf()) shelf->Announce();
  }
  // The window switched to another Aux profile in place: a shelf already made
  // follows that profile's downloads.
  void RebindProfile() {
    if (auto* shelf = shelf_.view()) static_cast<AuxDownloadsShelf*>(shelf)->RebindProfile();
  }
  void SetProgress(int count, int percentage, bool certain, bool unseen) {
    ring_.Set(count, percentage, certain, unseen);
    ShortcutTip::Get(*this)->SetLabel(ring_.Tooltip());
  }

 protected:
  void PaintButtonContents(gfx::Canvas* canvas) override {
    ProfileSearchButton::PaintButtonContents(canvas);
    if (!ring_.shown()) return;
    ring_.Paint(canvas, gfx::RectF(GetLocalBounds()).CenterPoint(),
                GetColorProvider()->GetColor(kColorToolbarButtonIcon),
                GetColorProvider()->GetColor(ui::kColorAccent));
  }

 private:
  views::View* Region() {
    views::View* region = parent();
    while (region && !views::IsViewClass<VerticalTabStripRegionView>(region)) region = region->parent();
    return region;
  }
  // A late arrival must never reopen a card the user already dismissed.
  void Landed() { BounceDownloadsButton(*this); }
  void Pressed() {
    hover_.Stop();
    SuppressPopupHover(*this);
    // Looked at: the finished download's dot goes, in every window.
    if (auto* downloads = view_ ? DownloadToolbarUIController::From(view_->browser()) : nullptr)
      downloads->display_controller()->OnButtonPressed();
    if (auto* shelf = Shelf()) shelf->ToggleExpanded();
  }
  // Made on first use, in the sidebar above the footer.
  AuxDownloadsShelf* Shelf() {
    if (auto* shelf = shelf_.view()) return static_cast<AuxDownloadsShelf*>(shelf);
    views::View* region = Region();
    if (!view_ || !region) return nullptr;
    auto* shelf = region->AddChildView(std::make_unique<AuxDownloadsShelf>(*view_, *this));
    shelf_.SetView(shelf);
    return shelf;
  }
  const base::WeakPtr<BrowserView> view_;
  views::ViewTracker shelf_;
  base::OneShotTimer hover_;
  base::OneShotTimer done_;
  DownloadRing ring_{this};
  base::WeakPtrFactory<DownloadsButton> weak_factory_{this};
};
BEGIN_METADATA(DownloadsButton)
END_METADATA

// A second click on New dismisses its menu.
class NewMenuButton final : public ProfileSearchButton {
  METADATA_HEADER(NewMenuButton, ProfileSearchButton)

 public:
  explicit NewMenuButton(BrowserView& view, bool below = false)
      : ProfileSearchButton(
            base::BindRepeating(&NewMenuButton::Toggle, base::Unretained(this)),
            below ? kMoreVertIcon : kFooterPlusIcon,
            l10n_util::GetStringUTF16(IDS_AUX_NEW_MENU)),
        view_(view.GetAsWeakPtr()),
        below_(below) {
    const auto name = l10n_util::GetStringUTF16(
        below ? IDS_SETTINGS_MORE_ACTIONS : IDS_AUX_NEW_MENU);
    GetViewAccessibility().SetName(name);
    ShortcutTip::Install(*this, name);
  }

 private:
  void VisibilityChanged(views::View* starting_from, bool visible) override {
    ProfileSearchButton::VisibilityChanged(starting_from, visible);
    if (!visible && menu_ && !menu_->IsClosed()) {
      menu_->Close();
    }
  }

  // A pointer's press while the menu is open never gets here: SetPopupToggle
  // takes it and closes the menu. On the keyboard, Space opens the menu and
  // focus moves into it, so Escape closes it, as upstream's menus do; a key
  // press doesn't reach this button while the menu is open. Anything else that
  // presses the button while the menu is still there, as an accessibility press
  // can, only closes it.
  void Toggle() {
    if (menu_ && !menu_->IsClosed()) {
      menu_->Close();
      return;
    }
    if (!view_) return;
    menu_ = ShowAuxNewMenu(view_->browser(), this, below_);
    if (menu_) aux::SetPopupToggle(*this, *menu_);
  }
  const base::WeakPtr<BrowserView> view_;
  const bool below_;
  base::WeakPtr<views::Widget> menu_;
};
BEGIN_METADATA(NewMenuButton)
END_METADATA
}  // namespace

std::unique_ptr<views::Button> CreateCompactNewMenuButton(BrowserView& window) {
  auto button = std::make_unique<NewMenuButton>(window, /*below=*/true);
  button->SetFocusBehavior(views::View::FocusBehavior::ALWAYS);
  button->SetVisible(false);
  return button;
}

// The running chats' button: the ring around the Agent and, open, the card
// over it. Only that shape takes the pointer, so the rest of the footer still
// drags the window; the Agent in its center opens the agent.
class AuxFooterChats final : public views::Button, public views::ViewTargeterDelegate {
  METADATA_HEADER(AuxFooterChats, views::Button)

 public:
  using ShapeCallback = base::RepeatingCallback<SkPath()>;
  AuxFooterChats(PressedCallback pressed, ShapeCallback hit_path,
                base::RepeatingClosure changed)
      : views::Button(std::move(pressed)),
        hit_path_(std::move(hit_path)),
        changed_(std::move(changed)) {
    SetEventTargeter(std::make_unique<views::ViewTargeter>(this));
    views::InkDrop::Get(this)->SetMode(views::InkDropHost::InkDropMode::OFF);
    SetAnimateOnStateChange(false);
    SetFocusBehavior(FocusBehavior::ALWAYS);
    const auto name = l10n_util::GetStringUTF16(IDS_AUX_FOOTER_ACTIVE_CHATS);
    SetTooltipText(name);
    GetViewAccessibility().SetName(name);
    GetViewAccessibility().SetIsCollapsed();
    views::HighlightPathGenerator::Install(this, std::make_unique<Highlight>());
  }

  SkPath HitPath() const { return hit_path_.Run(); }

  // views::ViewTargeterDelegate:
  bool DoesIntersectRect(const views::View* target, const gfx::Rect& rect) const override {
    const gfx::Point center = rect.CenterPoint();
    return HitPath().contains(center.x(), center.y());
  }
  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    if (changed_) changed_.Run();
  }

 private:
  class Highlight final : public views::HighlightPathGenerator {
   public:
    std::optional<gfx::RRectF> GetRoundRect(const gfx::RectF&) override { return std::nullopt; }
    SkPath GetHighlightPath(const views::View* view) override {
      return static_cast<const AuxFooterChats*>(view)->HitPath();
    }
  };
  const ShapeCallback hit_path_;
  const base::RepeatingClosure changed_;
};

BEGIN_METADATA(AuxFooterChats)
END_METADATA

VerticalTabSidebarProfileHeader::VerticalTabSidebarProfileHeader(
    BrowserView& browser_view,
    views::Button::PressedCallback profile_pressed,
    views::Button::PressedCallback search_pressed,
    ProfilePageIndicator::SelectProfile select,
    ProfilePageIndicator::ShowProfileContext context,
    base::RepeatingCallback<bool()> preview_idle)
    : browser_(browser_view.browser()->GetWeakPtr()),
      seen_(*browser_view.browser(),
            base::BindRepeating(&VerticalTabSidebarProfileHeader::UpdateGlow,
                                base::Unretained(this))) {
  // The pill edge of every row above it; the row sits low in the footer.
  SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, frame_metrics::Gutter())));
  SetPaintToLayer();
  layer()->SetFillsBoundsOpaquely(false);
  layer()->SetMasksToBounds(true);
  profile_ = AddChildView(std::make_unique<VerticalTabSidebarProfileButton>(
      std::move(profile_pressed)));
  // The footer leads with the person's picture, which opens their menu
  // (Settings, Bookmarks, History and the rest). The Agent at its center
  // opens the side chat; the Spaces are in the top row's Space
  // button (toolbar_view.cc).
  pager_ = AddChildView(std::make_unique<ProfilePageIndicator>(
      browser_view, std::move(select), std::move(context),
      std::move(preview_idle)));
  // Under everything else: it takes only what its shape covers.
  chats_button_ = AddChildViewAt(std::make_unique<AuxFooterChats>(
      base::BindRepeating([](VerticalTabSidebarProfileHeader* header) {
        // A press keeps the list open for pointer and keyboard navigation.
        // Pressing again closes it; only a hover preview follows the pointer.
        const bool pinned = header->sessions_open_ && !header->pointer_watch_.IsRunning();
        header->SetSessionsOpen(!pinned);
        header->pointer_watch_.Stop();
      }, base::Unretained(this)),
      // It covers the footer, so its coordinates are the footer's.
      base::BindRepeating(&VerticalTabSidebarProfileHeader::ChatsHitPath, base::Unretained(this)),
      base::BindRepeating(&VerticalTabSidebarProfileHeader::AgentHoverChanged, base::Unretained(this))), 0);
  sessions_ = AddChildViewAt(std::make_unique<views::View>(), 1);
  sessions_->GetViewAccessibility().SetRole(ax::mojom::Role::kList);
  sessions_->GetViewAccessibility().SetName(l10n_util::GetStringUTF16(IDS_AUX_FOOTER_ACTIVE_CHATS));
  sessions_->SetLayoutManager(std::make_unique<views::BoxLayout>(views::BoxLayout::Orientation::kVertical));
  sessions_->SetPaintToLayer();
  sessions_->layer()->SetFillsBoundsOpaquely(false);
  sessions_->SetVisible(false);
  open_.SetSlideDuration(kOpenDuration);
  open_.SetTweenType(gfx::Tween::FAST_OUT_SLOW_IN);
  glow_.SetSlideDuration(base::Milliseconds(180));
  agent_ = AddChildView(std::make_unique<AuxAgentButton>(*browser_view.browser()));
  agent_->set_opens_chat_directly(true);
  agent_->SetHoverChangedCallback(
      base::BindRepeating(&VerticalTabSidebarProfileHeader::AgentHoverChanged, base::Unretained(this)));
  // ⌘T searches tabs; the footer keeps no second way in.
  search_ = AddChildView(
      std::make_unique<ProfileSearchButton>(std::move(search_pressed)));
  search_->SetVisible(false);
  downloads_ = AddChildView(std::make_unique<DownloadsButton>(
      browser_view, l10n_util::GetStringUTF16(IDS_TOOLTIP_DOWNLOAD_ICON)));
  new_menu_ = AddChildView(std::make_unique<NewMenuButton>(browser_view));
  controller_ = std::make_unique<VerticalTabSidebarProfileButtonController>(
      &browser_view, profile_,
      base::BindRepeating(
          [](VerticalTabSidebarProfileButton* button,
             const SidebarProfileButtonState& state) {
            button->SetDisplayName(state.display_name, state.auth_paused);
            button->SetAvatarImage(state.avatar_image, state.avatar_diameter,
                                   state.show_monogram, state.profile_image);
          },
          base::Unretained(profile_.get())));
}

VerticalTabSidebarProfileHeader::~VerticalTabSidebarProfileHeader() {
  sessions_tip_suppression_.reset();
  peek_tip_suppression_.reset();
  controller_.reset();
  pager_->Retire();
}

void VerticalTabSidebarProfileHeader::SetPresentation(
    bool compact,
    std::optional<int> profile_width_limit,
    bool pager_collapsed,
    std::optional<bool> held_pager_visibility) {
  profile_->SetCompact(compact);
  profile_->SetWidthLimit(profile_width_limit);
  downloads_->SetVisible(!compact);
  new_menu_->SetVisible(!compact);
  agent_->SetVisible(!compact);
  pager_->SetPresentation(pager_collapsed, held_pager_visibility);
}

views::View* VerticalTabSidebarProfileHeader::DownloadsAnchor() const {
  return downloads_->IsDrawn() ? downloads_.get() : nullptr;
}

void VerticalTabSidebarProfileHeader::DownloadStarted(content::WebContents* contents) {
  static_cast<DownloadsButton*>(downloads_.get())->Started(contents);
}

void VerticalTabSidebarProfileHeader::DownloadFinished() {
  static_cast<DownloadsButton*>(downloads_.get())->Finished();
}

void VerticalTabSidebarProfileHeader::SetDownloadProgress(int count, int percentage, bool certain, bool unseen) {
  static_cast<DownloadsButton*>(downloads_.get())->SetProgress(count, percentage, certain, unseen);
}

void VerticalTabSidebarProfileHeader::SetHeldChildBounds(
    std::optional<HeldChildBounds> bounds) {
  held_bounds_ = std::move(bounds);
  InvalidateLayout();
}

void VerticalTabSidebarProfileHeader::RefreshNow() {
  controller_->RefreshNow();
  pager_->Refresh();
  pager_->RefreshAccountMetadata();
  static_cast<DownloadsButton*>(downloads_.get())->RebindProfile();
}

void VerticalTabSidebarProfileHeader::AddedToWidget() {
  views::View::AddedToWidget();
  RefreshNow();
  UpdateGlow();
  ObserveChats();
}

void VerticalTabSidebarProfileHeader::SetChatsSource(
    base::RepeatingCallback<AuxChatsController*()> chats) {
  chats_source_ = std::move(chats);
  ObserveChats();
}

AuxChatsController* VerticalTabSidebarProfileHeader::Chats() const {
  return chats_source_ ? chats_source_.Run() : nullptr;
}

void VerticalTabSidebarProfileHeader::ObserveChats() {
  // The body, and its chats, are replaced on a profile switch. A new
  // controller can sit at the old one's address, so the weak pointer, not the
  // address, says whose list the subscription is on. Layout calls this, so
  // an unchanged controller must not rebuild the open list.
  auto* chats = Chats();
  if (observing_ && observed_chats_.get() == chats) return;
  observing_ = true;
  observed_chats_ = chats ? chats->GetWeakPtr() : nullptr;
  chats_changed_ = chats ? chats->ObserveChats(base::BindRepeating(
                               &VerticalTabSidebarProfileHeader::ChatsChanged, base::Unretained(this)))
                         : base::CallbackListSubscription();
  ChatsChanged();
}

void VerticalTabSidebarProfileHeader::ChatsChanged() {
  UpdateGlow();
  if (!sessions_open_) return;
  RebuildSessions();
  PreferredSizeChanged();
}

namespace {
std::u16string ActivityText(const Chat& chat) {
  if (chat.activity == "approval" || chat.status == ChatStatus::kAwaitingApproval)
    return l10n_util::GetStringUTF16(IDS_AUX_FOOTER_CHAT_APPROVAL);
  if (chat.activity == "answer" || chat.status == ChatStatus::kAwaitingAnswer)
    return l10n_util::GetStringUTF16(IDS_AUX_FOOTER_CHAT_ANSWER);
  if (chat.activity == "browsing" && !chat.activity_detail.empty())
    return l10n_util::GetStringFUTF16(IDS_AUX_FOOTER_CHAT_BROWSING, chat.activity_detail);
  if (chat.activity == "project" && !chat.activity_detail.empty())
    return l10n_util::GetStringFUTF16(IDS_AUX_FOOTER_CHAT_PROJECT, chat.activity_detail);
  return {};
}

bool Active(const Chat& chat) {
  return chat.status == ChatStatus::kRunning || chat.status == ChatStatus::kAwaitingApproval ||
         chat.status == ChatStatus::kAwaitingAnswer;
}
}  // namespace

void VerticalTabSidebarProfileHeader::RebuildSessions() {
  sessions_->RemoveAllChildViews();
  int count = 0;
  if (auto* chats = Chats()) {
    for (const auto& chat : chats->chats()) {
      if (!Active(chat) || count == kListRows) continue;
      // Its second line says what it is doing.
      Chat shown = chat;
      shown.detail = ActivityText(chat);
      sessions_->AddChildView(chats->MakeRow(shown));
      ++count;
    }
  }
  if (count == 0) {
    auto* empty = sessions_->AddChildView(std::make_unique<views::Label>(
        l10n_util::GetStringUTF16(IDS_AUX_FOOTER_NO_ACTIVE_CHATS)));
    empty->SetSubpixelRenderingEnabled(false);
    empty->SetEnabledColor(ui::kColorLabelForegroundSecondary);
    empty->SetPreferredSize(gfx::Size(0, kListRow));
  }
  list_height_ = std::max(kListRow, sessions_->GetPreferredSize({}).height());
}

bool VerticalTabSidebarProfileHeader::HasActiveChats() const {
  const auto* chats = Chats();
  return chats && std::ranges::any_of(chats->chats(), Active);
}

void VerticalTabSidebarProfileHeader::AgentHoverChanged() {
  UpdateGlow();
  const auto hovered = [](const views::Button* button) {
    return button && (button->GetState() == views::Button::STATE_HOVERED ||
                      button->GetState() == views::Button::STATE_PRESSED);
  };
  if (!hovered(agent_) && !hovered(chats_button_)) {
    peek_.Stop();
    peek_tip_suppression_.reset();
    return;
  }
  if (sessions_open_ || peek_.IsRunning() || !HasActiveChats()) return;
  if (agent_) peek_tip_suppression_.emplace(*agent_);
  peek_.Start(FROM_HERE, kPeekAfter, base::BindOnce([](VerticalTabSidebarProfileHeader* header) {
    if (header->HasActiveChats()) header->SetSessionsOpen(true);
    header->peek_tip_suppression_.reset();
  }, base::Unretained(this)));
}

void VerticalTabSidebarProfileHeader::WatchPointer() {
  gfx::Point point = display::Screen::Get()->GetCursorScreenPoint();
  views::View::ConvertPointFromScreen(this, &point);
  // A row's own menu reaches past the list; the list stays under it.
  if (InChats(point) || views::MenuController::GetActiveInstance()) {
    looks_away_ = 0;
  } else if (++looks_away_ == kLooksAwayToClose) {
    SetSessionsOpen(false);
  }
}

int VerticalTabSidebarProfileHeader::ListHeight() const {
  return list_height_ + 2 * kListPad;
}

void VerticalTabSidebarProfileHeader::SetSessionsOpen(bool open) {
  if (open == sessions_open_) return;
  sessions_open_ = open;
  peek_.Stop();
  peek_tip_suppression_.reset();
  if (open) {
    // Suppress and dismiss all footer ShortcutTips (e.g. "Ask Aux ⌃⌘E") while
    // the card is visible so a tooltip never paints over "No running chats" or
    // the running chats list.
    sessions_tip_suppression_.emplace(*this);
    chats_button_->SetTooltipText(std::u16string());
    chats_button_->GetViewAccessibility().SetIsExpanded();
    looks_away_ = 0;
    pointer_watch_.Start(FROM_HERE, kPointerLook, base::BindRepeating(
        &VerticalTabSidebarProfileHeader::WatchPointer, base::Unretained(this)));
    ObserveChats();
    RebuildSessions();
    sessions_->SetVisible(true);
    AddAccelerator(ui::Accelerator(ui::VKEY_ESCAPE, ui::EF_NONE));
    // A press anywhere closes it; one on a chat closes it once that chat opens.
    outside_press_ = std::make_unique<MouseDownMonitor>(base::BindRepeating(
        [](base::WeakPtr<VerticalTabSidebarProfileHeader> header, gfx::NativeWindow window,
           const gfx::Point& screen) {
          if (!header || !header->GetWidget()) return;
          gfx::Point point = screen;
          views::View::ConvertPointFromScreen(header.get(), &point);
          const bool here = window == header->GetWidget()->GetNativeWindow();
          if (here && header->InChats(point) &&
              !header->sessions_->GetMirroredBounds().Contains(point) &&
              !header->agent_->GetMirroredBounds().Contains(point)) return;
          base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
              FROM_HERE,
              base::BindOnce([](base::WeakPtr<VerticalTabSidebarProfileHeader> header) {
                if (header) header->SetSessionsOpen(false);
              }, header),
              here && header->sessions_->GetMirroredBounds().Contains(point)
                  ? base::Milliseconds(200)
                  : base::TimeDelta());
        },
        weak_.GetWeakPtr()));
    open_.Show();
  } else {
    chats_button_->SetTooltipText(l10n_util::GetStringUTF16(IDS_AUX_FOOTER_ACTIVE_CHATS));
    chats_button_->GetViewAccessibility().SetIsCollapsed();
    RemoveAccelerator(ui::Accelerator(ui::VKEY_ESCAPE, ui::EF_NONE));
    pointer_watch_.Stop();
    outside_press_.reset();
    open_.Hide();
    if (!open_.is_animating()) sessions_tip_suppression_.reset();
  }
}

bool VerticalTabSidebarProfileHeader::AcceleratorPressed(const ui::Accelerator& accelerator) {
  if (accelerator.key_code() != ui::VKEY_ESCAPE || !sessions_open_) return false;
  SetSessionsOpen(false);
  return true;
}

void VerticalTabSidebarProfileHeader::AnimationProgressed(const gfx::Animation* animation) {
  if (animation == &open_) {
    PreferredSizeChanged();
    InvalidateLayout();
  }
  SchedulePaint();
}

void VerticalTabSidebarProfileHeader::AnimationEnded(const gfx::Animation* animation) {
  AnimationProgressed(animation);
  if (animation == &open_ && !sessions_open_) {
    sessions_->RemoveAllChildViews();
    sessions_->SetVisible(false);
    sessions_tip_suppression_.reset();
  }
}

void VerticalTabSidebarProfileHeader::UpdateGlow() {
  bool running = agent_ && agent_->working();
  if (auto* chats = Chats())
    running |= std::ranges::any_of(chats->chats(), [](const Chat& chat) {
      return chat.status == ChatStatus::kRunning;
    });
  running_ = running;
  // The Agent's well lights while a chat runs; its hover is the well's own.
  if (running_)
    glow_.Show();
  else
    glow_.Hide();
  // Lit, it drifts slowly, unless motion is reduced. Nobody sees it drift in
  // a minimised, hidden or covered window, so it waits there.
  if (running_ && seen_.seen() &&
      gfx::Animation::ShouldRenderRichAnimation()) {
    if (!shimmer_.IsRunning())
      // Twelve frames a second: the drift is slow, and every frame is a present
      // of the whole window.
      shimmer_.Start(FROM_HERE, base::Milliseconds(84),
                     base::BindRepeating(&VerticalTabSidebarProfileHeader::Shimmer, base::Unretained(this)));
  } else {
    shimmer_.Stop();
  }
  SchedulePaint();
}

void VerticalTabSidebarProfileHeader::Shimmer() {
  if (!IsDrawn()) return;
  phase_ = std::fmod(phase_ + 0.1f, 40 * std::numbers::pi_v<float>);
  // Only the Agent's well moves (PaintDither's glow and dots), so only it is
  // drawn again: a tick never rasters the row, the open card or its list.
  SchedulePaintInRect(agent_->GetMirroredBounds());
}

void VerticalTabSidebarProfileHeader::Layout(PassKey) {
  // The picture leads, Downloads and the + end the row, and the Agent sits
  // between them.
  if (held_bounds_) {
    if (profile_->parent() == this)
      profile_->SetBoundsRect(held_bounds_->profile);
    if (pager_->parent() == this)
      pager_->SetBoundsRect(held_bounds_->pager);
    downloads_->SetBoundsRect(held_bounds_->search);
    new_menu_->SetBoundsRect(held_bounds_->new_menu);
    LayoutAgent();
    return;
  }
  // The row's center is fixed over the window's edge.
  const gfx::Rect contents = GetContentsBounds();
  const int center_y = RowCenter();
  const bool has_profile = profile_->parent() == this && profile_->GetVisible();
  const gfx::Size profile_size =
      has_profile ? profile_->GetPreferredSize() : gfx::Size();
  if (has_profile)
    profile_->SetBounds(contents.x(), center_y - profile_size.height() / 2,
                        profile_size.width(), profile_size.height());
  // Right to left: the +, then Downloads.
  int trailing = contents.right();
  for (views::View* button : {new_menu_.get(), downloads_.get()}) {
    if (!button->GetVisible())
      continue;
    const gfx::Size size = button->GetPreferredSize();
    if (trailing != contents.right())
      trailing -= kFooterButtonGap;
    trailing -= size.width();
    button->SetBounds(trailing, center_y - size.height() / 2, size.width(),
                      size.height());
  }
  // The pager centers between the picture and the buttons, so no dot sits
  // under a button; balanced on both sides so the dots center on the footer.
  const int side = std::max(profile_size.width(), contents.right() - trailing) + kFooterButtonGap;
  if (pager_->parent() == this && pager_->GetVisible())
    pager_->SetBounds(contents.x() + side,
                      contents.y() + (contents.height() - 24) / 2,
                      std::max(0, contents.width() - 2 * side), 24);
  LayoutAgent();
}

int VerticalTabSidebarProfileHeader::RowCenter() const {
  return height() - kRowLift;
}

float VerticalTabSidebarProfileHeader::Rise() const {
  return gfx::Tween::FloatValueBetween(open_.GetCurrentValue(), kRowHeight, kCardFoot + ListHeight());
}

gfx::RectF VerticalTabSidebarProfileHeader::CardRect() const {
  // Open, a card rises out of the Agent's well and widens over the row.
  const float t = open_.GetCurrentValue();
  if (t <= 0) return gfx::RectF();
  const gfx::RectF well(agent_->GetMirroredBounds());
  const float full = std::max(well.width(), width() - 2.f * (frame_metrics::Gutter() + 2));
  const float w = gfx::Tween::FloatValueBetween(t, well.width(), full);
  const float bottom = gfx::Tween::FloatValueBetween(t, well.y(), height() - kCardFoot);
  const float top = height() - Rise();
  return gfx::RectF(well.CenterPoint().x() - w / 2, top, w, std::max(0.f, bottom - top));
}

SkPath VerticalTabSidebarProfileHeader::ChatsHitPath() const {
  // The ring around the Agent's well and, open, the card with the gap up to it.
  gfx::RectF well(agent_->GetMirroredBounds());
  well.Outset(kHitOutset);
  SkPathBuilder shape;
  shape.addRRect(SkRRect::MakeRectXY(gfx::RectFToSkRect(well), kWellRadius + kHitOutset,
                                     kWellRadius + kHitOutset));
  if (const gfx::RectF card = CardRect(); !card.IsEmpty()) {
    shape.addRect(gfx::RectFToSkRect(
        gfx::RectF(well.x(), card.bottom(), well.width(), std::max(0.f, well.y() - card.bottom()))));
    shape.addPath(gfx::ContinuousRoundRectPath(card, kCardCorner));
  }
  return shape.detach();
}

bool VerticalTabSidebarProfileHeader::InChats(const gfx::Point& point) const {
  return agent_->GetVisible() &&
         ChatsHitPath().contains(point.x(), point.y());
}

void VerticalTabSidebarProfileHeader::LayoutChats() {
  chats_button_->SetBoundsRect(GetLocalBounds());
  chats_button_->SetVisible(agent_->GetVisible());
  if (!agent_->GetVisible() && sessions_open_) SetSessionsOpen(false);
  // The list keeps the open card's width and rises with it; it shows once the
  // card is most of the way open.
  const int inset = frame_metrics::Gutter() + 2 + kListPad;
  const int top = height() - static_cast<int>(Rise());
  sessions_->SetBounds(inset, top + kListPad, std::max(0, width() - 2 * inset), list_height_);
  const double t = open_.GetCurrentValue();
  sessions_->layer()->SetOpacity(std::clamp((t - 0.55) / 0.45, 0.0, 1.0));
}

void VerticalTabSidebarProfileHeader::LayoutAgent() {
  if (agent_->GetVisible()) {
    // Level with the row's other buttons, at the footer's center.
    const gfx::Size size = agent_->GetPreferredSize();
    agent_->SetBounds((width() - size.width()) / 2, RowCenter() - size.height() / 2,
                      size.width(), size.height());
  }
  LayoutChats();
  ObserveChats();
}

void VerticalTabSidebarProfileHeader::OnPaintBackground(gfx::Canvas* canvas) {
  if (!GetWidget() || !agent_->GetVisible()) return;
  // Open, the card over the row: a shade darker than the sidebar.
  if (const gfx::RectF card = CardRect(); !card.IsEmpty()) {
    const bool dark = GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
    cc::PaintFlags fill;
    fill.setAntiAlias(true);
    fill.setColor(SkColorSetA(SK_ColorBLACK, dark ? 0x33 : 0x0f));
    canvas->DrawPath(gfx::ContinuousRoundRectPath(card, kCardCorner), fill);
  }
  PaintDither(canvas);
}

void VerticalTabSidebarProfileHeader::PaintDither(gfx::Canvas* canvas) const {
  const float amount = glow_.GetCurrentValue();
  if (amount <= 0) return;
  const bool dark = GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
  const gfx::RectF well(agent_->GetMirroredBounds());
  gfx::ScopedCanvas scoped(canvas);
  canvas->ClipPath(SkPath::RRect(SkRRect::MakeRectXY(gfx::RectFToSkRect(well), kWellRadius, kWellRadius)),
                   true);
  // A soft glow in the theme's accent, rising from the well's foot under the
  // dots; it breathes gently while a chat works.
  const SkColor accent = GetColorProvider() ? GetColorProvider()->GetColor(ui::kColorAccent) : SK_ColorWHITE;
  {
    const float breathe = 0.85f + 0.15f * std::sin(phase_ * 0.5f);
    const float strength = (dark ? 0.30f : 0.20f) * amount * breathe;
    const SkPoint center = SkPoint::Make(well.CenterPoint().x(), well.bottom());
    const SkColor4f colors[] = {SkColor4f::FromColor(SkColorSetA(accent, static_cast<U8CPU>(std::lround(strength * 255)))),
                                SkColor4f::FromColor(SkColorSetA(accent, static_cast<U8CPU>(std::lround(strength * 0.35f * 255)))),
                                SkColor4f::FromColor(SkColorSetA(accent, 0))};
    const SkScalar stops[] = {0, 0.55f, 1};
    cc::PaintFlags glow;
    glow.setAntiAlias(true);
    glow.setShader(cc::PaintShader::MakeRadialGradient(center, well.height(), colors, stops, 3, SkTileMode::kClamp));
    canvas->DrawRect(well, glow);
  }
  // In device pixels, so every dot is one crisp pixel.
  const float scale = canvas->UndoDeviceScaleFactor();
  const float base = well.bottom() * scale, rise = well.height() * scale;
  const float left = well.x() * scale, right = well.right() * scale;
  SkPathBuilder dots;
  for (int y = static_cast<int>(base - rise) & ~1; y < base; y += kGlowStep) {
    // Densest along the well's foot, fading smoothly out toward its top.
    const float up = (base - y) / rise;
    const float fade = (1 - up) * (1 - up) * (1 - up * 0.35f);
    for (int x = static_cast<int>(left) & ~1; x <= right; x += kGlowStep) {
      // Soft bands flow gently upward out of the foot.
      const float px = x / scale, py = y / scale;
      const float drift = 0.62f + 0.38f * std::sin(px * 0.09f + phase_ * 0.35f) * std::cos(py * 0.22f + phase_);
      const float v = fade * drift * amount;
      const int bx = (x / kGlowStep) & 3, by = (y / kGlowStep) & 3;
      if (v > (kBayer[by][bx] + 0.5f) / 16.f) dots.addRect(SkRect::MakeXYWH(x, y, 1, 1));
    }
  }
  // In the sidebar's ink toward the theme's accent.
  SkColor color = SidebarInk(*this, dark ? SkColorSetA(SK_ColorWHITE, 0x6b) : SkColorSetA(SK_ColorBLACK, 0x4d));
  color = SkColorSetA(color_utils::AlphaBlend(accent, SkColorSetA(color, 0xff), 0.6f), SkColorGetA(color));
  cc::PaintFlags flags;
  flags.setColor(color);
  canvas->DrawPath(dots.detach(), flags);
}

gfx::Size VerticalTabSidebarProfileHeader::CalculatePreferredSize(
    const views::SizeBounds& available_size) const {
  // The footer ends at the window's edge, which the row's center is measured
  // from, and rises the row's height plus its headroom above it.
  return gfx::Size(0, kHeadroom + static_cast<int>(std::ceil(Rise())));
}

BEGIN_METADATA(VerticalTabSidebarProfileHeader)
END_METADATA
}  // namespace aux
