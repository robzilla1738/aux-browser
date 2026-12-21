// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_organization_tree_view.h"
#include <cmath>
#include "chrome/browser/aux/aux_startup_marks.h"
#include "base/i18n/rtl.h"
#include "chrome/browser/ui/views/frame/aux_app_install.h"
#include "chrome/browser/ui/views/frame/aux_app_preview.h"
#include "chrome/browser/ui/views/frame/aux_capsule.h"
#include "chrome/browser/ui/views/frame/aux_meeting_hint.h"
#include "chrome/browser/ui/views/frame/aux_clean_link.h"
#include "chrome/browser/aux/aux_speculation_service.h"
#include "chrome/browser/ui/views/frame/aux_haptics.h"

#include "chrome/browser/ui/views/frame/aux_sidebar_drag_math.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_toast.h"
#include "chrome/browser/ui/views/frame/aux_agent_identity.h"
#include "chrome/browser/ui/views/frame/aux_pointer_window.h"
#include "chrome/browser/ui/views/tabs/hovercard/hover_card_anchor_target.h"
#include "chrome/browser/ui/views/tabs/hovercard/tab_hover_card_controller.h"
#include "chrome/browser/ui/views/tabs/tab_slot_controller.h"
#include "components/tabs/public/tab_interface.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/toasts/api/toast_id.h"
#include "chrome/browser/ui/toasts/toast_controller.h"
#include "chrome/browser/ui/tabs/tab_data.h"
#include <algorithm>
#include <cmath>
#include <limits>
#include <optional>
#include <set>
#include <tuple>
#include <utility>
#include "base/auto_reset.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/i18n/case_conversion.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "base/task/cancelable_task_tracker.h"
#include "base/uuid.h"
#include "base/time/time.h"
#include "cc/paint/paint_flags.h"
#include "chrome/app/vector_icons/vector_icons.h"
#include "chrome/browser/aux/aux_experiments.h"
#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/aux/aux_page_names.h"
#include "chrome/browser/favicon/favicon_service_factory.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/aux_preview/aux_ghost.h"
#include "chrome/browser/ui/browser_commands.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/aux_pinned_tab_entry_identity.h"
#include "chrome/browser/ui/tabs/tab_enums.h"
#include "chrome/browser/ui/tabs/tab_muted_utils.h"
#include "chrome/browser/ui/views/frame/aux_favicon_contrast.h"
#include "chrome/browser/ui/views/frame/aux_favicon_fetch.h"
#include "chrome/browser/ui/views/frame/aux_emoji_picker.h"
#include "chrome/browser/ui/views/frame/aux_folder_box.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_inline_name_field.h"
#include "chrome/browser/ui/views/frame/aux_organization_ui_commands.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_delegate.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_split_commands.h"
#include "components/tabs/public/split_tab_data.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "chrome/browser/ui/views/frame/aux_live_folders.h"
#include "chrome/browser/ui/views/frame/aux_shared_collections.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_contents_view.h"
#include "chrome/browser/ui/views/frame/aux_space_switcher.h"
#include "chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h"
#include "chrome/browser/ui/views/frame/aux_tab_expand_chevron_view.h"
#include "chrome/grit/branded_strings.h"
#include "chrome/grit/generated_resources.h"
#include "components/favicon/content/content_favicon_driver.h"
#include "components/favicon/core/favicon_service.h"
#include "components/favicon_base/favicon_types.h"
#include "components/vector_icons/vector_icons.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/reload_type.h"
#include "content/public/browser/web_contents.h"
#include "content/public/common/url_constants.h"
#include "extensions/common/constants.h"
#include "third_party/skia/include/core/SkPath.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/clipboard/scoped_clipboard_writer.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/views/context_menu_controller.h"
#include "ui/base/window_open_disposition.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider_key.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/scoped_layer_animation_settings.h"
#include "ui/display/screen.h"
#include "ui/events/event.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/views/animation/animation_builder.h"
#include "ui/views/animation/animation_delegate_views.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/text_elider.h"
#include "ui/gfx/geometry/point_conversions.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/rounded_corners_f.h"
#include "ui/gfx/geometry/transform.h"
#include "ui/gfx/image/image_skia_operations.h"
#include "ui/gfx/text_constants.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/animation/ink_drop.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "ui/views/controls/button/image_button.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/focus_ring.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "chrome/browser/ui/views/frame/aux_action_menu.h"
#include "ui/views/controls/menu/menu_types.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/base/l10n/time_format.h"
#include "ui/views/controls/textfield/textfield.h"
#include "ui/views/controls/textfield/textfield_controller.h"
#include "ui/views/controls/throbber.h"
#include "ui/views/event_monitor.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/layout/layout_manager_base.h"
#include "ui/views/style/typography.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/view_utils.h"
#include "ui/views/widget/widget.h"
namespace aux {
namespace {
// A row's link on the clipboard, cleaned as every Copy Link in Aux cleans it, with the same "Link copied" toast.
void CopyLink(BrowserWindowInterface* browser, const GURL& url) {
  if (!url.is_valid()) return;
  ui::ScopedClipboardWriter(ui::ClipboardBuffer::kCopyPaste).WriteText(base::UTF8ToUTF16(CleanLink(url).spec()));
  if (ToastController* toasts = browser ? ToastController::From(browser) : nullptr)
    toasts->MaybeShowToast(ToastParams(ToastId::kLinkCopied));
}
// Use shared icons for the rows. Tab state comes from the native model.
#include "chrome/browser/ui/views/frame/aux_vertical_bookmark_row_icons.inc"
#include "chrome/browser/ui/tabs/aux_new_tab_mark.inc"
#include "chrome/browser/ui/views/frame/aux_ghost_icons.inc"
#include "chrome/browser/ui/views/frame/aux_live_folder_icons.inc"
constexpr uint64_t kEnd = std::numeric_limits<uint64_t>::max();
// A folder opening or closing: the rows below slide by its contents' height,
// its chevron turns and its box follows, all on one curve.
constexpr auto kFolderMotion = AuxFolderBox::kFoldDuration;
constexpr auto kFolderTween = AuxFolderBox::kFoldCurve;
// How long a row takes to fade in or out as it comes or goes.
constexpr base::TimeDelta kRowFade = base::Milliseconds(140);
// Resting this long over a tab row arms a split (Option arms it at once).
constexpr base::TimeDelta kSplitArmDelay = base::Milliseconds(300);
constexpr size_t kMaxNameLength = 256;
// How long rows take to reach their new places as others come and go.
constexpr base::TimeDelta kRowGlide = base::Milliseconds(120);
// When a FAST_OUT_SLOW_IN motion of `duration` has gone `fraction` of its way.
base::TimeDelta TimeAtProgress(double fraction, base::TimeDelta duration) {
  fraction = std::clamp(fraction, 0.0, 1.0);
  double low = 0, high = 1;
  for (int i = 0; i < 20; ++i) {
    const double middle = (low + high) / 2;
    (gfx::Tween::CalculateValue(kFolderTween, middle) < fraction ? low : high) = middle;
  }
  return duration * high;
}
// How long a row hides after its × if the tab turns out to stay (a page that
// asks to stay open, a refused save).
constexpr base::TimeDelta kCloseGrace = base::Milliseconds(1500);
// How far beside the list a dragged row still counts as over it.
constexpr int kDragReach = 24;
// Context menu commands.
enum MenuCommand {
  kRename = 1, kNewFolderInside, kUnload, kPinToggle, kMoveToSpace, kArchive, kUndo,
  kUseSharedUrl, kKeepInSpace, kDissolveFolder, kArchiveFolder,
  kKeepIndependentCopy, kCloseView,
  kBackToPinned = 19, kCopyLink, kDuplicate, kReload, kMute, kAddBookmark, kSplitWithCurrent,
  kAddToFolder, kResetName, kCloseBelow, kCloseOthers, kNewFolderWithTab, kChangeFolderIcon,
  kUndoSplit, kInstallApp, kUninstallApp, kShareFolder, kShareTabs, kCopyShareLink, kStopSharing,
  kStopFollowing, kRefreshLiveFolder, kMarkLiveFolderRead, kEditLiveFolder, kStopLiveFolder,
  kOpenNormally, kOpenFolderSplit,
  kMoveTargetBase = 100, kFolderTargetBase = 1000,
};
bool IsRecovery(std::string_view id) { return id.starts_with("recovery:"); }
bool IsGhostRow(std::string_view id) {
  return AuxOrganizationWindowController::IsGhostRowId(id);
}
// A folder's Share items, as the menu's commands.
int MenuCommandFor(AuxSharedCollections::Command command) {
  using Command = AuxSharedCollections::Command;
  switch (command) {
    case Command::kShare: return kShareFolder;
    case Command::kCopyLink: return kCopyShareLink;
    case Command::kStopSharing: return kStopSharing;
    case Command::kStopFollowing: return kStopFollowing;
  }
}
// Whether `id` is `ancestor` or lies inside it.
bool IsWithin(const organization::Snapshot& snapshot, std::string id, const std::string& ancestor) {
  for (size_t depth = 0; depth <= organization::kMaxDepth && !id.empty(); ++depth) {
    if (id == ancestor) return true;
    const auto found = snapshot.entries.find(id);
    if (found == snapshot.entries.end()) return false;
    id = found->second.parent_id;
  }
  return false;
}
// The sidebar body that scrolls this list.
views::ScrollView* EnclosingScrollView(views::View* view) {
  for (auto* ancestor = view->parent(); ancestor; ancestor = ancestor->parent())
    if (views::IsViewClass<views::ScrollView>(ancestor)) return static_cast<views::ScrollView*>(ancestor);
  return nullptr;
}
// A row's name, edited in place. Return or clicking away keeps it; Escape drops it.
}  // namespace
// A row's name. An Aux page with no title yet, or one saved as its address,
// reads as Aux, never as a chrome-extension:// address.
std::u16string RowTitle(const organization::Entry& entry) {
  const std::string& text = entry.title.empty() ? entry.current_url : entry.title;
  // A title that is only an address names the page instead (aux_page_names.h).
  if (entry.title.empty() || entry.title == entry.current_url ||
      text.starts_with(std::string("chrome-extension://") + kAgentExtensionId)) {
    if (auto name = aux::UntitledPageName(GURL(text))) return *name;
  }
  return base::UTF8ToUTF16(text);
}

class OrganizationTreeRow final : public views::View,
                                  public views::ContextMenuController,
                                  public HoverCardAnchorTarget,
                                  public views::AnimationDelegateViews {
  METADATA_HEADER(OrganizationTreeRow, views::View)
 public:
  // From a row's icon to its title, and between a split row's two icons.
  static constexpr int kIconGap = 8;
  static constexpr int kPairGap = 4;
  // `expanded` is the folder's state as the row first shows it, so its chevron
  // and folder icon start there instead of turning from open to closed.
  OrganizationTreeRow(base::WeakPtr<AuxOrganizationTreeView> owner, std::string id, bool folder,
                      bool expanded)
      : HoverCardAnchorTarget(this), views::AnimationDelegateViews(this), owner_(owner),
        id_(std::move(id)), folder_(folder), ghost_(IsGhostRow(id_)), expanded_(expanded) {
    // The row's menu: a right press, VoiceOver's show-menu action, or the
    // menu key (the tree's own Key handles that one first).
    set_context_menu_controller(this);
    // The row's layer transform only shows it on its way (a glide, a drag's
    // shift): for the pointer, coordinates and visible bounds it stays where
    // it rests, as the list's hover and drop tests take it. A glide's
    // transform reads here as where the motion began until it ends
    // (ThreadedTransformTransition), so taking it in would find the row there.
    SetProperty(views::kLayerTransformIsPresentationKey, true);
    layout_ = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal));
    SetInset(TargetInset());
    indent_.SetTweenType(kFolderTween);
    selection_.SetSlideDuration(base::Milliseconds(100));
    selection_.SetTweenType(gfx::Tween::EASE_OUT);
    layout_->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
    image_ = AddChildView(std::make_unique<views::ImageView>());
    image_->SetImageSize(gfx::Size(16, 16));
    image_->SetCanProcessEventsWithinSubtree(false);
    image_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, kIconGap));
    // Stands in the icon's own slot while the page loads.
    throbber_ = AddChildView(std::make_unique<views::Throbber>(16));
    throbber_->SetColorId(ui::kColorLabelForegroundSecondary);
    throbber_->SetCanProcessEventsWithinSubtree(false);
    throbber_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, kIconGap));
    throbber_->SetVisible(false);
    // A split shows as one row: the second tab's icon sits beside the first,
    // the pair a step closer together than an icon and its title.
    partner_image_ = AddChildView(std::make_unique<views::ImageView>());
    partner_image_->SetImageSize(gfx::Size(16, 16));
    partner_image_->SetCanProcessEventsWithinSubtree(false);
    partner_image_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, kIconGap));
    partner_image_->SetVisible(false);
    label_ = AddChildView(std::make_unique<views::Label>(std::u16string(),
        views::style::CONTEXT_LABEL, views::style::STYLE_PRIMARY));
    label_->SetCanProcessEventsWithinSubtree(false);
    // The row owns its tooltip (and yields it to the hover card); a fading
    // label would otherwise offer its full text as a second one.
    label_->SetHandlesTooltips(false);
    // Align to the UI leading edge (mirrored to physical right in RTL) so
    // Latin webpage titles stay anchored beside their favicon instead of
    // jumping to the far edge of the flex row.
    label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    label_->SetElideBehavior(gfx::FADE_TAIL);
    label_->SetAutoColorReadabilityEnabled(false);
    label_->SetSubpixelRenderingEnabled(false);
    label_->SetBackgroundColor(SK_ColorTRANSPARENT);
    label_->SetFontList(label_->font_list().DeriveWithSizeDelta(2).DeriveWithWeight(
        folder_ ? gfx::Font::Weight::MEDIUM : gfx::Font::Weight::NORMAL));
    layout_->SetFlexForView(label_, 1);
    // The agent is driving this tab.
    working_ = AddChildView(std::make_unique<views::View>());
    working_->SetPreferredSize(gfx::Size(6, 6));
    working_->SetBackground(views::CreateRoundedRectBackground(ui::kColorSysPrimary, 3.f));
    working_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 6, 0, 0));
    working_->SetVisible(false);
    if (folder_) {
      chevron_ = AddChildView(std::make_unique<AuxTabExpandChevronView>(expanded_));
      // A shared or followed folder's link mark, just after its name (Layout).
      collection_mark_ = AddChildView(std::make_unique<views::ImageView>());
      collection_mark_->SetProperty(views::kViewIgnoredByLayoutKey, true);
      collection_mark_->SetCanProcessEventsWithinSubtree(false);
      collection_mark_->SetVisible(false);
      // A live folder's mark (its source, or a failed check) after that.
      live_mark_ = AddChildView(std::make_unique<views::ImageView>());
      live_mark_->SetProperty(views::kViewIgnoredByLayoutKey, true);
      live_mark_->SetCanProcessEventsWithinSubtree(false);
      live_mark_->SetVisible(false);
      chevron_->SetMotion(kFolderMotion, kFolderTween);
    } else {
      // A remote window's newer address for this tab, waiting to be used.
      shared_ = AddChildView(std::make_unique<views::Label>(u"\u2022"));
      shared_->SetAutoColorReadabilityEnabled(false);
      shared_->SetSubpixelRenderingEnabled(false);
      shared_->SetCanProcessEventsWithinSubtree(false);
      shared_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 6, 0, 0));
      shared_->SetVisible(false);
      if (ghost_) {
        ghost_badge_ = AddChildView(std::make_unique<views::ImageView>());
        ghost_badge_->SetImageSize(gfx::Size(14, 14));
        ghost_badge_->SetCanProcessEventsWithinSubtree(false);
        ghost_badge_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 6, 0, 0));
        ghost_badge_->SetVisible(false);
      }
      // Sound: shown while the tab plays or is muted; a click mutes or unmutes.
      audio_ = AddChildView(std::make_unique<views::ImageButton>(base::BindRepeating(
          &OrganizationTreeRow::ToggleMute, base::Unretained(this))));
      audio_->SetImageHorizontalAlignment(views::ImageButton::ALIGN_CENTER);
      audio_->SetImageVerticalAlignment(views::ImageButton::ALIGN_MIDDLE);
      audio_->SetPreferredSize(gfx::Size(20, 20));
      audio_->SetFocusBehavior(FocusBehavior::NEVER);
      audio_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 4, 0, 0));
      views::InstallCircleHighlightPathGenerator(audio_);
      views::InkDrop::Get(audio_)->SetMode(views::InkDropHost::InkDropMode::ON);
      audio_->SetVisible(false);
      // A pinned calendar's next meeting, beside the row's controls: the row
      // keeps its height.
      if (owner_ && owner_->browser_ && owner_->scope_ == AuxOrganizationTreeView::Scope::kPinnedFolders) {
        hint_ = AddChildView(std::make_unique<AuxMeetingHint>(
            *owner_->browser_, base::BindRepeating(&OrganizationTreeRow::HintChanged,
                                                   base::Unretained(this))));
        hint_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 6, 0, 0));
      }
      // Shown only while another tab hovers over this one: dropping splits.
      split_hint_ = AddChildView(std::make_unique<views::ImageView>());
      split_hint_->SetImageSize(gfx::Size(14, 14));
      split_hint_->SetCanProcessEventsWithinSubtree(false);
      split_hint_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 6, 0, 2));
      split_hint_->SetVisible(false);
      close_ = AddChildView(MakeSidebarCloseButton(base::BindRepeating(
          [](base::WeakPtr<AuxOrganizationTreeView> owner, std::string id) {
            if (owner) owner->HideHoverCard();
            // Closing changes the list, so never inside this row's own click.
            base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE,
                base::BindOnce(&AuxOrganizationTreeView::CloseSelection, owner, std::move(id)));
          }, owner_, id_)));
      close_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 4, 0, -2));
      close_->SetVisible(false);
    }
    SetFocusBehavior(FocusBehavior::ACCESSIBLE_ONLY);
    SetNotifyEnterExitOnChild(true);
    // The pointer leaves one row straight onto the next: no gap between them
    // where neither is hovered and the folder box fades out and back.
    ClaimSidebarRowGap(*this);
    // The focus ring keeps to the plates' corner, pill or round, as the style changes.
    InstallAuxHighlightPath(this, &frame_metrics::RowRadius);
    views::FocusRing::Install(this);
    GetViewAccessibility().SetRole(ax::mojom::Role::kTreeItem);
  }
  // Brings the row up to date with its record and its live page, if loaded.
  // On while a running chat holds this page, by that chat's own state; and,
  // the same dot, on a live folder's link not opened yet.
  void UpdateWorking() {
    auto* contents = contents_.get();
    const auto* identity = owner_ && owner_->browser_ ? AuxAgentIdentity::FromBrowser(owner_->browser_.get()) : nullptr;
    working_->SetVisible((contents && identity && identity->WorkingIn(*contents)) || unread_);
  }
  void Update(const organization::Entry& entry, int depth, bool active, bool selected,
              const organization::Entry* partner = nullptr,
              const std::vector<raw_ptr<const organization::Entry>>& more = {}) {
    auto* controller = owner_ && owner_->browser_
        ? AuxOrganizationWindowController::FromBrowser(owner_->browser_.get()) : nullptr;
    const auto shown = controller ? controller->EntryForDisplay(entry) : entry;
    std::u16string title = RowTitle(shown);
    partner_id_.clear();
    more_ids_.clear();
    partner_mark_ = partner_chat_ = partner_internal_ = false;
    if (partner) {
      const auto other = controller ? controller->EntryForDisplay(*partner) : *partner;
      partner_id_ = partner->id;
      title += u"  |  " + RowTitle(other);
      // A third and fourth pane are named after the first two.
      for (const auto& member : more) {
        title += u"  |  " + RowTitle(controller ? controller->EntryForDisplay(*member) : *member);
        more_ids_.push_back(member->id);
      }
      const GURL other_url(other.current_url);
      // The second icon follows the rules the first does: the plain mark for
      // Aux's pages, a glyph in the sidebar's ink for other internal ones.
      partner_mark_ = aux::IsAuxMarkPage(other_url);
      partner_chat_ = aux::IsAuxSingleChatPage(other_url);
      partner_internal_ = other_url.SchemeIs(content::kChromeUIScheme) ||
                          other_url.SchemeIs(extensions::kExtensionScheme);
      UpdatePartnerFavicon(controller ? controller->LoadedContents(partner->id) : nullptr, other_url);
    }
    if (partner_image_->GetVisible() != (partner != nullptr)) {
      partner_image_->SetVisible(partner != nullptr);
      // Whichever shows first, icon or throbber, keeps the pair's spacing.
      const auto first_gap = gfx::Insets::TLBR(0, 0, 0, partner ? kPairGap : kIconGap);
      image_->SetProperty(views::kMarginsKey, first_gap);
      throbber_->SetProperty(views::kMarginsKey, first_gap);
      InvalidateLayout();
    }
    if (!editing_ && label_->GetText() != title) label_->SetText(title);
    manual_title_ = entry.title_mode == organization::TitleMode::kManual;
    if (depth != depth_) {
      depth_ = depth;
      // A slide under way carries on to the new depth (AnimationProgressed).
      if (!indent_.is_animating()) SetInset(TargetInset());
    }
    if (const bool expanded = !(owner_ ? owner_->Collapsed(entry) : entry.collapsed);
        chevron_ && expanded_ != expanded) {
      expanded_ = expanded;
      chevron_->SetExpanded(expanded_);
    }
    const GURL url(shown.current_url);
    const bool url_changed = url != url_;
    url_ = url;
    // Aux's own pages show the plain mark; other internal pages show their
    // glyph in the sidebar foreground instead of Chromium's blue artwork.
    internal_ = !folder_ && (url.SchemeIs(content::kChromeUIScheme) || url.SchemeIs(extensions::kExtensionScheme));
    mark_ = !folder_ && aux::IsAuxMarkPage(url);
    // A chat shows its speech bubble, loaded or not, as a page of Aux's shows the mark.
    chat_ = !folder_ && aux::IsAuxSingleChatPage(url);
    auto* contents = !folder_ && controller
        ? (ghost_ ? (controller->GhostTabForRowId(id_) ? controller->GhostTabForRowId(id_)->GetContents() : nullptr)
                  : controller->LoadedContents(id_))
        : nullptr;
    contents_ = contents ? contents->GetWeakPtr() : nullptr;
    UpdateWorking();
    loading_ = contents && contents->IsLoading() && !contents->IsCrashed();
    crashed_ = contents && contents->IsCrashed();
    muted_ = contents && contents->IsAudioMuted();
    audible_ = contents && contents->IsCurrentlyAudible();
    unloaded_ = !folder_ && !contents && !IsRecovery(id_) && !ghost_;
    UpdateFavicon(contents, url_changed);
    if (hint_) hint_->SetPage(url);
    UpdateSelection(active, selected);
    if (shared_)
      shared_->SetVisible(controller && controller->HasPendingSharedUpdate(entry.id));
    // Web pages show where they are; Aux and browser pages show only their name.
    std::u16string tooltip = gfx::ElideText(
        base::CollapseWhitespace(base::UTF8ToUTF16(shown.title), false),
        label_->font_list(), 256, gfx::ELIDE_TAIL);
    if (!folder_ && url.SchemeIsHTTPOrHTTPS())
      tooltip += u"\n" + base::UTF8ToUTF16(shown.current_url);
    if (shared_ && shared_->GetVisible())
      tooltip = base::UTF8ToUTF16(shown.current_url) + u"\n" +
          l10n_util::GetStringFUTF16(IDS_AUX_SHARED_URL_LINE, base::UTF8ToUTF16(entry.current_url)) +
          u"\n" + l10n_util::GetStringUTF16(IDS_AUX_SHARED_UPDATE_HINT);
    // A live tab shows its hover card instead.
    if (controller && (controller->LiveTabForLogicalId(entry.id) ||
                       (ghost_ && controller->GhostTabForRowId(entry.id))) &&
        !(shared_ && shared_->GetVisible()))
      tooltip.clear();
    // Page events refresh every row; only what changed is redone.
    if (tooltip != tooltip_) { tooltip_ = tooltip; SetTooltipText(tooltip); }
    const std::u16string accessible_title = ghost_
        ? title + u" \u2014 " + l10n_util::GetStringUTF16(IDS_AUX_GHOST_LABEL)
        : title;
    auto accessible = std::make_tuple(accessible_title, depth, active || selected, expanded_);
    if (accessible != accessible_) {
      accessible_ = std::move(accessible);
      auto& accessibility = GetViewAccessibility();
      accessibility.SetName(accessible_title);
      accessibility.SetHierarchicalLevel(depth + 1);
      accessibility.SetIsSelected(active || selected);
      if (folder_) { if (expanded_) accessibility.SetIsExpanded(); else accessibility.SetIsCollapsed(); }
    }
    UpdateLiveState();
    if (!GetWidget()) return;
    // Colors follow these and the theme; a theme change calls OnThemeChanged
    // itself. The icon follows the favicons and its ink.
    auto look = std::make_tuple(unloaded_, muted_, audio_ != nullptr && audio_->GetVisible());
    if (folder_) folder_icon_ = entry.icon;
    auto icon = std::make_tuple(crashed_, mark_, internal_, folder_, partner_image_->GetVisible(),
                                favicon_, partner_favicon_, folder_icon_, expanded_,
                                partner_mark_, partner_internal_, chat_, partner_chat_);
    if (look != look_) {
      look_ = look; icon_ = icon;
      OnThemeChanged();
    } else if (icon != icon_) {
      icon_ = icon;
      UpdateIcon();
    }
  }
  // Shared Collections: whether the folder is shared or follows a shared one.
  void SetCollectionMark(AuxSharedCollections::Mark mark) {
    if (!collection_mark_ || mark == collection_mark_state_) return;
    collection_mark_state_ = mark;
    if (mark != AuxSharedCollections::Mark::kNone)
      collection_mark_->GetViewAccessibility().SetName(l10n_util::GetStringUTF16(
          mark == AuxSharedCollections::Mark::kShared ? IDS_AUX_COLLECTION_SHARED
                                                      : IDS_AUX_COLLECTION_FOLLOWING));
    UpdateDescription();
    UpdateCollectionMark();
  }
  // Live folders: a live folder's mark after its name, its source's glyph or,
  // when the last check failed, the alert; and the Space's dot on a link not
  // opened yet, or on a closed live folder that holds one.
  void SetLive(const AuxLiveFolders::Mark* mark, bool unread) {
    const LiveGlyph glyph = !mark ? LiveGlyph::kNone
        : mark->state == AuxLiveFolders::State::kError ? LiveGlyph::kError
        : mark->kind == AuxLiveFolders::Kind::kGitHub  ? LiveGlyph::kGitHub
                                                       : LiveGlyph::kFeed;
    // Said without the time, so it never goes stale: the tooltip has that.
    std::u16string live;
    if (mark) {
      live = l10n_util::GetStringUTF16(IDS_AUX_LIVE_FOLDER_MARK);
      if (mark->state == AuxLiveFolders::State::kError)
        live += u", " + AuxLiveFolders::StatusText(*mark);
      if (mark->unread > 0)
        live += u", " + l10n_util::GetPluralStringFUTF16(IDS_AUX_LIVE_FOLDER_UNREAD_COUNT, mark->unread);
    } else if (unread && !folder_) {
      live = l10n_util::GetStringUTF16(IDS_AUX_LIVE_FOLDER_ITEM_UNREAD);
    }
    if (unread != unread_) {
      unread_ = unread;
      UpdateWorking();
    }
    if (live != live_description_) {
      live_description_ = std::move(live);
      UpdateDescription();
      if (live_mark_ && mark)
        live_mark_->GetViewAccessibility().SetName(glyph == LiveGlyph::kError
            ? AuxLiveFolders::StatusText(*mark) : l10n_util::GetStringUTF16(IDS_AUX_LIVE_FOLDER_MARK));
    }
    if (glyph == live_glyph_) return;
    live_glyph_ = glyph;
    UpdateCollectionMark();
  }
  // What the row's marks say, together. A pinned calendar's meeting hint
  // speaks for its own row (HintChanged).
  void UpdateDescription() {
    if (hint_) return;
    std::vector<std::u16string> parts;
    if (collection_mark_state_ != AuxSharedCollections::Mark::kNone)
      parts.push_back(l10n_util::GetStringUTF16(
          collection_mark_state_ == AuxSharedCollections::Mark::kShared
              ? IDS_AUX_COLLECTION_SHARED : IDS_AUX_COLLECTION_FOLLOWING));
    if (!live_description_.empty()) parts.push_back(live_description_);
    if (parts.empty())
      GetViewAccessibility().RemoveDescription();
    else
      GetViewAccessibility().SetDescription(base::JoinString(parts, u", "));
  }
  // The mark follows its state, the theme, and an edit of the name hiding it.
  void UpdateCollectionMark() {
    if (!collection_mark_) return;
    const bool shown = collection_mark_state_ != AuxSharedCollections::Mark::kNone && !editing_;
    if (shown && GetWidget()) {
      const bool dark = GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
      collection_mark_->SetImage(ui::ImageModel::FromVectorIcon(
          vector_icons::kLinkIcon, ThemeForeground(dark ? 0x8cfafafa : 0x8c0a0a0a),
          CollectionMarkSize()));
    }
    if (collection_mark_->GetVisible() != shown) {
      collection_mark_->SetVisible(shown);
      InvalidateLayout();
    }
    UpdateLiveMark();
  }
  // In the same quiet ink as the link mark, the alert too: the tooltip says why.
  void UpdateLiveMark() {
    if (!live_mark_) return;
    const bool shown = live_glyph_ != LiveGlyph::kNone && !editing_;
    if (shown && GetWidget()) {
      const bool dark = GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
      live_mark_->SetImage(ui::ImageModel::FromVectorIcon(
          live_glyph_ == LiveGlyph::kError    ? kLiveErrorIcon
          : live_glyph_ == LiveGlyph::kGitHub ? kLiveGitHubIcon
                                              : kLiveFeedIcon,
          ThemeForeground(dark ? 0x8cfafafa : 0x8c0a0a0a), CollectionMarkSize()));
    }
    if (live_mark_->GetVisible() != shown) {
      live_mark_->SetVisible(shown);
      InvalidateLayout();
    }
  }
  // The glyph is as tall as the name's letters.
  int CollectionMarkSize() const { return label_->font_list().GetFontSize(); }
  // The name ends where its text does, and the marks follow it, the link's
  // then the live folder's; a name too long for all fades before them. The
  // row's own layout is unchanged.
  void Layout(PassKey) override {
    LayoutSuperclass<views::View>(this);
    std::vector<views::ImageView*> marks;
    for (views::ImageView* mark : {collection_mark_.get(), live_mark_.get()})
      if (mark && mark->GetVisible()) marks.push_back(mark);
    if (marks.empty()) return;
    constexpr int kMarkGap = 6;
    const int size = CollectionMarkSize();
    const int text = std::clamp(label_->width() - static_cast<int>(marks.size()) * (kMarkGap + size),
                                0, label_->GetPreferredSize().width());
    label_->SetSize(gfx::Size(text, label_->height()));
    int x = label_->x() + text;
    for (views::ImageView* mark : marks) {
      x += kMarkGap;
      mark->SetBounds(x, label_->bounds().CenterPoint().y() - size / 2, size, size);
      x += size;
    }
  }
  // The fast path and a full projection refresh can both see the same
  // transition. Start it only once and reverse from the current opacity
  // when the next click lands before the previous one finishes.
  void UpdateSelection(bool active, bool selected) {
    if (active_ == active && selected_ == selected) return;
    const bool was_selected = active_ || selected_;
    active_ = active;
    selected_ = selected;
    const bool raised = active_ || selected_;
    if (raised != was_selected) {
      if (bounds().IsEmpty() || !IsDrawn() ||
          !gfx::Animation::ShouldRenderRichAnimation() ||
          gfx::Animation::PrefersReducedMotion()) {
        selection_.Reset(raised ? 1 : 0);
      } else if (raised) {
        selection_.Show();
      } else {
        selection_.Hide();
      }
    }
    // Avoid recreating favicon, close and audio images on every tab switch.
    if (GetWidget()) {
      UpdateLabelColor();
      if (ghost_badge_) UpdateIcon();
    }
    SchedulePaint();
  }
  void SetSelectionState(bool active, bool selected) {
    UpdateSelection(active, selected);
    const bool is_selected = active_ || selected_;
    if (std::get<2>(accessible_) != is_selected) {
      std::get<2>(accessible_) = is_selected;
      GetViewAccessibility().SetIsSelected(is_selected);
    }
  }
  bool active() const { return active_; }
  bool folder() const { return folder_; }
  bool pressed() const { return pressed_; }
  bool editing() const { return editing_; }
  bool awaiting_card() const { return awaiting_card_; }
  int depth() const { return depth_; }
  size_t logical_index() const { return logical_index_; }
  void set_logical_index(size_t index) { logical_index_ = index; }
  void SetInset(int inset) {
    if (inset == inset_) return;
    inset_ = inset;
    layout_->set_inside_border_insets(
        gfx::Insets::TLBR(6, inset, 6, aux::frame_metrics::RowTextInset() +
                                      (inset > aux::frame_metrics::RowTextInset() ? kFolderTabInset : 0)));
    InvalidateLayout();
  }
  // Where the row's icon starts: its depth's indent, or partway along a slide.
  int shown_inset() const { return inset_; }
  int TargetInset() const { return aux::frame_metrics::RowTextInset() + depth_ * 16; }
  // Moves the row's contents from `from` to its depth's indent, as it goes into
  // or out of a folder, on the curve its glide takes.
  void SlideIndent(int from, base::TimeDelta duration) {
    if (from == TargetInset() || !gfx::Animation::ShouldRenderRichAnimation() ||
        gfx::Animation::PrefersReducedMotion()) {
      indent_.Reset(1);
      SetInset(TargetInset());
      return;
    }
    indent_from_ = from;
    SetInset(from);
    indent_.SetSlideDuration(duration);
    indent_.Reset(0);
    indent_.Show();
  }
  // views::AnimationDelegateViews:
  void AnimationProgressed(const gfx::Animation* animation) override {
    if (animation == &selection_) return SchedulePaint();
    SetInset(gfx::Tween::IntValueBetween(animation->GetCurrentValue(), indent_from_, TargetInset()));
  }
  void AnimationEnded(const gfx::Animation* animation) override {
    if (animation == &selection_) return SchedulePaint();
    SetInset(TargetInset());
  }
  bool manual_title() const { return manual_title_; }
  bool audible() const { return audible_ || muted_; }
  bool muted() const { return muted_; }
  const std::string& id() const { return id_; }
  // The other tab when this row stands for a split.
  const std::string& partner_id() const { return partner_id_; }
  // Whether this row shows logical tab `id`: its own, or a pane of its split.
  bool Shows(const std::string& id) const {
    return id == id_ || id == partner_id_ || std::ranges::contains(more_ids_, id);
  }
  // Takes up its tabs' live pages again (title, loading, icon), keeping its
  // place, depth and selection. False when one of its records is gone.
  bool UpdatePage(const organization::Snapshot& snapshot) {
    const auto entry = snapshot.entries.find(id_);
    if (entry == snapshot.entries.end()) return false;
    const organization::Entry* partner = nullptr;
    if (!partner_id_.empty()) {
      const auto found = snapshot.entries.find(partner_id_);
      if (found == snapshot.entries.end()) return false;
      partner = &found->second;
    }
    std::vector<raw_ptr<const organization::Entry>> more;
    for (const auto& id : more_ids_) {
      const auto found = snapshot.entries.find(id);
      if (found == snapshot.entries.end()) return false;
      more.push_back(&found->second);
    }
    Update(entry->second, depth_, active_, selected_, partner, more);
    return true;
  }
  const GURL& url() const { return url_; }
  std::u16string title() const { return std::u16string(label_->GetText()); }
  ui::ImageModel image() const { return image_->GetImageModel(); }
  void BeginEditing(base::OnceCallback<void(std::optional<std::u16string>)> done) {
    if (editor_) return;
    auto field = std::make_unique<InlineNameField>(base::BindOnce(
        [](base::WeakPtr<OrganizationTreeRow> row,
           base::OnceCallback<void(std::optional<std::u16string>)> done,
           std::optional<std::u16string> name) {
          if (row) row->EndEditing();
          std::move(done).Run(std::move(name));
        }, weak_.GetWeakPtr(), std::move(done)));
    field->SetText(label_->GetText());
    field->SetFontList(label_->font_list());
    field->SetTextColorId(ui::kColorLabelForeground);
    field->SetBackgroundEnabled(false);
    field->SetBorder(nullptr);
    field->GetViewAccessibility().SetName(std::u16string(label_->GetText()));
    editor_ = AddChildViewAt(std::move(field), *GetIndexOf(label_));
    layout_->SetFlexForView(editor_, 1);
    label_->SetVisible(false);
    if (close_) close_->SetVisible(false);
    editing_ = true; SchedulePaint();
    UpdateCollectionMark();
    editor_->RequestFocus();
    editor_->SelectAll(false);
  }
  // One 32px row, as Bookmarks and New Tab.
  gfx::Size CalculatePreferredSize(const views::SizeBounds& available) const override {
    auto size = views::View::CalculatePreferredSize(available);
    size.set_height(aux::frame_metrics::RowHeight());
    return size;
  }
  void MarkDrop(bool value, AuxOrganizationTreeView::DropEdge edge = AuxOrganizationTreeView::DropEdge::kNone) {
    if (drop_ == value && drop_edge_ == edge) return;
    drop_ = value; drop_edge_ = edge;
    if (split_hint_) split_hint_->SetVisible(drop_ && drop_edge_ != AuxOrganizationTreeView::DropEdge::kNone);
    SchedulePaint();
  }
  // Where the row shows, drag offset included, and partway along a glide:
  // a change mid-glide goes on from there rather than from where it's headed.
  int shown_top() const { return y() + std::lround(shown_offset()); }
  // How far from its place the row shows (shown_top): its drag offset and
  // where the list's motion has it now (Present).
  float shown_offset() const { return drag_shift_ + settle_offset_; }
  // Where the row shows, leaving out a settle-in as it first appears, so the
  // folder box above it doesn't dip while it fades in.
  int glide_top() const {
    return settle_ && settle_->opacity < 1 ? y() + drag_shift_ : shown_top();
  }
  // The part of the row in sight were it `offset` from its place, in its own
  // coordinates there.
  gfx::Rect VisibleBoundsAt(int offset) const {
    if (!parent()) return gfx::Rect();
    const gfx::Vector2d shift(0, offset);
    gfx::Rect shown = GetMirroredBounds() + shift;
    shown.Intersect(parent()->GetVisibleBounds());
    if (shown.IsEmpty()) return gfx::Rect();
    return shown - GetMirroredPosition().OffsetFromOrigin() - shift;
  }
  // Puts the row on the list's motion (AuxOrganizationTreeView::motion_): from
  // `offset` off its place and `opacity` seen, `delay` in, over `duration`.
  void Settle(float offset, float opacity, base::TimeDelta delay, base::TimeDelta duration) {
    if (!offset && opacity >= 1 && !settle_) return;
    if (!layer()) { SetPaintToLayer(); layer()->SetFillsBoundsOpaquely(false); }
    layer()->GetAnimator()->StopAnimating();
    settle_ = Settling{offset, opacity, delay, duration};
  }
  bool settling() const { return settle_.has_value(); }
  // Shows the row `elapsed` into the list's motion. Stepped on the main thread
  // with the list's height and its folder box, so all of them agree each frame.
  void Present(base::TimeDelta elapsed) {
    if (!settle_) return;
    const double done = settle_->duration.is_positive()
        ? std::clamp((elapsed - settle_->delay) / settle_->duration, 0.0, 1.0) : 1.0;
    settle_offset_ = settle_->offset * (1 - gfx::Tween::CalculateValue(kFolderTween, done));
    gfx::Transform transform;
    transform.Translate(0, drag_shift_ + settle_offset_);
    SetTransform(transform);
    if (settle_->opacity < 1)
      layer()->SetOpacity(settle_->opacity + (1 - settle_->opacity) *
                          gfx::Tween::CalculateValue(gfx::Tween::EASE_OUT, done));
  }
  // The list's motion has ended: the row rests at its place.
  void EndSettle() {
    if (!StopSettle()) return;
    if (!owner_ || !owner_->drag_) return ClearDrag();
    gfx::Transform transform;
    transform.Translate(0, drag_shift_);
    SetTransform(transform);
  }
  // Ends the row's part in the list's motion; true if it had one.
  bool StopSettle() {
    if (!settle_) return false;
    if (settle_->opacity < 1 && layer()) layer()->SetOpacity(1.f);
    settle_.reset();
    settle_offset_ = 0;
    return true;
  }
  // The opacity a motion takes the row on from. A row unseen until its card
  // lands (AwaitCard) stays unseen.
  float SettleOpacity() const { return layer() && !awaiting_card_ ? layer()->opacity() : 1.f; }
  // Keep the outgoing pixels in the sidebar while its live list closes the gap.
  // The row leaves model, input, and accessibility immediately. It fades
  // within `duration`, from `delay`.
  void FadeOut(views::View& sidebar, base::TimeDelta delay = base::TimeDelta(),
               base::TimeDelta duration = kRowGlide) {
    // A motion under way stops where it has reached: until it ends, a layer's
    // transform and opacity read as where the motion began
    // (ThreadedTransformTransition), so the row would leave from there, and the
    // motion would carry it on from its new place, twice the distance. Aborted,
    // the layer holds what it reached.
    if (layer()) layer()->GetAnimator()->AbortAllAnimations();
    const int offset = layer() ? std::lround(layer()->transform().To2dTranslation().y()) : 0;
    // Its place in the sidebar (the layer's transform is presentation only),
    // and where it shows from there, clipped as the list clipped it.
    gfx::RectF rest(GetLocalBounds());
    ConvertRectToTarget(this, &sidebar, &rest);
    const gfx::Rect bounds(gfx::ToRoundedPoint(rest.origin()) + gfx::Vector2d(0, offset), size());
    const gfx::Rect clip = VisibleBoundsAt(offset);
    auto owned = parent()->RemoveChildViewT(this);
    owner_.reset();
    SetCanProcessEventsWithinSubtree(false);
    SetFocusBehavior(FocusBehavior::NEVER);
    for (const auto& child : children()) child->SetFocusBehavior(FocusBehavior::NEVER);
    GetViewAccessibility().SetIsLeaf(true);
    GetViewAccessibility().SetIsIgnored(true);
    SetProperty(views::kViewIgnoredByLayoutKey, true);
    sidebar.AddChildView(std::move(owned));
    // Its place carries the offset it showed at.
    SetTransform(gfx::Transform());
    SetBoundsRect(bounds);
    SetPaintToLayer();
    layer()->SetFillsBoundsOpaquely(false);
    layer()->SetClipRect(clip);
    views::AnimationBuilder()
        .SetPreemptionStrategy(ui::LayerAnimator::IMMEDIATELY_ANIMATE_TO_NEW_TARGET)
        .Once()
        .Offset(delay)
        .SetDuration(duration)
        .SetOpacity(layer(), 0.f, gfx::Tween::EASE_OUT);
    removal_.Start(FROM_HERE, delay + duration, base::BindOnce([](OrganizationTreeRow* row) {
      row->parent()->RemoveChildViewT(row);
    }, base::Unretained(this)));
  }
  void SetHovered(bool hovered) {
    if (hovered_ == hovered) return;
    if (owner_) owner_->RowHoverChanged(id_, hovered);
    hovered_ = hovered;
    UpdateHoverControls();
    SchedulePaint();
  }
  // Drag presentation: rows ride their own layers so neighbours can glide
  // aside while the dragged row follows the pointer above them.
  void SetDragShift(int dy, bool animate, base::TimeDelta duration = base::Milliseconds(160)) {
    if (!layer()) { SetPaintToLayer(); layer()->SetFillsBoundsOpaquely(false); }
    // A drag takes the row over from the list's motion, from where it shows.
    const bool settled = StopSettle();
    if (dy == drag_shift_ && !settled) return;
    drag_shift_ = dy;
    gfx::Transform transform; transform.Translate(0, dy);
    std::optional<ui::ScopedLayerAnimationSettings> settings;
    if (animate && gfx::Animation::ShouldRenderRichAnimation() && !gfx::Animation::PrefersReducedMotion()) {
      settings.emplace(layer()->GetAnimator());
      settings->SetTransitionDuration(duration);
      settings->SetTweenType(gfx::Tween::FAST_OUT_SLOW_IN);
      settings->SetPreemptionStrategy(ui::LayerAnimator::IMMEDIATELY_ANIMATE_TO_NEW_TARGET);
    } else {
      layer()->GetAnimator()->StopAnimating();
    }
    SetTransform(transform);
  }
  // Over a split target the dragged row returns to its place, faded, so the
  // target row, lit with its split glyph, shows where the tab goes.
  void Lift(bool merging) {
    if (!layer()) return;
    if (!lifted_) {
      lifted_ = true;
      if (owner_) owner_->rows_->SetRaised(this);
      if (close_) close_->SetVisible(false);
      // A frosted card: the rows it passes over blur instead of showing through.
      layer()->SetRoundedCornerRadius(gfx::RoundedCornersF(Corner()));
      layer()->SetBackgroundBlur(24);
      SchedulePaint();
    }
    const float opacity = merging ? 0.4f : 1.f;
    if (layer()->GetTargetOpacity() == opacity) return;
    std::optional<ui::ScopedLayerAnimationSettings> settings;
    if (gfx::Animation::ShouldRenderRichAnimation() && !gfx::Animation::PrefersReducedMotion()) {
      settings.emplace(layer()->GetAnimator());
      settings->SetTransitionDuration(base::Milliseconds(120));
      settings->SetPreemptionStrategy(ui::LayerAnimator::IMMEDIATELY_ANIMATE_TO_NEW_TARGET);
    }
    layer()->SetOpacity(opacity);
  }
  // The row's card carries it across the sidebar (OutsideDropTarget::CarryRow):
  // its own place in the list is empty, or shows it faded while it would split
  // with the tab under the pointer.
  void Ghost(float opacity, int dy) {
    // Gives the row its layer; fading out, it stays where it was.
    SetDragShift(opacity > 0 ? dy : drag_shift_, false);
    if (close_) close_->SetVisible(false);
    if (layer()->GetTargetOpacity() == opacity) return;
    std::optional<ui::ScopedLayerAnimationSettings> settings;
    if (gfx::Animation::ShouldRenderRichAnimation() && !gfx::Animation::PrefersReducedMotion()) {
      settings.emplace(layer()->GetAnimator());
      settings->SetTransitionDuration(base::Milliseconds(120));
      settings->SetPreemptionStrategy(ui::LayerAnimator::IMMEDIATELY_ANIMATE_TO_NEW_TARGET);
    }
    layer()->SetOpacity(opacity);
  }
  // Stays unseen, `dy` from its place, until its card has landed on it
  // (Reveal). A card that never arrives doesn't keep it hidden.
  void AwaitCard(int dy) {
    SetDragShift(dy, false);
    // Now, whatever fade was under way.
    layer()->GetAnimator()->StopAnimating();
    layer()->SetOpacity(0.f);
    awaiting_card_ = true;
    reveal_.Start(FROM_HERE, base::Milliseconds(500),
                  base::BindOnce(&OrganizationTreeRow::Reveal, base::Unretained(this)));
  }
  void Reveal() {
    reveal_.Stop();
    if (!std::exchange(awaiting_card_, false) || !layer()) return;
    layer()->SetOpacity(1.f);
    // Rows holding a drop's arrangement, or about to be laid out again, keep
    // their offsets until that lands.
    if (owner_ && !owner_->drag_ && !owner_->external_drop_ &&
        !owner_->holding_drop_ && !owner_->refresh_queued_) {
      ClearDrag();
    }
  }
  void ClearDrag() {
    if (!layer() || settle_) return;
    if (awaiting_card_) {
      // Unseen until its card lands, it only takes its place, unless the rows
      // are holding a drop's arrangement.
      if (!owner_ || (!owner_->external_drop_ && !owner_->holding_drop_)) {
        SetDragShift(0, false);
      }
      return;
    }
    layer()->GetAnimator()->StopAnimating();
    if (std::exchange(lifted_, false) && owner_) owner_->rows_->SetRaised(nullptr);
    drag_shift_ = 0;
    SetTransform(gfx::Transform()); DestroyLayer();
    UpdateHoverControls();
  }
  bool OnMousePressed(const ui::MouseEvent& event) override {
    if (!owner_) return false;
    gfx::Point point = event.location(); ConvertPointToScreen(this, &point);
    // The right press alone opens the menu, through the context menu
    // controller, once this returns.
    if (event.IsRightMouseButton()) return true;
    // Middle-click closes, as it does for pins and bookmarks.
    if (event.IsOnlyMiddleMouseButton()) return !folder_;
    if (!event.IsOnlyLeftMouseButton() || editing_) return false;
    if (!folder_ && !IsRecovery(id_) && !ghost_ && (event.IsCommandDown() || event.IsShiftDown())) {
      const auto owner = owner_; const auto id = id_;
      owner->CancelDrag();
      // A selection click is never half of a double-click: two quick
      // Cmd-clicks add the tab and take it back out, they don't rename it.
      owner->last_press_id_.clear();
      auto* controller = owner->browser_ ? AuxOrganizationWindowController::FromBrowser(owner->browser_.get()) : nullptr;
      const bool selected = controller && controller->SelectLoadedLogicalTab(
          id, event.IsCommandDown(), event.IsShiftDown(), owner->visible_);
      if (owner) owner->Status(selected ? u"" : l10n_util::GetStringUTF16(IDS_AUX_ORG_SELECT_HINT));
      // Modifier selection is completed on press; release must not collapse it
      // through ordinary activation or start a logical organization drag.
      return true;
    }
    if (owner_->SecondPress(id_, event) && !IsRecovery(id_) && !ghost_) {
      // Double-click renames in place.
      owner_->CancelDrag();
      // The first click opened or closed the folder; the second puts it back.
      if (folder_) owner_->ToggleFolder(id_);
      owner_->BeginInlineRename(id_);
      return true;
    }
    pressed_ = true; SchedulePaint();
    const auto owner = owner_; const auto id = id_;
    owner->HideHoverCard();
    auto previous = owner->window_->SelectedLogicalTabId();
    // A tab opens on mouse down and the page keeps focus.
    if (!folder_) owner->Activate(id);
    if (owner) owner->BeginDrag(id, point, std::move(previous));
    return true;
  }
  bool OnMouseDragged(const ui::MouseEvent& event) override {
    if (!pressed_ || !owner_) return false;
    gfx::Point point = event.location(); ConvertPointToScreen(this, &point);
    owner_->ContinueDrag(point, event.IsAltDown()); return true;
  }
  void OnMouseReleased(const ui::MouseEvent& event) override {
    if (event.IsOnlyMiddleMouseButton()) {
      if (!folder_ && owner_ && HitTestPoint(event.location()))
        base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE,
            base::BindOnce(&AuxOrganizationTreeView::CloseSelection, owner_, id_));
      return;
    }
    if (!pressed_ || !owner_) return;
    pressed_ = false; SchedulePaint();
    const bool dragged = owner_->drag_ && owner_->drag_->moved;
    const auto owner = owner_; const auto id = id_;
    owner->FinishDrag();
    if (owner && folder_ && !dragged && HitTestPoint(event.location())) owner->ToggleFolder(id);
  }
  void OnMouseCaptureLost() override { pressed_ = false; if (owner_) owner_->CancelDrag(); SchedulePaint(); }
  // Its live tab's hover card says everything the tooltip would, so the
  // tooltip goes once a card shows (the tab may have gone live after Update).
  void YieldTooltipToHoverCard() { card_shown_ = !(shared_ && shared_->GetVisible()); }
  std::u16string GetRenderedTooltipText(const gfx::Point& point) const override {
    if (card_shown_) return std::u16string();
    std::u16string tooltip = views::View::GetRenderedTooltipText(point);
    // A live folder says how it is doing as of now: "Updated 3 minutes ago".
    const auto* live = live_glyph_ != LiveGlyph::kNone && owner_ && owner_->browser_
        ? AuxLiveFolders::For(owner_->browser_->GetProfile()) : nullptr;
    if (const auto* mark = live ? live->FolderMark(id_) : nullptr) {
      tooltip += u"\n" + AuxLiveFolders::StatusText(*mark);
      if (mark->unread > 0)
        tooltip += u"\n" + l10n_util::GetPluralStringFUTF16(IDS_AUX_LIVE_FOLDER_UNREAD_COUNT, mark->unread);
    }
    return tooltip;
  }
  void OnMouseEntered(const ui::MouseEvent&) override {
    SetHovered(true);
    if (owner_) owner_->ShowHoverCard(*this);
    if (owner_ && owner_->browser_ && !folder_ && !ghost_ && !internal_ &&
        !chat_ && unloaded_ && url_.is_valid()) {
      AuxSpeculationService::OnSidebarHoverEnter(owner_->browser_.get(),
                                                 url_);
    }
  }
  void OnMouseExited(const ui::MouseEvent&) override {
    SetHovered(false);
    card_shown_ = false;
    if (owner_) owner_->HideHoverCard();
    if (owner_ && owner_->browser_ && !folder_ && !ghost_ && url_.is_valid()) {
      AuxSpeculationService::OnSidebarHoverExit(owner_->browser_.get(),
                                                url_);
    }
  }
  // HoverCardAnchorTarget:
  bool NeedsToShowThumbnail() const override { return true; }
  bool IsValidHoverCardTarget() const override {
    return owner_ && !folder_ && !pressed_ && !editing_ && !owner_->drag_ && GetWidget();
  }
  views::BubbleAnchor GetAnchor() override { return views::BubbleAnchor(this); }
  views::BubbleBorder::Arrow GetAnchorPosition() const override {
    return views::BubbleBorder::LEFT_TOP;
  }
  void SetHoverCardTab(tabs::TabInterface& tab) {
    SetHoverCardDataFrom(tabs::TabData::FromTabInterface(&tab));
  }
  // While renaming, the field's unhandled keys (every printable one on Mac,
  // which inserts text only when the key comes back unhandled) must not reach
  // the tree's type-to-find and Space toggle.
  bool OnKeyPressed(const ui::KeyEvent& event) override {
    return owner_ && !editing_ && owner_->Key(id_, event);
  }
  // views::ContextMenuController:
  void ShowContextMenuForViewImpl(views::View*, const gfx::Point& point,
                                  ui::mojom::MenuSourceType source) override {
    if (owner_ && !editing_) owner_->ContextMenu(id_, point, {}, {}, source);
  }
  void OnFocus() override {
    views::View::OnFocus();
    if (owner_) owner_->tab_stop_ = id_;
    SchedulePaint();
  }
  void UpdateLabelColor() {
    const bool dark = GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
    SkColor text = ThemeForeground((active_ || selected_) ? (dark ? 0xfffafafa : 0xff0a0a0a) : (dark ? 0xa6fafafa : 0xb80a0a0a));
    // Dim unloaded tabs slightly.
    if (unloaded_ && !active_ && !selected_) text = SkColorSetA(text, SkColorGetA(text) * 3 / 4);
    label_->SetEnabledColor(text);
  }
  void OnThemeChanged() override {
    views::View::OnThemeChanged(); if (!GetWidget()) return;
    const bool dark = GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
    UpdateLabelColor();
    UpdateIcon();
    UpdateCollectionMark();
    if (shared_) shared_->SetEnabledColor(GetColorProvider()->GetColor(ui::kColorAccent));
    if (split_hint_) split_hint_->SetImage(ui::ImageModel::FromVectorIcon(
        kSplitSceneIcon, ThemeForeground(dark ? 0xe6fafafa : 0xd90a0a0a), 14));
    const SkColor control = ThemeForeground(dark ? 0xb3fafafa : 0xa60a0a0a);
    if (close_) ThemeSidebarCloseButton(*close_, *this);
    if (audio_) {
      audio_->SetImageModel(views::Button::STATE_NORMAL, ui::ImageModel::FromVectorIcon(
          muted_ ? vector_icons::kVolumeOffIcon : vector_icons::kVolumeUpIcon, control, 14));
      views::InkDrop::Get(audio_)->SetBaseColor(ThemeForeground(dark ? 0xfffafafa : 0xff0a0a0a));
    }
  }
  void UpdateIcon() {
    if (!GetWidget()) return;
    const bool dark = GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
    const SkColor glyph = ThemeForeground(dark ? 0xffe6e6e6 : 0xff262626);
    if (crashed_) {
      image_->SetImage(ui::ImageModel::FromVectorIcon(kSadTabIcon, glyph, 16));
    } else if (mark_) {
      image_->SetImage(ui::ImageModel::FromVectorIcon(kAuxNewTabMarkIcon, glyph, 16));
    } else if (chat_) {
      image_->SetImage(ui::ImageModel::FromVectorIcon(kAuxChatBubbleIcon, glyph, 16));
    } else if (!favicon_.IsEmpty() && internal_) {
      image_->SetImage(ui::ImageModel::FromImageSkia(gfx::ImageSkiaOperations::CreateColorMask(
          favicon_.GetImage().AsImageSkia(), glyph)));
    } else if (!favicon_.IsEmpty()) {
      image_->SetImage(ReadableFavicon(favicon_, glyph));
    } else if (folder_) {
      image_->SetImage(AuxFolderImage(folder_icon_, expanded_, ThemeForeground(dark ? 0xd9fafafa : 0xd90a0a0a)));
    } else if (ghost_) {
      image_->SetImage(ui::ImageModel::FromVectorIcon(kGhostIcon,
          ThemeForeground(dark ? 0xd9fafafa : 0xc70a0a0a), 16));
    } else {
      image_->SetImage(ui::ImageModel::FromVectorIcon(kPageIcon,
          ThemeForeground(dark ? 0x8cfafafa : 0x8c0a0a0a), 16));
    }
    if (ghost_badge_) {
      const bool show_badge = crashed_ || loading_ || !favicon_.IsEmpty();
      ghost_badge_->SetVisible(show_badge);
      if (show_badge) {
        ghost_badge_->SetImage(ui::ImageModel::FromVectorIcon(
            kGhostIcon,
            ThemeForeground((active_ || hovered_) ? (dark ? 0xd9fafafa : 0xc70a0a0a)
                                                  : (dark ? 0xb3fafafa : 0x990a0a0a)),
            14));
      }
    }
    if (!partner_image_->GetVisible()) return;
    if (partner_mark_) {
      partner_image_->SetImage(ui::ImageModel::FromVectorIcon(kAuxNewTabMarkIcon, glyph, 16));
    } else if (partner_chat_) {
      partner_image_->SetImage(ui::ImageModel::FromVectorIcon(kAuxChatBubbleIcon, glyph, 16));
    } else if (!partner_favicon_.IsEmpty() && partner_internal_) {
      partner_image_->SetImage(ui::ImageModel::FromImageSkia(gfx::ImageSkiaOperations::CreateColorMask(
          partner_favicon_.GetImage().AsImageSkia(), glyph)));
    } else if (!partner_favicon_.IsEmpty()) {
      partner_image_->SetImage(ReadableFavicon(partner_favicon_, glyph));
    } else {
      partner_image_->SetImage(ui::ImageModel::FromVectorIcon(kPageIcon,
          ThemeForeground(dark ? 0x8cfafafa : 0x8c0a0a0a), 16));
    }
  }
 protected:
  void OnPaintBackground(gfx::Canvas* canvas) override {
    const double selection = selection_.GetCurrentValue();
    if (!GetWidget() || (!ghost_ && !selection && !hovered_ && !pressed_ && !drop_ && !lifted_ && !editing_)) return;
    const bool dark = GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
    gfx::RectF bounds(GetLocalBounds());
    if (lifted_ || editing_) {
      // The lifted card and the name being edited: a raised fill with a hairline edge.
      cc::PaintFlags card; card.setAntiAlias(true);
      card.setColor(lifted_ ? (dark ? 0x38fafafa : 0xd9ffffff) : (dark ? 0x1ffafafa : 0xf2ffffff));
      canvas->DrawRoundRect(bounds, Corner(), card);
      card.setStyle(cc::PaintFlags::kStroke_Style); card.setStrokeWidth(1);
      card.setColor(ThemeForeground(dark ? 0x33fafafa : 0x290a0a0a));
      bounds.Inset(0.5f);
      canvas->DrawRoundRect(bounds, Corner() - 0.5f, card);
      return;
    }
    if (ghost_) {
      // A Ghost's veil is a folder's group, in the same ink: hover, press and
      // the chosen plate sit on it, so they read on a Ghost as anywhere else.
      cc::PaintFlags veil;
      veil.setAntiAlias(true);
      veil.setColor(SkColorSetA(SidebarRowInk(*this), kSidebarGroupAlpha));
      canvas->DrawRoundRect(bounds, Corner(), veil);
    }
    // Keep the chosen surface and its rim intact through mouse-up. Replacing
    // it with the darker pressed fill for a frame flashed on light Spaces.
    const auto fill = [&](bool raised, bool pressed, double opacity) {
      if (opacity <= 0) return;
      if (opacity < 1)
        canvas->SaveLayerAlpha(std::lround(255 * opacity), GetLocalBounds());
      PaintSidebarRowFill(canvas, *this, bounds, raised, pressed, depth_ > 0,
                          gfx::Vector2dF(0, shown_offset()));
      if (opacity < 1) canvas->Restore();
    };
    if (hovered_ || pressed_)
      fill(false, pressed_ && !active_ && !selected_, 1 - selection);
    fill(true, false, selection);
    if (ghost_) {
      gfx::RectF rim(GetLocalBounds());
      rim.Inset(0.5f);
      cc::PaintFlags hairline;
      hairline.setAntiAlias(true);
      hairline.setStyle(cc::PaintFlags::kStroke_Style);
      hairline.setStrokeWidth(1);
      hairline.setColor(aux_theme::GlassHairline(
          GetColorProvider()->GetColor(ui::kColorFrameActive)));
      canvas->DrawRoundRect(rim, Corner() - 0.5f, hairline);
    }
    if (drop_) {
      // The row a tab joins (split) or files into: the whole row lights up.
      gfx::RectF ring(GetLocalBounds()); ring.Inset(0.75f);
      cc::PaintFlags flags; flags.setAntiAlias(true);
      flags.setColor(ThemeForeground(dark ? 0x1ffafafa : 0x170a0a0a));
      canvas->DrawRoundRect(ring, Corner() - 0.75f, flags);
      flags.setStyle(cc::PaintFlags::kStroke_Style); flags.setStrokeWidth(1.5f);
      flags.setColor(ThemeForeground(dark ? 0x59fafafa : 0x470a0a0a));
      canvas->DrawRoundRect(ring, Corner() - 0.75f, flags);
    }
  }
 private:
  // The corner every plate of the row takes, the sidebar's rows' own.
  float Corner() const {
    return std::min<float>(frame_metrics::RowRadius(), height() / 2.f);
  }
  void EndEditing() {
    if (!editor_) return;
    RemoveChildViewT(editor_.ExtractAsDangling());
    label_->SetVisible(true);
    editing_ = false;
    UpdateCollectionMark();
    UpdateHoverControls();
    SchedulePaint();
  }
  void UpdateFavicon(content::WebContents* contents, bool url_changed) {
    if (folder_ || mark_ || chat_) return;
    // A loaded tab reads its live icon, so a page's late-arriving favicon shows.
    if (contents) {
      if (auto* driver = favicon::ContentFaviconDriver::FromWebContents(contents);
          driver && driver->FaviconIsValid() && !driver->GetFavicon().IsEmpty()) {
        favicon_ = ui::ImageModel::FromImage(driver->GetFavicon());
        if (!ghost_ && owner_) owner_->CacheFavicon(url_, favicon_);
        icon_tasks_.TryCancelAll();
        return;
      }
    }
    // A Ghost tab reads only its own live icon, never the Space's FaviconService.
    if (ghost_) {
      if (url_changed) favicon_ = ui::ImageModel();
      return;
    }
    if (!url_changed && !favicon_.IsEmpty()) return;
    if (owner_) {
      if (auto cached = owner_->CachedFavicon(url_)) {
        favicon_ = std::move(*cached);
        icon_tasks_.TryCancelAll();
        return;
      }
    }
    // History had no icon for this page a moment ago; every refresh asking
    // again would only read the database again.
    if (!url_changed && !missing_since_.is_null() &&
        base::TimeTicks::Now() - missing_since_ < base::Minutes(1))
      return;
    if (url_changed) {
      favicon_ = ui::ImageModel();
      missing_since_ = base::TimeTicks();
    }
    if (!owner_ || !owner_->browser_) return;
    auto* profile = owner_->browser_->GetProfile();
    auto* service = FaviconServiceFactory::GetForProfile(profile, ServiceAccessType::EXPLICIT_ACCESS);
    if (!service) return;
    icon_tasks_.TryCancelAll();
    service->GetFaviconImageForPageURL(url_, base::BindOnce(
        [](base::WeakPtr<OrganizationTreeRow> row, Profile* expected, GURL url,
           const favicon_base::FaviconImageResult& result) {
          if (!row || !row->owner_ || !row->owner_->browser_ || row->url_ != url ||
              row->owner_->browser_->GetProfile() != expected) return;
          if (result.image.IsEmpty()) {
            row->missing_since_ = base::TimeTicks::Now();
            // A tab that came by Sync or an import, never loaded here: its
            // site is asked, and the row reads the icon again once stored.
            FetchMissingFavicon(*expected, url, base::BindOnce(
                [](base::WeakPtr<OrganizationTreeRow> row, GURL url) {
                  if (!row || row->url_ != url) return;
                  row->missing_since_ = base::TimeTicks();
                  row->UpdateFavicon(nullptr, false);
                }, row, url));
            return;
          }
          row->favicon_ = ui::ImageModel::FromImage(result.image);
          row->owner_->CacheFavicon(url, row->favicon_);
          row->UpdateIcon();
        }, weak_.GetWeakPtr(), profile, url_), &icon_tasks_);
  }
  // The split partner's icon, read as the row's own is (UpdateFavicon), with
  // its own lookups: neither cancels the other's.
  void UpdatePartnerFavicon(content::WebContents* contents, const GURL& url) {
    const bool url_changed = url != partner_url_;
    if (url_changed) {
      partner_url_ = url;
      partner_favicon_ = ui::ImageModel();
      partner_missing_since_ = base::TimeTicks();
    }
    if (contents)
      if (auto* driver = favicon::ContentFaviconDriver::FromWebContents(contents);
          driver && driver->FaviconIsValid() && !driver->GetFavicon().IsEmpty()) {
        partner_favicon_ = ui::ImageModel::FromImage(driver->GetFavicon());
        partner_icon_tasks_.TryCancelAll();
        return;
      }
    if (!partner_favicon_.IsEmpty()) return;
    // History had no icon for it a moment ago.
    if (!partner_missing_since_.is_null() &&
        base::TimeTicks::Now() - partner_missing_since_ < base::Minutes(1))
      return;
    if (!owner_ || !owner_->browser_) return;
    auto* profile = owner_->browser_->GetProfile();
    auto* service = FaviconServiceFactory::GetForProfile(profile, ServiceAccessType::EXPLICIT_ACCESS);
    if (!service) return;
    partner_icon_tasks_.TryCancelAll();
    service->GetFaviconImageForPageURL(url, base::BindOnce(
        [](base::WeakPtr<OrganizationTreeRow> row, Profile* expected, GURL url,
           const favicon_base::FaviconImageResult& result) {
          if (!row || !row->owner_ || !row->owner_->browser_ || row->partner_url_ != url ||
              row->owner_->browser_->GetProfile() != expected) return;
          if (result.image.IsEmpty()) {
            row->partner_missing_since_ = base::TimeTicks::Now();
            return;
          }
          row->partner_favicon_ = ui::ImageModel::FromImage(result.image);
          row->UpdateIcon();
        }, weak_.GetWeakPtr(), profile, url), &partner_icon_tasks_);
  }
  // The hint showed, hid or changed: the row makes room and says it.
  void HintChanged() {
    InvalidateLayout();
    const std::u16string description = hint_->Description();
    if (description.empty())
      GetViewAccessibility().RemoveDescription();
    else
      GetViewAccessibility().SetDescription(description);
  }
  void UpdateLiveState() {
    if (loading_) { throbber_->Start(); } else { throbber_->Stop(); }
    throbber_->SetVisible(loading_);
    image_->SetVisible(!loading_);
    if (audio_ && muted_label_ != muted_) {
      muted_label_ = muted_;
      audio_->SetTooltipText(l10n_util::GetStringUTF16(
          muted_ ? IDS_AUX_ORG_UNMUTE_TAB : IDS_AUX_ORG_MUTE_TAB));
      audio_->GetViewAccessibility().SetName(std::u16string(audio_->GetTooltipText()));
    }
    UpdateHoverControls();
  }
  void UpdateHoverControls() {
    const bool idle = !lifted_ && !editing_;
    if (close_) close_->SetVisible(hovered_ && idle);
    if (audio_) audio_->SetVisible((audible_ || muted_) && !editing_);
    if (ghost_badge_) UpdateIcon();
  }
  void ToggleMute() {
    if (auto* contents = contents_.get())
      SetTabAudioMuted(contents, !contents->IsAudioMuted(), TabMutedReason::kAudioIndicator, std::string());
  }
  SkColor ThemeForeground(SkColor fallback) const {
    return GetWidget() ? aux_theme::SidebarForeground(
        GetWidget()->GetCurrentColorProviderKey(), GetColorProvider(), fallback) : fallback;
  }
  base::WeakPtr<AuxOrganizationTreeView> owner_;
  const std::string id_;
  const bool folder_;
  const bool ghost_;
  bool active_ = false, hovered_ = false, pressed_ = false, drop_ = false;
  bool selected_ = false, manual_title_ = false, expanded_ = true;
  // A hover card is showing for this row; it replaces the tooltip.
  bool card_shown_ = false;
  bool mark_ = false, chat_ = false, internal_ = false, lifted_ = false, awaiting_card_ = false, editing_ = false;
  bool loading_ = false, crashed_ = false, muted_ = false, audible_ = false, unloaded_ = false;
  int depth_ = 0;
  size_t logical_index_ = 0;
  // The text inset applied now, and where a slide to the depth's indent began.
  int inset_ = -1;
  int indent_from_ = 0;
  gfx::SlideAnimation indent_{this};
  gfx::SlideAnimation selection_{this};
  // What Update last applied, so an unchanged row is left alone.
  std::u16string tooltip_;
  std::tuple<std::u16string, int, bool, bool> accessible_{u"", -1, false, false};
  std::optional<std::tuple<bool, bool, bool>> look_;
  std::tuple<bool, bool, bool, bool, bool, ui::ImageModel, ui::ImageModel, std::string, bool,
             bool, bool, bool, bool> icon_;
  std::string folder_icon_;
  std::optional<bool> muted_label_;
  GURL url_;
  base::WeakPtr<content::WebContents> contents_;
  // When history last had no icon for `url_`.
  base::TimeTicks missing_since_;
  raw_ptr<views::BoxLayout> layout_ = nullptr;
  raw_ptr<views::Textfield> editor_ = nullptr;
  int drag_shift_ = 0;
  // The row's part in the list's motion (Settle), and where that has it now.
  struct Settling { float offset, opacity; base::TimeDelta delay, duration; };
  std::optional<Settling> settle_;
  float settle_offset_ = 0;
  // Takes away a row that has faded out (FadeOut).
  base::OneShotTimer removal_;
  base::OneShotTimer reveal_;
  AuxOrganizationTreeView::DropEdge drop_edge_ = AuxOrganizationTreeView::DropEdge::kNone;
  raw_ptr<views::ImageView> image_ = nullptr;
  raw_ptr<views::ImageView> partner_image_ = nullptr;
  bool partner_mark_ = false, partner_chat_ = false, partner_internal_ = false;
  std::string partner_id_;
  // A third and fourth pane, when the split has more.
  std::vector<std::string> more_ids_;
  GURL partner_url_;
  ui::ImageModel partner_favicon_;
  // When history last had no icon for `partner_url_`.
  base::TimeTicks partner_missing_since_;
  raw_ptr<views::Throbber> throbber_ = nullptr;
  raw_ptr<views::Label> label_ = nullptr;
  raw_ptr<views::View> working_ = nullptr;
  raw_ptr<AuxTabExpandChevronView> chevron_ = nullptr;
  raw_ptr<views::ImageView> collection_mark_ = nullptr;
  AuxSharedCollections::Mark collection_mark_state_ = AuxSharedCollections::Mark::kNone;
  enum class LiveGlyph { kNone, kFeed, kGitHub, kError };
  raw_ptr<views::ImageView> live_mark_ = nullptr;
  LiveGlyph live_glyph_ = LiveGlyph::kNone;
  std::u16string live_description_;
  bool unread_ = false;
  raw_ptr<views::Label> shared_ = nullptr;
  raw_ptr<views::ImageView> ghost_badge_ = nullptr;
  raw_ptr<views::ImageButton> audio_ = nullptr;
  raw_ptr<AuxMeetingHint> hint_ = nullptr;
  raw_ptr<views::ImageView> split_hint_ = nullptr;
  raw_ptr<views::ImageButton> close_ = nullptr;
  ui::ImageModel favicon_;
  base::CancelableTaskTracker icon_tasks_;
  base::CancelableTaskTracker partner_icon_tasks_;
  base::WeakPtrFactory<OrganizationTreeRow> weak_{this};
};
BEGIN_METADATA(OrganizationTreeRow)
END_METADATA

AuxOrganizationTreeView::RowItem::RowItem() = default;
AuxOrganizationTreeView::RowItem::~RowItem() = default;
AuxOrganizationTreeView::RowItem::RowItem(RowItem&&) = default;
AuxOrganizationTreeView::RowItem& AuxOrganizationTreeView::RowItem::operator=(RowItem&&) = default;

class AuxOrganizationTreeView::VirtualRowsLayout final : public views::LayoutManagerBase {
 public:
  explicit VirtualRowsLayout(AuxOrganizationTreeView& owner) : owner_(owner) {}
  ~VirtualRowsLayout() override = default;

 protected:
  views::ProposedLayout CalculateProposedLayout(
      const views::SizeBounds& size_bounds) const override {
    views::ProposedLayout layout;
    const int row_height = aux::frame_metrics::RowHeight();
    int width = 0;
    if (size_bounds.width().is_bounded()) {
      width = size_bounds.width().value();
    } else if (host_view() && host_view()->width() > 0) {
      width = host_view()->width();
    } else if (host_view()) {
      for (const views::View* child : host_view()->children()) {
        if (IsChildIncludedInLayout(child)) {
          width = std::max(width, child->GetPreferredSize(size_bounds).width());
        }
      }
    }
    const int total_height = owner_->layout_.Total() +
        owner_->ExternalSlotExtraHeight(owner_->layout_.stride());
    layout.host_size = gfx::Size(width, total_height);
    if (!host_view()) return layout;
    layout.child_layouts.reserve(host_view()->children().size());
    for (views::View* child : host_view()->children()) {
      if (!IsChildIncludedInLayout(child)) continue;
      auto* row = views::AsViewClass<OrganizationTreeRow>(child);
      if (!row) continue;
      const gfx::Rect bounds = owner_->layout_.Bounds(row->logical_index(), width);
      layout.child_layouts.push_back(
          {child, true, bounds,
           views::SizeBounds(views::SizeBound(width), views::SizeBound(row_height))});
    }
    return layout;
  }

 private:
  const raw_ref<AuxOrganizationTreeView> owner_;
};

AuxOrganizationTreeView::AuxOrganizationTreeView(BrowserWindowInterface& browser,
    OrganizationWindowDelegate& window, Scope scope)
    : views::AnimationDelegateViews(this), browser_(browser.GetWeakPtr()), window_(window),
      scope_(scope) {
  SetLayoutManager(std::make_unique<views::BoxLayout>(views::BoxLayout::Orientation::kVertical));
  // The first row answers for its half of the gap above the list, which lies
  // outside the list's own bounds (`claim_row_gap`).
  rows_ = AddChildView(std::make_unique<AuxFolderBox>(/*claim_row_gap=*/true));
  rows_->SetLayoutManager(std::make_unique<VirtualRowsLayout>(*this));
  // Rows placed while the list was hidden, or at a new width, take the box
  // with them; while rows move, MotionTick places it.
  rows_->SetLaidOutCallback(base::BindRepeating(
      [](AuxOrganizationTreeView* view) {
        if (!view->motion_.is_animating() && !(view->drag_ && view->drag_->moved) &&
            !view->external_drop_)
          view->UpdateFolderBox(base::TimeDelta());
      }, base::Unretained(this)));
  rows_->GetViewAccessibility().SetRole(ax::mojom::Role::kTree);
  rows_->GetViewAccessibility().SetName(l10n_util::GetStringUTF16(IDS_AUX_ORG_TABS_LIST));
  external_slot_anim_.SetSlideDuration(base::Milliseconds(160));
  external_slot_anim_.SetTweenType(gfx::Tween::FAST_OUT_SLOW_IN);
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfile(browser.GetProfile());
  if (owner) ready_subscription_ = owner->ObserveReady(base::BindRepeating(&AuxOrganizationTreeView::Bind, weak_.GetWeakPtr()));
  window_changes_ = window_->ObserveWindowState(base::BindRepeating(&AuxOrganizationTreeView::QueueRefresh, weak_.GetWeakPtr()));
  selection_changes_ = window_->ObserveSelectionChanged(base::BindRepeating(&AuxOrganizationTreeView::OnSelectionChanged, weak_.GetWeakPtr()));
  page_changes_ = window_->ObservePageChanged(base::BindRepeating(&AuxOrganizationTreeView::OnPageChanged, weak_.GetWeakPtr()));
  if (scope_ == Scope::kActiveSpace)
    window_status_ = window_->ObserveStatus(base::BindRepeating(
        [](base::WeakPtr<AuxOrganizationTreeView> view, const std::u16string& message,
           const std::string& undo_token) {
          if (view) view->Status(message, undo_token);
        }, weak_.GetWeakPtr()));
  // The folders' share and live marks are read again as the window comes forward.
  if (scope_ == Scope::kActiveSpace)
    window_activated_ = browser.RegisterDidBecomeActive(base::BindRepeating(
        [](BrowserWindowInterface* browser) {
          if (auto* shared = browser ? AuxSharedCollections::For(browser->GetProfile()) : nullptr)
            shared->WindowActivated();
          if (auto* live = browser ? AuxLiveFolders::For(browser->GetProfile()) : nullptr)
            live->WindowActivated();
        }));
  Bind();
}
AuxOrganizationTreeView::~AuxOrganizationTreeView() {
  scroll_subscription_ = {};
  scroll_observation_.Reset();
  scroll_section_observation_.Reset();
  scroll_view_ = nullptr;
  row_by_id_.clear();
  if (rows_) rows_->SetLayoutManager(nullptr);
}
void AuxOrganizationTreeView::AddedToWidget() {
  views::View::AddedToWidget();
  BindScrollObserver();
  OnViewportChanged();
}
void AuxOrganizationTreeView::RemovedFromWidget() {
  rename_delay_.Stop();
  rename_monitor_.reset();
  scroll_subscription_ = {};
  scroll_observation_.Reset();
  scroll_section_observation_.Reset();
  scroll_view_ = nullptr;
  views::View::RemovedFromWidget();
}
void AuxOrganizationTreeView::ViewHierarchyChanged(
    const views::ViewHierarchyChangedDetails& details) {
  views::View::ViewHierarchyChanged(details);
  // Only this view or an ancestor moving changes the scroller it lives in;
  // the rows it adds itself don't.
  if (!details.child->Contains(this)) return;
  if (details.is_add) {
    BindScrollObserver();
    OnViewportChanged();
  } else {
    scroll_subscription_ = {};
    scroll_observation_.Reset();
    scroll_section_observation_.Reset();
    scroll_view_ = nullptr;
  }
}
void AuxOrganizationTreeView::OnBoundsChanged(const gfx::Rect& previous_bounds) {
  views::View::OnBoundsChanged(previous_bounds);
  OnViewportChanged();
}
void AuxOrganizationTreeView::PaintChildren(const views::PaintInfo& paint_info) {
  views::View::PaintChildren(paint_info);
  if (ready_ && scope_ == Scope::kActiveSpace && !items_.empty() && IsDrawn()) {
    aux::RecordStartupMark(aux::StartupStage::kSidebarRowsDrawn);
  }
}
void AuxOrganizationTreeView::ViewportObserver::OnViewBoundsChanged(
    views::View* observed_view) {
  owner_->OnViewportChanged();
}
void AuxOrganizationTreeView::ViewportObserver::OnViewIsDeleting(
    views::View* observed_view) {
  if (observed_view == owner_->scroll_view_.get()) {
    owner_->scroll_subscription_ = {};
    owner_->scroll_observation_.Reset();
    owner_->scroll_section_observation_.Reset();
    owner_->scroll_view_ = nullptr;
  } else if (owner_->scroll_section_observation_.IsObservingSource(observed_view)) {
    owner_->scroll_section_observation_.Reset();
  }
}
void AuxOrganizationTreeView::BindScrollObserver() {
  auto* scroll = EnclosingScrollView(this);
  views::View* section = nullptr;
  if (scroll && scroll->contents() && scroll->contents()->Contains(this)) {
    for (views::View* v = this; v && v->parent(); v = v->parent()) {
      if (v->parent() == scroll->contents()) {
        section = v;
        break;
      }
    }
  }
  if (scroll == scroll_view_.get() &&
      ((!section && !scroll_section_observation_.IsObserving()) ||
       (section && scroll_section_observation_.IsObservingSource(section)))) {
    return;
  }
  scroll_subscription_ = {};
  scroll_observation_.Reset();
  scroll_section_observation_.Reset();
  scroll_view_ = scroll;
  if (scroll_view_) {
    scroll_subscription_ = scroll_view_->AddContentsScrolledCallback(
        base::BindRepeating(&AuxOrganizationTreeView::OnViewportChanged,
                            weak_.GetWeakPtr()));
    scroll_observation_.Observe(scroll_view_);
    if (section && section != this) {
      scroll_section_observation_.Observe(section);
    }
  }
}
std::pair<int, int> AuxOrganizationTreeView::ViewportInRows() const {
  if (scroll_view_ && scroll_view_->contents() &&
      scroll_view_->contents()->Contains(rows_)) {
    const gfx::Rect visible = scroll_view_->GetVisibleRect();
    if (!visible.IsEmpty()) {
      gfx::RectF rect(visible);
      views::View::ConvertRectToTarget(scroll_view_->contents(), rows_, &rect);
      return {static_cast<int>(std::floor(rect.y())),
              static_cast<int>(std::ceil(rect.bottom()))};
    }
  }
  for (const views::View* ancestor = parent(); ancestor; ancestor = ancestor->parent()) {
    if (views::IsViewClass<VerticalTabStripRegionView>(ancestor)) {
      const gfx::Rect visible = ancestor->GetVisibleBounds();
      if (!visible.IsEmpty()) {
        gfx::RectF rect(visible);
        views::View::ConvertRectToTarget(ancestor, rows_, &rect);
        return {static_cast<int>(std::floor(rect.y())),
                static_cast<int>(std::ceil(rect.bottom()))};
      }
      break;
    }
  }
  return {0, 0};
}
virtual_list_math::Range AuxOrganizationTreeView::ComputeTargetRange(
    const virtual_list_math::RowLayout& layout, bool force) const {
  if (scope_ == Scope::kPinnedFolders || !layout.count()) {
    return {0, layout.count()};
  }
  const auto [top, bottom] = ViewportInRows();
  return layout.Window(force ? virtual_list_math::Range{} : materialized_range_, top, bottom);
}
std::vector<size_t> AuxOrganizationTreeView::CollectPinnedIndices(
    const std::unordered_map<std::string, size_t>& index_by_id) const {
  std::vector<size_t> pinned;
  auto pin = [&](const std::string& id) {
    if (id.empty()) return;
    if (const auto found = index_by_id.find(id); found != index_by_id.end()) {
      pinned.push_back(found->second);
    }
  };
  pin(tab_stop_);
  pin(pending_focus_);
  pin(renaming_);
  pin(pending_rename_);
  pin(hovered_row_);
  if (runner_ && runner_->IsRunning()) {
    pin(menu_entry_);
  }
  if (drag_) {
    pin(drag_->id);
    pin(drag_->target);
    pin(drag_->split_candidate);
  }
  if (external_drop_ && !external_drop_->into.empty()) {
    pin(external_drop_->into);
  }
  const views::View* focused =
      GetFocusManager() ? GetFocusManager()->GetFocusedView() : nullptr;
  for (const auto& [id, row] : row_by_id_) {
    if (row->pressed() || row->editing() || row->awaiting_card() ||
        row->settling() || row->HasFocus() ||
        (focused && row->Contains(focused)) ||
        (hover_ && hover_->IsHoverCardShowingForTab(row.get()))) {
      pin(id);
    }
  }
  return pinned;
}
size_t AuxOrganizationTreeView::ChildInsertIndex(size_t logical_index) const {
  const auto& children = rows_->children();
  for (size_t i = 0; i < children.size(); ++i) {
    const auto* row = views::AsViewClass<OrganizationTreeRow>(children[i]);
    if (row && row->logical_index() > logical_index) {
      return i;
    }
  }
  return children.size();
}
std::optional<ui::ImageModel> AuxOrganizationTreeView::CachedFavicon(
    const GURL& url) const {
  if (!url.is_valid()) return std::nullopt;
  const auto found = favicon_cache_.find(url.spec());
  if (found == favicon_cache_.end()) return std::nullopt;
  return found->second;
}
void AuxOrganizationTreeView::CacheFavicon(const GURL& url,
                                           const ui::ImageModel& image) {
  if (!url.is_valid() || image.IsEmpty()) return;
  constexpr size_t kMaxCachedFavicons = 512;
  if (favicon_cache_.size() >= kMaxCachedFavicons &&
      !favicon_cache_.contains(url.spec())) {
    favicon_cache_.clear();
  }
  favicon_cache_.insert_or_assign(url.spec(), image);
}
void AuxOrganizationTreeView::ConfigureRow(
    OrganizationTreeRow& row,
    const RowItem& item,
    size_t index,
    size_t total,
    const organization::Snapshot* snapshot,
    AuxOrganizationWindowController* controller,
    const AuxSharedCollections* collections,
    const AuxLiveFolders* live) {
  const organization::Entry* entry = nullptr;
  if (item.synthetic_entry) {
    entry = &*item.synthetic_entry;
  } else if (snapshot) {
    if (const auto found = snapshot->entries.find(item.id);
        found != snapshot->entries.end()) {
      entry = &found->second;
    }
  }
  if (!entry) return;
  const organization::Entry* partner = nullptr;
  if (!item.partner_id.empty() && snapshot) {
    if (const auto found = snapshot->entries.find(item.partner_id);
        found != snapshot->entries.end()) {
      partner = &found->second;
    }
  }
  std::vector<raw_ptr<const organization::Entry>> more;
  if (!item.more_ids.empty() && snapshot) {
    more.reserve(item.more_ids.size());
    for (const auto& mid : item.more_ids) {
      if (const auto found = snapshot->entries.find(mid);
          found != snapshot->entries.end()) {
        more.push_back(&found->second);
      }
    }
  }
  row.set_logical_index(index);
  row.Update(*entry, item.depth, item.active, item.selected, partner, more);
  const bool from_snapshot = !item.synthetic_entry;
  row.SetCollectionMark(
      item.folder && from_snapshot && collections
          ? collections->MarkFor(AuxSharedCollections::Kind::kFolder, item.id)
          : AuxSharedCollections::Mark::kNone);
  // An open live folder leaves the dots to its links; a closed one shows one.
  row.SetLive(
      item.folder && from_snapshot && live ? live->FolderMark(item.id) : nullptr,
      from_snapshot && live &&
          (item.folder ? Collapsed(*entry) && live->FolderHasUnread(item.id)
                       : live->IsUnread(item.id)));
  if (item.recovery) {
    row.SetTooltipText(
        base::UTF8ToUTF16(entry->current_url) + u"\n" +
        l10n_util::GetStringUTF16(IDS_AUX_CLOSED_FROM_SHARED_LIST));
  }
  auto& accessibility = row.GetViewAccessibility();
  accessibility.SetPosInSet(static_cast<int>(index) + 1);
  accessibility.SetSetSize(static_cast<int>(total));
  row.SetFocusBehavior(item.id == tab_stop_ ? FocusBehavior::ALWAYS
                                            : FocusBehavior::ACCESSIBLE_ONLY);
}
OrganizationTreeRow* AuxOrganizationTreeView::MaterializeRow(
    size_t index,
    const organization::Snapshot* snapshot,
    AuxOrganizationWindowController* controller,
    const AuxSharedCollections* collections,
    const AuxLiveFolders* live) {
  if (index >= items_.size()) return nullptr;
  const RowItem& item = items_[index];
  if (auto* existing = RowFor(item.id)) return existing;
  // An entry gone since the list was built (a tab closed elsewhere while a
  // drag holds the refresh) has nothing to show; its row comes with the refresh.
  if (!item.synthetic_entry && (!snapshot || !snapshot->entries.contains(item.id)))
    return nullptr;
  auto created = std::make_unique<OrganizationTreeRow>(
      weak_.GetWeakPtr(), item.id, item.folder, !item.collapsed);
  created->set_logical_index(index);
  auto* row =
      rows_->AddChildViewAt(std::move(created), ChildInsertIndex(index));
  row_by_id_[item.id] = row;
  ConfigureRow(*row, item, index, items_.size(), snapshot, controller,
               collections, live);
  if (rows_->width() > 0) {
    row->SetBoundsRect(layout_.Bounds(index, rows_->width()));
  }
  return row;
}
std::optional<size_t> AuxOrganizationTreeView::IndexOf(
    const std::string& id) const {
  const auto found = index_by_id_.find(id);
  return found == index_by_id_.end() ? std::nullopt
                                     : std::optional<size_t>(found->second);
}
OrganizationTreeRow* AuxOrganizationTreeView::EnsureRow(const std::string& id) {
  if (auto* existing = RowFor(id)) return existing;
  const auto idx = IndexOf(id);
  if (!idx) return nullptr;
  auto* controller = browser_
                         ? AuxOrganizationWindowController::FromBrowser(browser_.get())
                         : nullptr;
  const auto* collections =
      browser_ ? AuxSharedCollections::For(browser_->GetProfile()) : nullptr;
  const auto* live =
      browser_ ? AuxLiveFolders::For(browser_->GetProfile()) : nullptr;
  return MaterializeRow(*idx, DisplaySnapshot(), controller, collections, live);
}
void AuxOrganizationTreeView::SetActiveRow(std::string id) {
  if (id == active_row_id_) return;
  active_row_id_ = std::move(id);
  // Only a new selection requests scrolling. Background inserts, page
  // updates and the user's own scrolling leave the viewport alone.
  reveal_active_row_ = scope_ == Scope::kActiveSpace && !active_row_id_.empty();
  if (reveal_active_row_ && scroll_view_) scroll_view_->InvalidateLayout();
}

void AuxOrganizationTreeView::RevealSelectionAfterLayout() {
  if (!reveal_active_row_ || !ready_ || !scroll_view_ || !IsDrawn() ||
      syncing_viewport_ || scroll_view_->GetVisibleRect().IsEmpty()) return;
  const auto index = IndexOf(active_row_id_);
  if (!index || drag_ || external_drop_ || holding_drop_ || !renaming_.empty()) {
    reveal_active_row_ = false;
    return;
  }
  // The virtual row may not have a view yet. Use its logical slot even in
  // that case, keeping it clear of the overflow fade. The scroller clamps
  // to the current content height until the insertion finishes.
  gfx::Rect slot = layout_.Bounds(*index, 1);
  slot.Outset(gfx::Outsets::VH(frame_metrics::Gutter(), 0));
  reveal_active_row_ = height_from_.has_value() && motion_.is_animating();
  rows_->ScrollRectToVisible(slot);
}

void AuxOrganizationTreeView::OnViewportChanged() {
  if (!ready_ || items_.empty() || refresh_queued_ || syncing_viewport_ ||
      scope_ == Scope::kPinnedFolders) {
    return;
  }
  SyncViewport(/*force=*/false);
}
void AuxOrganizationTreeView::SyncViewport(bool force) {
  if (syncing_viewport_ || !ready_ || items_.empty()) return;
  const auto next_range = ComputeTargetRange(layout_, force);
  if (!force && next_range == materialized_range_) return;
  base::AutoReset<bool> syncing(&syncing_viewport_, true);
  materialized_range_ = next_range;
  const auto pinned = CollectPinnedIndices(index_by_id_);
  const auto target_indices =
      virtual_list_math::MaterializedIndices(next_range, items_.size(), pinned);
  std::unordered_map<std::string, bool> keep;
  keep.reserve(target_indices.size());
  for (size_t idx : target_indices) {
    keep.emplace(items_[idx].id, true);
  }
  // Evict rows that scrolled outside the window and are not pinned.
  for (auto it = row_by_id_.begin(); it != row_by_id_.end();) {
    if (keep.contains(it->first)) {
      ++it;
      continue;
    }
    OrganizationTreeRow* outgoing = it->second.ExtractAsDangling();
    it = row_by_id_.erase(it);
    rows_->RemoveChildViewT(outgoing);
  }
  const auto* snapshot = DisplaySnapshot();
  auto* controller = browser_
                         ? AuxOrganizationWindowController::FromBrowser(browser_.get())
                         : nullptr;
  const auto* collections =
      browser_ ? AuxSharedCollections::For(browser_->GetProfile()) : nullptr;
  const auto* live =
      browser_ ? AuxLiveFolders::For(browser_->GetProfile()) : nullptr;
  // The gap a drag holds open, or a drop until its save lands: rows scrolled
  // in then take their place beside it, as the rows already shown have.
  const auto open_gap = drag_ && drag_->moved ? std::optional(drag_->placement)
                      : external_drop_ ? std::optional(external_drop_->placement)
                                       : held_gap_;
  for (size_t idx : target_indices) {
    const std::string& id = items_[idx].id;
    if (row_by_id_.contains(id)) continue;
    auto* row = MaterializeRow(idx, snapshot, controller, collections, live);
    if (row && open_gap && open_gap->gap >= 0) {
      const int shift = open_gap->Shift(static_cast<int>(idx));
      if (shift) row->SetDragShift(shift, /*animate=*/false);
    }
  }
}
std::u16string AuxOrganizationTreeView::TitleForItem(
    const RowItem& item,
    const organization::Snapshot* snapshot,
    AuxOrganizationWindowController* controller) const {
  if (auto* row = RowFor(item.id)) return row->title();
  const organization::Entry* entry = nullptr;
  if (item.synthetic_entry) {
    entry = &*item.synthetic_entry;
  } else if (snapshot) {
    if (const auto found = snapshot->entries.find(item.id);
        found != snapshot->entries.end()) {
      entry = &found->second;
    }
  }
  if (!entry) return std::u16string();
  const auto shown = controller ? controller->EntryForDisplay(*entry) : *entry;
  std::u16string title = RowTitle(shown);
  if (!item.partner_id.empty() && snapshot) {
    if (const auto found = snapshot->entries.find(item.partner_id);
        found != snapshot->entries.end()) {
      const auto other =
          controller ? controller->EntryForDisplay(found->second) : found->second;
      title += u"  |  " + RowTitle(other);
      for (const auto& mid : item.more_ids) {
        if (const auto mfound = snapshot->entries.find(mid);
            mfound != snapshot->entries.end()) {
          const auto member = controller
                                  ? controller->EntryForDisplay(mfound->second)
                                  : mfound->second;
          title += u"  |  " + RowTitle(member);
        }
      }
    }
  }
  return title;
}
void AuxOrganizationTreeView::UpdateWorkingMarks() {
  for (auto& [id, row] : row_by_id_) row->UpdateWorking();
}
const organization::Snapshot* AuxOrganizationTreeView::Snapshot() const {
  if (!browser_) return nullptr;
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(browser_->GetProfile());
  return owner && owner->model() ? &owner->model()->snapshot() : nullptr;
}
const organization::Snapshot* AuxOrganizationTreeView::DisplaySnapshot() const {
  if (!browser_) return nullptr;
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(browser_->GetProfile());
  if (!owner) return nullptr;
  if (owner->model()) return &owner->model()->snapshot();
  return owner->preview_snapshot();
}
const organization::ChildIndex& AuxOrganizationTreeView::Children(
    const organization::Snapshot& snapshot, bool archived) {
  // The owner generation changes whenever the model is rebuilt, so a revision
  // is only ever compared within one model. Prefix preview snapshots so a
  // stale cache can never collide with an authoritative model of the same rev.
  auto* owner = browser_ ? organization::OrganizationProfileServiceFactory::GetForProfileIfExists(browser_->GetProfile()) : nullptr;
  std::string generation = owner ? owner->owner_generation() : std::string();
  if (owner && !owner->model() && owner->preview_snapshot()) {
    generation.insert(0, "preview:");
  }
  if (!children_ || children_->generation != generation || children_->revision != snapshot.revision ||
      children_->archived != archived)
    children_.emplace(IndexedChildren{generation, snapshot.revision, archived,
                                      organization::ChildIndex(snapshot, archived)});
  return children_->index;
}
OrganizationTreeRow* AuxOrganizationTreeView::RowFor(const std::string& id) const {
  const auto found = row_by_id_.find(id);
  return found == row_by_id_.end() ? nullptr : found->second.get();
}
void AuxOrganizationTreeView::SetReadyChangedCallback(base::RepeatingCallback<void(bool)> callback) {
  ready_changed_ = std::move(callback); if (ready_changed_) ready_changed_.Run(ready_);
}
void AuxOrganizationTreeView::Bind() {
  changes_ = {};
  if (browser_) {
    auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(browser_->GetProfile());
    if (owner && owner->model()) changes_ = owner->model()->Observe(base::BindRepeating(
        [](base::WeakPtr<AuxOrganizationTreeView> view, const organization::Delta& delta) {
          if (!view) return;
          // Empty and activity-only commits change nothing in the list; advance
          // cached revisions so selection/page fast paths avoid a full Refresh().
          if (delta.empty() || delta.activity_only) {
            if (view->rendered_revision_ == delta.from_revision)
              view->rendered_revision_ = delta.to_revision;
            if (view->children_ && view->children_->revision == delta.from_revision)
              view->children_->revision = delta.to_revision;
            return;
          }
          view->QueueRefresh();
        }, weak_.GetWeakPtr()));
  }
  QueueRefresh();
  if (browser_ && !pending_preview_open_id_.empty()) {
    auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(browser_->GetProfile());
    if (owner && owner->model()) {
      std::string replay = std::exchange(pending_preview_open_id_, std::string());
      base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
          FROM_HERE, base::BindOnce(&AuxOrganizationTreeView::Activate,
                                    weak_.GetWeakPtr(), std::move(replay)));
    }
  }
}
void AuxOrganizationTreeView::LiveFoldersSwitched() {
  live_marks_ = {};
  if (auto* live = browser_ ? AuxLiveFolders::For(browser_->GetProfile()) : nullptr)
    live_marks_ = live->Observe(
        base::BindRepeating(&AuxOrganizationTreeView::QueueRefresh, weak_.GetWeakPtr()));
  QueueRefresh();
}
void AuxOrganizationTreeView::QueueRefresh() {
  if (refresh_queued_) return;
  refresh_queued_ = true;
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE,
      base::BindOnce(&AuxOrganizationTreeView::Refresh, weak_.GetWeakPtr()));
}
void AuxOrganizationTreeView::OnSelectionChanged(bool active_changed,
                                                 bool selection_changed) {
  if (!active_changed && !selection_changed) return;
  if (!ready_ || refresh_queued_ || refresh_pending_ ||
      (drag_ && drag_->moved) || holding_drop_ || has_recovery_rows_) {
    QueueRefresh();
    return;
  }
  const auto* snapshot = Snapshot();
  auto* controller = browser_
      ? AuxOrganizationWindowController::FromBrowser(browser_.get())
      : nullptr;
  auto* strip = browser_ ? browser_->GetTabStripModel() : nullptr;
  if (!snapshot || !controller || !strip || !window_->IsProjectionReady() ||
      snapshot->revision != rendered_revision_ ||
      window_->ActiveSpaceId() != rendered_space_) {
    QueueRefresh();
    return;
  }
  auto has_collapsed_ancestor = [&](const std::string& id) {
    if (id.empty()) return false;
    const auto entry = snapshot->entries.find(id);
    if (entry == snapshot->entries.end()) return false;
    std::string parent = entry->second.parent_id;
    for (size_t depth = 0; depth <= organization::kMaxDepth && !parent.empty(); ++depth) {
      const auto up = snapshot->entries.find(parent);
      if (up == snapshot->entries.end()) return false;
      if (up->second.kind == organization::EntryKind::kFolder && Collapsed(up->second))
        return true;
      parent = up->second.parent_id;
    }
    return false;
  };
  const std::string next_logical_id = window_->SelectedLogicalTabId();
  if (active_changed &&
      (has_collapsed_ancestor(active_logical_id_) ||
       has_collapsed_ancestor(next_logical_id))) {
    QueueRefresh();
    return;
  }
  std::string next_active_row_id;
  if (!next_logical_id.empty()) {
    if (index_by_id_.contains(next_logical_id)) {
      next_active_row_id = next_logical_id;
    } else {
      for (const auto& member : controller->SplitMembers(next_logical_id)) {
        if (index_by_id_.contains(member)) {
          next_active_row_id = member;
          break;
        }
      }
      if (next_active_row_id.empty()) {
        const auto entry = snapshot->entries.find(next_logical_id);
        const std::string expected_scope =
            scope_ == Scope::kPinnedFolders
                ? organization::PinScope(rendered_space_)
                : rendered_space_;
        if (entry != snapshot->entries.end() && !entry->second.archived &&
            entry->second.kind == organization::EntryKind::kTab &&
            entry->second.space_id == expected_scope &&
            (scope_ != Scope::kPinnedFolders || !entry->second.parent_id.empty()) &&
            !closing_.contains(next_logical_id) &&
            window_->ShouldDisplayLogicalEntry(next_logical_id)) {
          QueueRefresh();
          return;
        }
      }
    }
  } else if (scope_ == Scope::kActiveSpace) {
    if (auto* active_tab = strip->GetActiveTab();
        active_tab && aux::ghost::IsGhost(active_tab->GetContents())) {
      const std::string ghost_id =
          AuxOrganizationWindowController::GhostRowId(active_tab->GetHandle());
      if (index_by_id_.contains(ghost_id)) {
        next_active_row_id = ghost_id;
      } else {
        QueueRefresh();
        return;
      }
    }
  }
  std::set<std::string> next_selected_row_ids;
  if (scope_ == Scope::kActiveSpace) {
    for (tabs::TabInterface* tab : strip->selection_model().selected_tabs()) {
      auto* contents = tab ? tab->GetContents() : nullptr;
      if (!contents) continue;
      const auto id = GetRememberedPinnedTabEntryId(*contents);
      if (!id || *id == next_active_row_id) continue;
      if (index_by_id_.contains(*id) && controller->IsLogicalTabSelected(*id)) {
        next_selected_row_ids.insert(*id);
      }
    }
  }
  std::set<std::string> dirty;
  if (active_row_id_ != next_active_row_id) {
    if (!active_row_id_.empty()) dirty.insert(active_row_id_);
    if (!next_active_row_id.empty()) dirty.insert(next_active_row_id);
  }
  for (const auto& id : selected_row_ids_) {
    if (!next_selected_row_ids.contains(id)) dirty.insert(id);
  }
  for (const auto& id : next_selected_row_ids) {
    if (!selected_row_ids_.contains(id)) dirty.insert(id);
  }
  for (const auto& id : dirty) {
    const auto idx = IndexOf(id);
    if (!idx) {
      QueueRefresh();
      return;
    }
    const bool is_active = (id == next_active_row_id);
    const bool is_selected = next_selected_row_ids.contains(id);
    items_[*idx].active = is_active;
    items_[*idx].selected = is_selected;
    if (auto* row = RowFor(id)) {
      row->SetSelectionState(is_active, is_selected);
    }
  }
  active_logical_id_ = next_logical_id;
  SetActiveRow(std::move(next_active_row_id));
  selected_row_ids_ = std::move(next_selected_row_ids);
}
void AuxOrganizationTreeView::OnPageChanged(const std::string& id) {
  if (!ready_) return;
  // A refresh on its way, or held back by a drag, reads every page anyway.
  if (refresh_queued_ || refresh_pending_ || (drag_ && drag_->moved) || holding_drop_) {
    QueueRefresh();
    return;
  }
  const auto* snapshot = Snapshot();
  if (!snapshot || snapshot->revision != rendered_revision_ ||
      window_->ActiveSpaceId() != rendered_space_) {
    QueueRefresh();
    return;
  }
  // A closed record's page shows as a recovery row, read only as the list
  // is laid out.
  if (const auto entry = snapshot->entries.find(id);
      has_recovery_rows_ && (entry == snapshot->entries.end() || entry->second.archived)) {
    QueueRefresh();
    return;
  }
  if (auto* row = RowFor(id)) {
    if (!row->UpdatePage(*snapshot)) QueueRefresh();
    return;
  }
  // A secondary pane of a split row is indexed under its primary pane's ID.
  if (auto* controller = browser_ ? AuxOrganizationWindowController::FromBrowser(browser_.get()) : nullptr) {
    for (const auto& member : controller->SplitMembers(id)) {
      if (auto* row = RowFor(member); row && row->Shows(id)) {
        if (!row->UpdatePage(*snapshot)) QueueRefresh();
        return;
      }
    }
    return;
  }
  for (const auto& [row_id, row] : row_by_id_) {
    if (row->Shows(id) && !row->UpdatePage(*snapshot)) {
      QueueRefresh();
      return;
    }
  }
}
void AuxOrganizationTreeView::Refresh() {
  refresh_queued_ = false;
  // A same-window profile switch changes whose marks these are.
  if (browser_ && browser_->GetProfile() != collection_marks_profile_.get()) {
    collection_marks_ = {};
    live_marks_ = {};
    favicon_cache_.clear();
    collection_marks_profile_ = browser_->GetProfile()->GetWeakPtr();
    if (auto* shared = AuxSharedCollections::For(browser_->GetProfile()))
      collection_marks_ = shared->Observe(
          base::BindRepeating(&AuxOrganizationTreeView::QueueRefresh, weak_.GetWeakPtr()));
    if (auto* live = AuxLiveFolders::For(browser_->GetProfile()))
      live_marks_ = live->Observe(
          base::BindRepeating(&AuxOrganizationTreeView::QueueRefresh, weak_.GetWeakPtr()));
    live_switch_.Reset();
    live_switch_.Init(browser_->GetProfile()->GetPrefs());
    live_switch_.Add(experiments::kLiveFoldersPref,
                     base::BindRepeating(&AuxOrganizationTreeView::LiveFoldersSwitched,
                                         base::Unretained(this)));
  }
  if (auto* identity = !identity_changed_ && browser_ ? AuxAgentIdentity::FromBrowser(browser_.get()) : nullptr)
    identity_changed_ = identity->RegisterChanged(base::BindRepeating(
        &AuxOrganizationTreeView::UpdateWorkingMarks, weak_.GetWeakPtr()));
  // A row being dragged keeps the list as it is; it catches up the moment the
  // drag ends. A name being edited doesn't: the other rows stay current, and
  // the row being renamed keeps its field (Update leaves an editing title be).
  if ((drag_ && drag_->moved) || external_drop_ || holding_drop_) {
    refresh_pending_ = true;
    return;
  }
  refresh_pending_ = false;
  BindScrollObserver();
  const auto alive = weak_.GetWeakPtr();
  {
  // Prevent scroll callbacks (e.g. FocusRow / StartInlineRename) from
  // re-entering SyncViewport() while Refresh() holds row pointers.
  base::AutoReset<bool> syncing(&syncing_viewport_, true);
  // Where each materialized row shows now: the ones that stay go on from there.
  std::map<std::string, int> shown;
  std::map<std::string, int> insets;
  const int shown_height = height();
  const size_t prev_count = items_.size();
  if (IsDrawn()) {
    for (const auto& [id, row] : row_by_id_) {
      shown[id] = row->shown_top();
      insets[id] = row->shown_inset();
    }
  }
  auto* owner = browser_
                    ? organization::OrganizationProfileServiceFactory::GetForProfileIfExists(
                          browser_->GetProfile())
                    : nullptr;
  const bool is_preview = owner && !owner->model() && owner->preview_snapshot() != nullptr;
  const auto* snapshot = DisplaySnapshot();
  std::string effective_space = window_->ActiveSpaceId();
  if (is_preview && snapshot && !snapshot->spaces.contains(effective_space)) {
    if (const auto* geom = owner->preview_geometry();
        geom && snapshot->spaces.contains(geom->active_space_id)) {
      effective_space = geom->active_space_id;
    } else if (!snapshot->spaces.empty()) {
      const organization::Space* first_space = nullptr;
      for (const auto& [space_id, space] : snapshot->spaces) {
        if (!first_space || space.order < first_space->order ||
            (space.order == first_space->order && space.id < first_space->id)) {
          first_space = &space;
        }
      }
      if (first_space) {
        effective_space = first_space->id;
      }
    }
  }
  const bool next_ready =
      snapshot &&
      (is_preview || window_->IsProjectionReady()) &&
      (scope_ == Scope::kPinnedFolders || snapshot->spaces.contains(effective_space));
  const bool was_preview = rendering_preview_;
  rendering_preview_ = is_preview && next_ready;
  const bool changed = ready_ != next_ready;
  ready_ = next_ready;
  // A toggle's own state lasts until its save is answered (ToggleFolder),
  // or its folder is gone.
  if (snapshot) {
    std::erase_if(collapse_override_, [&](const auto& item) {
      const auto found = snapshot->entries.find(item.first);
      return found == snapshot->entries.end() || found->second.archived;
    });
  }
  // Rows come and go with motion only in the list as it was: not as it first
  // fills, nor while reconciling from a first-frame preview snapshot, nor when
  // the window turns to another Space.
  const std::string motion = std::exchange(folder_motion_, std::string());
  const bool animate = IsDrawn() && !shown.empty() && ready_ && !changed &&
      !was_preview && !rendering_preview_ &&
      rendered_space_ == effective_space &&
      gfx::Animation::ShouldRenderRichAnimation() && !gfx::Animation::PrefersReducedMotion();
  auto* controller = browser_ ? AuxOrganizationWindowController::FromBrowser(browser_.get()) : nullptr;
  auto* strip = browser_ ? browser_->GetTabStripModel() : nullptr;
  // Pre-collect multi-selected logical IDs once in O(K) instead of querying
  // TabStripModel for every row of a 500-tab list.
  std::set<std::string> multi_selected;
  if (scope_ == Scope::kActiveSpace && controller && strip &&
      strip->selection_model().size() > 1) {
    for (tabs::TabInterface* tab : strip->selection_model().selected_tabs()) {
      auto* contents = tab ? tab->GetContents() : nullptr;
      if (!contents) continue;
      if (const auto id = GetRememberedPinnedTabEntryId(*contents);
          id && controller->IsLogicalTabSelected(*id)) {
        multi_selected.insert(*id);
      }
    }
  }
  std::vector<RowItem> next_items;
  std::unordered_map<std::string, size_t> next_index_by_id;
  std::vector<std::string> next_visible;
  std::string next_active_row_id;
  std::set<std::string> next_selected_row_ids;
  bool next_has_recovery_rows = false;
  if (ready_) {
    struct Pending { std::string id; int depth; };
    std::vector<Pending> pending;
    const auto scope = scope_ == Scope::kPinnedFolders ? organization::PinScope(effective_space) : effective_space;
    const auto& children = Children(*snapshot, false).Of(scope, "");
    pending.reserve(children.size());
    next_items.reserve(children.size());
    next_visible.reserve(children.size());
    next_index_by_id.reserve(children.size());
    for (auto it = children.rbegin(); it != children.rend(); ++it) {
      if (scope_ != Scope::kPinnedFolders || snapshot->entries.at(*it).kind == organization::EntryKind::kFolder)
        pending.push_back({*it, 0});
    }
    const auto selected_id = window_->SelectedLogicalTabId();
    std::set<std::string> merged;
    while (!pending.empty()) {
      auto item = std::move(pending.back()); pending.pop_back();
      const auto& entry = snapshot->entries.at(item.id);
      if (!entry.archived && entry.kind == organization::EntryKind::kTab) {
        if (rendering_preview_) {
          if (controller && !controller->ShouldDisplayPreviewEntry(entry)) continue;
        } else if (!window_->ShouldDisplayLogicalEntry(item.id)) {
          continue;
        }
      }
      if ((!merged.empty() && merged.contains(item.id)) ||
          (!closing_.empty() && closing_.contains(item.id))) {
        continue;
      }
      // A split occupies a single row whether it contains
      // two, three or four panes.
      std::string partner_id;
      std::vector<std::string> more_ids;
      bool active = selected_id == item.id;
      if (!rendering_preview_ && entry.kind == organization::EntryKind::kTab && controller) {
        for (const auto& other : controller->SplitMembers(item.id)) {
          if (!snapshot->entries.contains(other) || snapshot->entries.at(other).archived ||
              (!closing_.empty() && closing_.contains(other)) ||
              !window_->ShouldDisplayLogicalEntry(other) ||
              snapshot->entries.at(other).space_id != entry.space_id)
            continue;
          if (partner_id.empty()) partner_id = other;
          else more_ids.push_back(other);
          merged.insert(other);
          active |= selected_id == other;
        }
      }
      const bool selected = entry.kind == organization::EntryKind::kTab &&
          !multi_selected.empty() && multi_selected.contains(item.id);
      const bool is_folder = entry.kind == organization::EntryKind::kFolder;
      const bool is_collapsed = is_folder && Collapsed(entry);
      RowItem row_item;
      row_item.id = entry.id;
      row_item.folder = is_folder;
      row_item.collapsed = is_collapsed;
      row_item.depth = item.depth;
      row_item.active = active;
      row_item.selected = selected && !active;
      row_item.partner_id = std::move(partner_id);
      row_item.more_ids = std::move(more_ids);
      if (row_item.active) next_active_row_id = row_item.id;
      if (row_item.selected) next_selected_row_ids.insert(row_item.id);
      next_index_by_id.emplace(row_item.id, next_items.size());
      next_visible.push_back(row_item.id);
      next_items.push_back(std::move(row_item));
      if (is_folder && !is_collapsed) {
        const auto& nested = Children(*snapshot, false).Of(entry.space_id, entry.id);
        for (auto it = nested.rbegin(); it != nested.rend(); ++it) pending.push_back({*it, item.depth + 1});
      } else if (is_folder && !selected_id.empty()) {
        // A collapsed folder still shows the tab you're on inside it.
        const auto inside = snapshot->entries.find(selected_id);
        for (auto parent = inside == snapshot->entries.end() ? std::string() : inside->second.parent_id;
             !parent.empty();) {
          if (parent == entry.id) {
            // Keep the active descendant in the same projection as its
            // split partner so only the first of them gets a row.
            if (!inside->second.archived)
              pending.push_back({selected_id, item.depth + 1});
            break;
          }
          const auto up = snapshot->entries.find(parent);
          parent = up == snapshot->entries.end() ? std::string() : up->second.parent_id;
        }
      }
    }
    if (scope_ != Scope::kPinnedFolders && controller) {
      for (const auto& recovery : controller->RecoveryEntries()) {
        const GURL page(recovery.current_url);
        // An empty New Tab has nothing to recover.
        if (recovery.space_id != scope || closing_.contains(recovery.id) ||
            (page.SchemeIs(content::kChromeUIScheme) &&
             (page.host() == "newtab" || page.host() == "new-tab-page"))) continue;
        RowItem row_item;
        row_item.id = recovery.id;
        row_item.recovery = true;
        row_item.active = controller->IsRecoveryActive(recovery.id);
        row_item.synthetic_entry = recovery;
        next_has_recovery_rows = true;
        if (row_item.active) next_active_row_id = row_item.id;
        next_index_by_id.emplace(row_item.id, next_items.size());
        next_visible.push_back(row_item.id);
        next_items.push_back(std::move(row_item));
      }
      for (tabs::TabInterface* ghost_tab : controller->GhostTabs()) {
        auto* contents = ghost_tab ? ghost_tab->GetContents() : nullptr;
        if (!contents) continue;
        const std::string ghost_id =
            AuxOrganizationWindowController::GhostRowId(ghost_tab->GetHandle());
        if (closing_.contains(ghost_id)) continue;
        organization::Entry ghost_entry;
        ghost_entry.id = ghost_id;
        ghost_entry.kind = organization::EntryKind::kTab;
        ghost_entry.space_id = scope;
        const GURL& visible_url = contents->GetVisibleURL();
        const GURL& url = visible_url.is_valid() ? visible_url : contents->GetLastCommittedURL();
        ghost_entry.current_url = url.spec();
        ghost_entry.title = base::UTF16ToUTF8(contents->GetTitle());
        if (ghost_entry.title.empty()) ghost_entry.title = ghost_entry.current_url;
        RowItem row_item;
        row_item.id = ghost_id;
        row_item.ghost = true;
        row_item.active = controller->IsGhostActive(ghost_id);
        row_item.synthetic_entry = std::move(ghost_entry);
        if (row_item.active) next_active_row_id = row_item.id;
        next_index_by_id.emplace(row_item.id, next_items.size());
        next_visible.push_back(row_item.id);
        next_items.push_back(std::move(row_item));
      }
    }
  }
  // Resolve the keyboard Tab stop before choosing pinned rows so it stays
  // materialized even when scrolled outside the viewport.
  if (!next_index_by_id.contains(tab_stop_)) {
    tab_stop_.clear();
    if (!next_active_row_id.empty() && next_index_by_id.contains(next_active_row_id)) {
      tab_stop_ = next_active_row_id;
    } else if (!next_visible.empty()) {
      tab_stop_ = next_visible.front();
    }
  }
  const int row_height = aux::frame_metrics::RowHeight();
  virtual_list_math::RowLayout next_layout(
      next_items.size(), row_height, kSidebarRowGap, kFolderTabInset,
      [&](size_t i) { return next_items[i].depth > 0; });
  const bool reshaped = next_visible != visible_ || next_layout != layout_;
  const auto next_range = ComputeTargetRange(next_layout, /*force=*/false);
  const auto pinned = CollectPinnedIndices(next_index_by_id);
  const auto target_indices = virtual_list_math::MaterializedIndices(
      next_range, next_items.size(), pinned);
  // Materialize only the visible viewport + overscan + pinned rows; update
  // surviving rows in place so hover, focus and active animations persist.
  std::map<std::string, raw_ptr<OrganizationTreeRow>> next;
  std::vector<OrganizationTreeRow*> created;
  const auto* collections = browser_ ? AuxSharedCollections::For(browser_->GetProfile()) : nullptr;
  const auto* live = browser_ ? AuxLiveFolders::For(browser_->GetProfile()) : nullptr;
  bool rows_mutated = false;
  size_t child_index = 0;
  for (size_t i : target_indices) {
    const RowItem& item = next_items[i];
    auto found = row_by_id_.find(item.id);
    OrganizationTreeRow* row = found != row_by_id_.end() && found->second->folder() == item.folder
        ? found->second.get() : nullptr;
    if (row) {
      row_by_id_.erase(found);
    } else {
      row = rows_->AddChildViewAt(std::make_unique<OrganizationTreeRow>(
          weak_.GetWeakPtr(), item.id, item.folder, !item.collapsed), child_index);
      rows_mutated = true;
      if (const auto prev = index_by_id_.find(item.id); prev != index_by_id_.end()) {
        // Already existed offscreen: glide from its prior logical slot instead
        // of fading in as a brand-new tab.
        if (animate && !shown.contains(item.id)) {
          shown[item.id] = layout_.Top(prev->second);
        }
      } else {
        created.push_back(row);
      }
    }
    if (rows_->GetIndexOf(row) != child_index) {
      rows_->ReorderChildView(row, child_index);
      rows_mutated = true;
    }
    ++child_index;
    row->ClearDrag();
    row->MarkDrop(false);
    ConfigureRow(*row, item, i, next_items.size(), snapshot, controller, collections, live);
    if (rows_->width() > 0 && row->bounds().IsEmpty()) {
      row->SetBoundsRect(next_layout.Bounds(i, rows_->width()));
    }
    next[item.id] = row;
  }
  // Whatever is left in `row_by_id_` either left the list (FadeOut if onscreen)
  // or scrolled outside the materialized window (evict immediately without fade).
  std::set<std::string> closing_block;
  int block_top = 0, block_height = 0;
  if (const auto folder = next.find(motion); animate && folder != next.end()) {
    if (const auto old_folder = index_by_id_.find(motion);
        old_folder != index_by_id_.end() && old_folder->second < items_.size()) {
      const int folder_depth = items_[old_folder->second].depth;
      block_top = folder->second->bounds().bottom();
      for (size_t k = old_folder->second + 1; k < items_.size(); ++k) {
        if (items_[k].depth <= folder_depth) break;
        if (next_index_by_id.contains(items_[k].id)) continue;
        closing_block.insert(items_[k].id);
        const int bottom = layout_.Top(k + 1) - kSidebarRowGap;
        block_height = std::max(block_height, bottom - block_top);
      }
    }
  }
  views::View* sidebar = this;
  while (sidebar && !views::IsViewClass<VerticalTabStripRegionView>(sidebar))
    sidebar = sidebar->parent();
  for (auto& [id, row] : row_by_id_) {
    OrganizationTreeRow* outgoing = row.ExtractAsDangling();
    rows_mutated = true;
    // Still exists in the list, just scrolled outside the viewport buffer.
    if (next_index_by_id.contains(id)) {
      rows_->RemoveChildViewT(outgoing);
      continue;
    }
    const bool closed = ready_ && !outgoing->folder() &&
        (closing_.contains(id) || (snapshot->entries.contains(id) && snapshot->entries.at(id).archived));
    const bool seen = sidebar && outgoing->IsDrawn() &&
        !outgoing->VisibleBoundsAt(outgoing->shown_top() - outgoing->y()).IsEmpty() &&
        gfx::Animation::ShouldRenderRichAnimation() && !gfx::Animation::PrefersReducedMotion();
    if (seen && closing_block.contains(id) && block_height > 0) {
      // Gone before the rows below reach it.
      const double covered = 1.0 - (outgoing->y() - block_top + 0.4 * outgoing->height()) / block_height;
      outgoing->FadeOut(*sidebar, base::TimeDelta(),
                        std::max(TimeAtProgress(covered, kFolderMotion), base::Milliseconds(60)));
    } else if (seen && (closed || animate)) {
      outgoing->FadeOut(*sidebar);
    } else {
      rows_->RemoveChildViewT(outgoing);
    }
  }
  row_by_id_ = std::move(next);
  items_ = std::move(next_items);
  layout_ = std::move(next_layout);
  index_by_id_ = std::move(next_index_by_id);
  materialized_range_ = next_range;
  rendered_revision_ = ready_ && snapshot ? snapshot->revision : 0;
  rendered_space_ = ready_ ? effective_space : std::string();
  active_logical_id_ = ready_ ? window_->SelectedLogicalTabId() : std::string();
  SetActiveRow(std::move(next_active_row_id));
  selected_row_ids_ = std::move(next_selected_row_ids);
  has_recovery_rows_ = next_has_recovery_rows;
  // Rows that only repainted (an icon, a load, sound) leave the list's size
  // and every row's place as they were.
  visible_ = std::move(next_visible);
  if (!index_by_id_.contains(hovered_row_)) hovered_row_.clear();
  UpdateTabStop();
  if (!pending_rename_.empty() && index_by_id_.contains(pending_rename_))
    StartInlineRename(std::exchange(pending_rename_, std::string()));
  if (!pending_focus_.empty()) FocusRow(std::exchange(pending_focus_, std::string()));
  if (changed && ready_changed_) ready_changed_.Run(ready_);
  // A row going into or out of a folder can keep its place in the list.
  const bool indented = std::ranges::any_of(row_by_id_, [&](const auto& item) {
    const auto before = insets.find(item.first);
    return before != insets.end() && before->second != item.second->TargetInset();
  });
  if (!alive) return;
  // The box follows the rows: at once when they stay put, else frame by frame
  // on the list's motion (MotionTick), so a folder's box opens and closes
  // with its rows.
  if (!(reshaped || indented)) {
    if (rows_mutated) rows_->InvalidateLayout();
    UpdateFolderBox();
  } else {
    // A list that changes without motion (it first fills, or the window turns
    // to another Space) takes its new height at once.
    height_from_ = animate ? std::optional<int>(shown_height) : std::nullopt;
    rows_->InvalidateLayout();
    PreferredSizeChanged();
    if (IsDrawn())
      SettleRows(shown, insets, prev_count != items_.size(),
                 animate ? created : std::vector<OrganizationTreeRow*>(), motion);
    else
      EndMotion();
  }
  }
  // If FocusRow/StartInlineRename scrolled during Refresh(), sync the viewport now.
  if (alive && ready_ && !items_.empty() && !holding_drop_ &&
      scope_ != Scope::kPinnedFolders) {
    SyncViewport(/*force=*/false);
  }
  if (alive && ready_ && scope_ == Scope::kActiveSpace && !items_.empty() && IsDrawn()) {
    aux::RecordStartupMark(aux::StartupStage::kSidebarRowsDrawn);
  }
}
void AuxOrganizationTreeView::SettleRows(const std::map<std::string, int>& shown,
                                         const std::map<std::string, int>& insets,
                                         bool count_changed,
                                         const std::vector<OrganizationTreeRow*>& created,
                                         const std::string& motion) {
  // Laid out here rather than on the next frame, so a row that moved never
  // paints a frame at its new place before it starts on its way.
  rows_->DeprecatedLayoutImmediately();
  folding_folder_ = motion;
  const base::TimeDelta duration = GlideDuration(motion);
  const bool rich = gfx::Animation::ShouldRenderRichAnimation() &&
                    !gfx::Animation::PrefersReducedMotion();
  bool moved = count_changed;
  for (const auto& [id, row] : row_by_id_)
    if (const auto before = insets.find(id); before != insets.end())
      row->SlideIndent(before->second, duration);
  // Compute the enclosing clip viewport in `rows_`'s coordinates once (using
  // the scroll view or sidebar rather than `rows_`, whose height still holds
  // the pre-growth `shown_height` until the next layout pass).
  std::optional<gfx::RectF> viewport;
  if (auto* scroll = EnclosingScrollView(this); scroll && scroll->contents() &&
      scroll->contents()->Contains(rows_)) {
    gfx::RectF rect(scroll->GetVisibleRect());
    views::View::ConvertRectToTarget(scroll->contents(), rows_, &rect);
    viewport = rect;
  } else {
    for (views::View* ancestor = parent(); ancestor; ancestor = ancestor->parent()) {
      if (views::IsViewClass<VerticalTabStripRegionView>(ancestor)) {
        gfx::RectF rect(ancestor->GetVisibleBounds());
        views::View::ConvertRectToTarget(ancestor, rows_, &rect);
        viewport = rect;
        break;
      }
    }
  }
  const auto visible = [&](const OrganizationTreeRow& row, int offset) {
    if (!viewport) return true;
    const gfx::Rect placed = row.bounds();
    return gfx::RectF(placed).Intersects(*viewport) ||
           gfx::RectF(placed + gfx::Vector2d(0, offset)).Intersects(*viewport);
  };
  // Rows that stay go on from where they show, a fade under way included.
  base::TimeDelta span = height_from_ ? duration : base::TimeDelta();
  for (const auto& [id, row] : row_by_id_) {
    const auto before = shown.find(id);
    if (before == shown.end()) continue;
    const int offset = before->second - row->y();
    if (offset) moved = true;
    if (!rich) continue;
    // Only rows visible before or after the move need compositor layers and
    // per-frame settling; offscreen rows in large lists skip layer creation.
    if (!visible(*row, offset)) {
      row->EndSettle();
      continue;
    }
    row->Settle(offset, row->SettleOpacity(), base::TimeDelta(), duration);
    if (row->settling()) span = std::max(span, duration);
  }
  // Rows that came fade in where they rest. An opening folder's show as the
  // rows below slide off their places, top first, each settling a few points
  // down from under the one above.
  std::set<const OrganizationTreeRow*> opening;
  int block_top = 0, block_height = 0;
  if (const auto folder_idx = IndexOf(motion)) {
    const int folder_depth = items_[*folder_idx].depth;
    block_top = layout_.Top(*folder_idx) + frame_metrics::RowHeight();
    for (size_t k = *folder_idx + 1; k < items_.size(); ++k) {
      if (items_[k].depth <= folder_depth) break;
      const int bottom = layout_.Top(k + 1) - kSidebarRowGap;
      block_height = std::max(block_height, bottom - block_top);
      if (const auto* row = RowFor(items_[k].id);
          row && std::ranges::find(created, row) != created.end()) {
        opening.insert(row);
      }
    }
  }
  for (auto* row : rich ? created : std::vector<OrganizationTreeRow*>()) {
    base::TimeDelta delay;
    int dy = 0;
    if (opening.contains(row) && block_height > 0) {
      const double uncovered = (row->y() - block_top + 0.6 * row->height()) / block_height;
      delay = std::max(TimeAtProgress(uncovered, kFolderMotion) - kRowFade / 2, base::TimeDelta());
      dy = -6;
    } else if (moved && !row->active()) {
      delay = kRowGlide / 2;
    }
    if (!visible(*row, dy))
      continue;
    // A new active tab must be visible while the previous selection fades.
    const bool active_tab = row->active() && !opening.contains(row);
    row->Settle(dy, active_tab ? 0.65f : 0.f, delay, kRowFade);
    span = std::max(span, delay + kRowFade);
  }
  // One clock for all of it, from this frame.
  height_span_ = duration;
  motion_.Stop();
  if (span.is_positive()) {
    motion_span_ = span;
    motion_.SetDuration(span);
    motion_.Start();
    MotionTick();
  } else {
    EndMotion();
  }
  if (!moved || drag_) return;
  // The row on its way under the pointer shows its × from the start, so the
  // next click of a run of closes finds one (UpdateRowHover follows once the
  // rows rest). By where each row rests, not where the motion shows it, and
  // by the same test the pointer's own events use, so the row gap belongs to
  // a row here too.
  gfx::Point pointer = display::Screen::Get()->GetCursorScreenPoint();
  views::View::ConvertPointFromScreen(rows_, &pointer);
  for (const auto& [id, row] : row_by_id_)
    row->SetHovered(row->HitTestPoint(pointer - row->bounds().OffsetFromOrigin()));
}
base::TimeDelta AuxOrganizationTreeView::GlideDuration(const std::string& motion) const {
  return index_by_id_.contains(motion) ? kFolderMotion : kRowGlide;
}
base::TimeDelta AuxOrganizationTreeView::MotionElapsed() const {
  return motion_.is_animating() ? motion_span_ * motion_.GetCurrentValue() : motion_span_;
}
int AuxOrganizationTreeView::ListHeight(int rest) const {
  if (!height_from_ || !motion_.is_animating()) return rest;
  const double done = height_span_.is_positive()
      ? std::min(MotionElapsed() / height_span_, 1.0) : 1.0;
  return gfx::Tween::LinearIntValueBetween(
      gfx::Tween::CalculateValue(kFolderTween, done), *height_from_, rest);
}
gfx::Size AuxOrganizationTreeView::CalculatePreferredSize(const views::SizeBounds& available) const {
  gfx::Size size = views::View::CalculatePreferredSize(available);
  size.set_height(ListHeight(size.height()));
  return size;
}
void AuxOrganizationTreeView::MotionTick() {
  const base::TimeDelta elapsed = MotionElapsed();
  for (const auto& [id, row] : row_by_id_) row->Present(elapsed);
  if (height_from_) PreferredSizeChanged();
  if (!drag_ || !drag_->moved) UpdateFolderBox(base::TimeDelta());
  rows_->Refill();
}
void AuxOrganizationTreeView::EndMotion() {
  folding_folder_.clear();
  motion_.Stop();
  for (const auto& [id, row] : row_by_id_) row->EndSettle();
  if (std::exchange(height_from_, std::nullopt)) PreferredSizeChanged();
  if (!drag_ || !drag_->moved) UpdateFolderBox(base::TimeDelta());
  rows_->Refill();
}
void AuxOrganizationTreeView::AnimationProgressed(
    const gfx::Animation* animation) {
  if (animation == &external_slot_anim_) {
    rows_->InvalidateLayout();
    PreferredSizeChanged();
    return;
  }
  MotionTick();
}
void AuxOrganizationTreeView::AnimationEnded(const gfx::Animation* animation) {
  if (animation == &external_slot_anim_) {
    rows_->InvalidateLayout();
    PreferredSizeChanged();
    return;
  }
  EndMotion();
  // Nothing tells a row the pointer is over it when the row is what moved.
  UpdateRowHover();
}
void AuxOrganizationTreeView::RowHoverChanged(const std::string& id, bool hovered) {
  if (hovered) hovered_row_ = id;
  else if (hovered_row_ == id) hovered_row_.clear();
  UpdateFolderBox();
}
void AuxOrganizationTreeView::UpdateFolderBox(base::TimeDelta duration) {
  // The outermost open folder owns the tint for all its visible descendants.
  // Geometry follows the rows during expansion, including virtualized rows.
  std::vector<gfx::Rect> groups;
  std::optional<gfx::Rect> hover;
  const int height = aux::frame_metrics::RowHeight();
  for (size_t begin = 0; begin < items_.size();) {
    const auto& item = items_[begin];
    if (!item.folder || (item.collapsed && item.id != hovered_row_ &&
                         item.id != folding_folder_)) {
      ++begin;
      continue;
    }
    size_t end = begin + 1;
    while (end < items_.size() && items_[end].depth > item.depth) ++end;
    const auto* first = RowFor(item.id);
    const int top = first ? first->shown_top()
                          : layout_.Top(begin);
    const auto* next = end < items_.size() ? RowFor(items_[end].id) : nullptr;
    const int bottom = end == items_.size()
        ? ListHeight(layout_.Total())
        : (next ? next->glide_top() : layout_.Top(end))
              - kSidebarRowGap;
    const gfx::Rect bounds(0, top, rows_->width(), std::max(0, bottom - top));
    if (!item.collapsed || (item.id == folding_folder_ && bounds.height() > height)) {
      if (!bounds.IsEmpty()) groups.push_back(bounds);
    } else if (!hover || item.id == folding_folder_) {
      hover = bounds;
    }
    begin = end;
  }
  rows_->SetExpandedGroups(std::move(groups), hover);
  rows_->SetBox(hover, duration);
}
void AuxOrganizationTreeView::UpdateRowHover() {
  // Nothing tells a row the pointer is over it when the row is what moved, and
  // the next click would miss its ×. The move also brings Views up to date.
  auto* widget = GetWidget();
  if (drag_ || !widget) return;
  const bool here = PointerOverWindow(*widget);
  for (const auto& [id, row] : row_by_id_) row->SetHovered(here && row->IsMouseHovered());
  if (here) widget->SynthesizeMouseMoveEvent();
}
void AuxOrganizationTreeView::UpdateTabStop() {
  // One row in the list takes Tab focus: the one last focused, else the tab
  // you're on, else the first. Arrow keys move between rows.
  if (!index_by_id_.contains(tab_stop_)) {
    tab_stop_.clear();
    if (!active_row_id_.empty() && index_by_id_.contains(active_row_id_)) {
      tab_stop_ = active_row_id_;
    } else if (!visible_.empty()) {
      tab_stop_ = visible_.front();
    }
  }
  if (!tab_stop_.empty() && !row_by_id_.contains(tab_stop_)) {
    EnsureRow(tab_stop_);
  }
  for (const auto& [id, row] : row_by_id_)
    row->SetFocusBehavior(id == tab_stop_ ? FocusBehavior::ALWAYS : FocusBehavior::ACCESSIBLE_ONLY);
}
void AuxOrganizationTreeView::FocusRow(const std::string& id) {
  const auto idx = IndexOf(id);
  if (!idx) return;
  tab_stop_ = id;
  auto* row = EnsureRow(id);
  if (!row) return;
  UpdateTabStop();
  row->RequestFocus();
  rows_->ScrollRectToVisible(layout_.Bounds(*idx, std::max(1, rows_->width())));
  OnViewportChanged();
}
void AuxOrganizationTreeView::Status(std::u16string message, std::string undo_token) {
  status_undo_token_ = std::move(undo_token);
  status_message_ = std::move(message);
  ShowStatus();
  if (status_message_.empty()) { status_timer_.Stop(); return; }
  status_timer_.Start(FROM_HERE, status_undo_token_.empty() ? base::Seconds(4) : base::Seconds(8),
      base::BindOnce(&AuxOrganizationTreeView::Status, base::Unretained(this), std::u16string(), std::string()));
}
void AuxOrganizationTreeView::ShowStatus() {
  if (!toast_) return;
  if (status_message_.empty() || status_muted_) return toast_->Hide(this);
  toast_->Show(this, status_message_, status_undo_token_.empty() ? base::RepeatingClosure()
      : base::BindRepeating(&AuxOrganizationTreeView::UndoNote, weak_.GetWeakPtr()));
}
void AuxOrganizationTreeView::SetStatusMuted(bool muted) {
  if (status_muted_ == muted) return;
  status_muted_ = muted;
  ShowStatus();
}
void AuxOrganizationTreeView::SetToast(AuxSidebarToast* toast) {
  if (toast_ && toast_ != toast) toast_->Hide(this);
  toast_ = toast;
  ShowStatus();
}
void AuxOrganizationTreeView::UndoLast() {
  auto* owner = browser_ ? organization::OrganizationProfileServiceFactory::GetForProfileIfExists(browser_->GetProfile()) : nullptr;
  if (owner && owner->model()) Undo(owner->model()->LastUndoToken());
}
void AuxOrganizationTreeView::UndoNote() {
  if (status_undo_token_.empty()) return;
  // The note goes with the change it offered back.
  std::string token = std::exchange(status_undo_token_, std::string());
  Status(std::u16string());
  Undo(std::move(token));
}
void AuxOrganizationTreeView::Undo(std::string token) {
  // The change the person saw, undone once a save in flight has landed.
  RunOrganizationUndo(browser_, std::move(token), base::BindOnce(
      [](base::WeakPtr<AuxOrganizationTreeView> view, organization::CommitResult result) {
        if (view) view->Status(OrganizationErrorMessage(result.error));
      }, weak_.GetWeakPtr()));
}
void AuxOrganizationTreeView::ApplyAll(std::vector<organization::Command> commands,
                                       base::OnceCallback<void(bool)> done) {
  if (!browser_) return;
  // Waits out a save already in flight rather than refusing the person's action.
  RunOrganizationCommands(browser_, std::move(commands), base::BindOnce(
      [](base::WeakPtr<AuxOrganizationTreeView> view, base::OnceCallback<void(bool)> done,
         organization::CommitResult result) {
        if (view) view->Status(OrganizationErrorMessage(result.error));
        if (done) std::move(done).Run(result.error == organization::Error::kNone);
      }, weak_.GetWeakPtr(), std::move(done)));
}
void AuxOrganizationTreeView::Apply(organization::Command command) {
  std::vector<organization::Command> commands;
  commands.push_back(std::move(command));
  ApplyAll(std::move(commands));
}
void AuxOrganizationTreeView::Activate(const std::string& id) {
  if (IsGhostRow(id) && browser_) {
    if (auto* controller = AuxOrganizationWindowController::FromBrowser(browser_.get()))
      controller->ActivateGhost(id);
    return;
  }
  if (IsRecovery(id) && browser_) {
    if (auto* controller = AuxOrganizationWindowController::FromBrowser(browser_.get())) controller->ActivateRecovery(id);
    return;
  }
  const auto* snapshot = DisplaySnapshot(); if (!snapshot) return;
  auto found = snapshot->entries.find(id); if (found == snapshot->entries.end()) return;
  if (rendering_preview_) {
    if (found->second.kind == organization::EntryKind::kTab) {
      pending_preview_open_id_ = id;
    }
    return;
  }
  if (found->second.kind == organization::EntryKind::kFolder) { ToggleFolder(id); return; }
  window_->OpenLogicalTab(id, base::BindOnce([](base::WeakPtr<AuxOrganizationTreeView> view, bool success) {
    if (view && !success) view->Status(l10n_util::GetStringUTF16(IDS_AUX_ORG_OPEN_FAILED));
  }, weak_.GetWeakPtr()));
}
void AuxOrganizationTreeView::ToggleFolder(const std::string& id) {
  const auto* snapshot = Snapshot(); if (!snapshot) return;
  const auto found = snapshot->entries.find(id);
  if (found == snapshot->entries.end() || found->second.kind != organization::EntryKind::kFolder ||
      found->second.archived) return;
  // It opens or closes at once, as the save goes on behind it; a refused
  // save turns it back.
  const bool collapse = !Collapsed(found->second);
  const uint64_t toggle = ++last_toggle_;
  collapse_override_[id] = {collapse, toggle};
  folder_motion_ = id;
  Refresh();
  organization::Command command; command.action = organization::Action::kSetFolderCollapsed;
  command.id = id; command.value = collapse;
  std::vector<organization::Command> commands;
  commands.push_back(std::move(command));
  ApplyAll(std::move(commands), base::BindOnce(
      [](base::WeakPtr<AuxOrganizationTreeView> view, std::string id, uint64_t toggle, bool saved) {
        // Only the newest toggle's answer ends the override: an older save
        // landing while a quick second toggle is on its way changes nothing.
        if (!view) return;
        const auto found = view->collapse_override_.find(id);
        if (found == view->collapse_override_.end() || found->second.toggle != toggle) return;
        view->collapse_override_.erase(found);
        if (saved) return;
        // Refused: the folder goes back to its saved state.
        view->folder_motion_ = id;
        view->Refresh();
      }, weak_.GetWeakPtr(), id, toggle));
}
bool AuxOrganizationTreeView::Collapsed(const organization::Entry& entry) const {
  const auto found = collapse_override_.find(entry.id);
  return found != collapse_override_.end() ? found->second.collapsed : entry.collapsed;
}
void AuxOrganizationTreeView::NewFolder() {
  CreateFolder(scope_ == Scope::kPinnedFolders ? organization::PinScope(window_->ActiveSpaceId()) : window_->ActiveSpaceId(), "", 0, {});
}
void AuxOrganizationTreeView::CreateFolder(const std::string& space, const std::string& parent,
                                           uint64_t index, std::vector<std::string> contents) {
  organization::Command create;
  create.action = organization::Action::kCreateFolder;
  create.id = base::Uuid::GenerateRandomV4().AsLowercaseString();
  create.space_id = space; create.parent_id = parent; create.index = index;
  create.title = base::UTF16ToUTF8(l10n_util::GetStringUTF16(IDS_AUX_NEW_FOLDER));
  const auto folder = create.id;
  std::vector<organization::Command> commands;
  commands.push_back(std::move(create));
  uint64_t inside = 0;
  for (const auto& id : contents) {
    organization::Command move; move.action = organization::Action::kMoveEntry;
    move.id = id; move.space_id = space; move.parent_id = folder; move.index = inside++;
    commands.push_back(std::move(move));
  }
  // Named in place once its row shows up.
  pending_rename_ = folder;
  ApplyAll(std::move(commands), base::BindOnce(
      [](base::WeakPtr<AuxOrganizationTreeView> view, std::string folder, bool success) {
        if (view && !success && view->pending_rename_ == folder) view->pending_rename_.clear();
      }, weak_.GetWeakPtr(), folder));
}
bool AuxOrganizationTreeView::SecondPress(const std::string& id, const ui::MouseEvent& event) {
  // The first click opens the tab and can change its row, so the pair is
  // matched here by row and time as well as by the event's own count.
  const base::TimeTicks now = base::TimeTicks::Now();
  // Only on the same row: a row that slid under the pointer after a close is
  // not being double-clicked.
  const bool second = id == last_press_id_ &&
      (event.GetClickCount() == 2 || now - last_press_ < base::Milliseconds(500));
  last_press_id_ = second ? std::string() : id;
  last_press_ = now;
  return second;
}
void AuxOrganizationTreeView::BeginInlineRename(const std::string& id) {
  if (!GetWidget()) return;
  // The click that started a double-click opens the tab, and the page takes
  // focus once it shows; edit after that so the field keeps it.
  rename_monitor_ = views::EventMonitor::CreateApplicationMonitor(
      this, GetWidget()->GetNativeWindow(),
      {ui::EventType::kMousePressed, ui::EventType::kKeyPressed});
  rename_delay_.Start(FROM_HERE, base::Milliseconds(250),
      base::BindOnce(&AuxOrganizationTreeView::StartInlineRename, weak_.GetWeakPtr(), id));
}
void AuxOrganizationTreeView::OnEvent(const ui::Event& event) {
  // A new click or Escape during the focus handoff supersedes the rename.
  if (event.IsKeyEvent() && event.AsKeyEvent()->key_code() != ui::VKEY_ESCAPE) return;
  rename_delay_.Stop();
  rename_monitor_.reset();
}
void AuxOrganizationTreeView::StartInlineRename(const std::string& id) {
  rename_delay_.Stop();
  rename_monitor_.reset();
  if (!renaming_.empty()) return;
  const auto idx = IndexOf(id);
  if (!idx) return;
  // Pin `id` before scrolling so synchronous ScrollRectToVisible callbacks
  // cannot evict `row` before BeginEditing runs.
  renaming_ = id;
  auto* row = EnsureRow(id);
  if (!row) {
    renaming_.clear();
    return;
  }
  rows_->ScrollRectToVisible(layout_.Bounds(*idx, std::max(1, rows_->width())));
  OnViewportChanged();
  row = RowFor(id);
  if (!row) {
    renaming_.clear();
    return;
  }
  row->BeginEditing(base::BindOnce(
      [](base::WeakPtr<AuxOrganizationTreeView> view, std::string id, std::u16string original,
         std::optional<std::u16string> name) {
        if (!view) return;
        view->renaming_.clear();
        if (name) view->CommitRename(id, std::move(original), std::move(*name));
        view->QueueRefresh();
      }, weak_.GetWeakPtr(), id, row->title()));
}
void AuxOrganizationTreeView::CommitRename(const std::string& id, std::u16string original,
                                           std::u16string name) {
  const auto* snapshot = Snapshot();
  if (!snapshot) return;
  const auto found = snapshot->entries.find(id);
  if (found == snapshot->entries.end() || found->second.archived) return;
  base::TrimWhitespace(name, base::TRIM_ALL, &name);
  if (name.size() > kMaxNameLength) name.resize(kMaxNameLength);
  // Leaving the field as it was changes nothing, even when the shown title
  // came from the page rather than a name you chose.
  if (name == original) return;
  organization::Command command;
  command.action = organization::Action::kRenameEntry;
  command.id = id; command.index = kEnd;
  command.space_id = found->second.space_id; command.parent_id = found->second.parent_id;
  if (name.empty()) {
    // An empty name goes back to the page's own title; folders keep theirs.
    if (found->second.kind != organization::EntryKind::kTab ||
        found->second.title_mode != organization::TitleMode::kManual) return;
    command.title_mode = organization::TitleMode::kAutomatic;
  } else {
    command.title = base::UTF16ToUTF8(name);
  }
  Apply(std::move(command));
}
void AuxOrganizationTreeView::Move(const std::string& id, const std::string& space,
    const std::string& parent, uint64_t index) {
  MoveAll({id}, space, parent, index);
}
void AuxOrganizationTreeView::MoveAll(const std::vector<std::string>& ids, const std::string& space,
    const std::string& parent, uint64_t index) {
  std::vector<organization::Command> commands;
  for (const auto& id : ids) {
    organization::Command command; command.action = organization::Action::kMoveEntry;
    command.id = id; command.space_id = space; command.parent_id = parent;
    command.index = index == kEnd ? kEnd : index + commands.size();
    commands.push_back(std::move(command));
  }
  ApplyAll(std::move(commands));
}
std::vector<std::string> AuxOrganizationTreeView::SelectionFor(const std::string& id) const {
  // A row inside a Cmd- or Shift-selection speaks for the whole selection.
  auto* controller = browser_ ? AuxOrganizationWindowController::FromBrowser(browser_.get()) : nullptr;
  if (!controller || !controller->IsLogicalTabSelected(id)) return {id};
  std::vector<std::string> ids;
  for (const auto& visible : visible_)
    if (controller->IsLogicalTabSelected(visible)) ids.push_back(visible);
  return ids.empty() ? std::vector<std::string>{id} : ids;
}
// Moving a split's single displayed row into a folder moves the pages
// represented by that row. Do not broaden close, share or archive selections.
std::vector<std::string> AuxOrganizationTreeView::FolderSelection(
    const std::string& id) const {
  std::vector<std::string> ids;
  for (const auto& row : SelectionFor(id)) {
    ids.push_back(row);
    const auto index = index_by_id_.find(row);
    if (index == index_by_id_.end()) continue;
    const auto& item = items_[index->second];
    if (!item.partner_id.empty()) ids.push_back(item.partner_id);
    ids.insert(ids.end(), item.more_ids.begin(), item.more_ids.end());
  }
  return ids;
}

// Each nested folder is its own set of pages. Opening a folder never pulls
// in a sibling, an archived page or a page from another window's split.
std::vector<std::string> AuxOrganizationTreeView::FolderTabs(
    const std::string& folder) const {
  const auto* snapshot = Snapshot();
  if (!snapshot) return {};
  const auto found = snapshot->entries.find(folder);
  if (found == snapshot->entries.end() || found->second.archived ||
      found->second.kind != organization::EntryKind::kFolder) return {};
  const auto scope = scope_ == Scope::kPinnedFolders
                         ? organization::PinScope(window_->ActiveSpaceId())
                         : window_->ActiveSpaceId();
  if (found->second.space_id != scope) return {};
  auto ids = organization::OrderedChildren(*snapshot, scope, folder);
  std::erase_if(ids, [&](const auto& id) {
    return snapshot->entries.at(id).kind != organization::EntryKind::kTab;
  });
  return ids;
}

void AuxOrganizationTreeView::OpenFolderSplit(
    std::string folder, std::vector<std::string> ids, size_t next, bool opened) {
  if (!browser_) return;
  if (!opened || ids.size() < 2 || ids.size() > split_tabs::SplitPaneTree::kMaxPanes ||
      ids != FolderTabs(folder)) {
    Status(l10n_util::GetStringUTF16(IDS_AUX_ORG_SPLIT_FAILED));
    return;
  }
  auto* model = browser_->GetTabStripModel();
  const auto find = [model](const std::string& id) -> tabs::TabInterface* {
    for (auto* tab : *model) {
      if (tab->GetContents() && GetRememberedPinnedTabEntryId(*tab->GetContents()) == id)
        return tab;
    }
    return nullptr;
  };
  // Reuse the actual pages. Loading a missing one can wait for an in-flight
  // save, so re-check the folder and reacquire all handles after each load.
  while (next < ids.size()) {
    const std::string id = ids[next++];
    if (find(id)) continue;
    window_->OpenLogicalTab(id, base::BindOnce(
        &AuxOrganizationTreeView::OpenFolderSplit, weak_.GetWeakPtr(),
        std::move(folder), std::move(ids), next));
    return;
  }
  std::vector<tabs::TabHandle> pages;
  tabs::TabInterface* anchor = nullptr;
  const auto fail = [this] { Status(l10n_util::GetStringUTF16(IDS_AUX_ORG_SPLIT_FAILED)); };
  for (const auto& id : ids) {
    auto* tab = find(id);
    if (!tab) return fail();
    if (tab->IsSplit()) {
      if (anchor && tab->GetSplit() != anchor->GetSplit()) return fail();
      anchor = tab;
    }
    pages.push_back(tab->GetHandle());
  }
  // Preserve existing layouts. Never detach unrelated panes to make room.
  if (anchor) {
    for (auto* member : model->GetSplitData(*anchor->GetSplit())->ListTabs()) {
      if (!std::ranges::contains(pages, member->GetHandle())) return fail();
    }
  } else {
    anchor = pages.front().Get();
  }
  for (const auto& handle : pages) {
    auto* tab = handle.Get();
    if (tab != anchor && !tab->IsSplit() && !CanJoinNativeSplit(*browser_, anchor, tab))
      return fail();
  }
  const auto target = anchor->GetHandle();
  const auto alive = weak_.GetWeakPtr();
  for (const auto& handle : pages) {
    auto* tab = handle.Get();
    if (!tab || !target.Get()) return fail();
    if (tab == target.Get() || tab->IsSplit()) continue;
    const bool joined = AppendDeskPane(*browser_, target.Get(), tab);
    if (!alive || !browser_) return;
    if (!joined) return fail();
  }
  const auto* snapshot = Snapshot();
  if (snapshot && snapshot->entries.contains(folder) && Collapsed(snapshot->entries.at(folder)))
    ToggleFolder(folder);
  if (alive && browser_ && pages.front().Get()) {
    const int index = model->GetIndexOfTab(pages.front().Get());
    if (index >= 0) model->ActivateTabAt(index);
  }
}

std::vector<std::string> AuxOrganizationTreeView::SiblingTabs(const std::string& id, bool after_only) const {
  std::vector<std::string> tabs;
  const auto* snapshot = Snapshot();
  if (!snapshot || !snapshot->entries.contains(id)) return tabs;
  const auto& entry = snapshot->entries.at(id);
  bool past = false;
  for (const auto& sibling : organization::OrderedChildren(*snapshot, entry.space_id, entry.parent_id)) {
    if (sibling == id) { past = true; continue; }
    if ((after_only && !past) || snapshot->entries.at(sibling).kind != organization::EntryKind::kTab) continue;
    if (index_by_id_.contains(sibling)) tabs.push_back(sibling);
  }
  return tabs;
}
void AuxOrganizationTreeView::ContextMenu(const std::string& id, const gfx::Point& point,
    base::RepeatingClosure back_to_pinned, base::ScopedClosureRunner closed,
    ui::mojom::MenuSourceType source) {
  if (!browser_ || !GetWidget()) return;
  const auto* snapshot = Snapshot(); if (!snapshot) return;
  // The menu takes over from the row's card, as a press on Chrome's tabs
  // hides theirs (TabView::OnMousePressed); the menu never sends the row the
  // mouse's exit that would.
  HideHoverCard();
  runner_.reset(); move_targets_.clear(); space_targets_.clear();
  menu_entry_ = id;
  menu_back_ = std::move(back_to_pinned);
  menu_ = std::make_unique<ui::SimpleMenuModel>(this);
  auto run = [&] {
    menu_closed_ = std::move(closed);
    runner_ = std::make_unique<ActionMenu>(menu_.get());
    runner_->Run(GetWidget(), gfx::Rect(point, gfx::Size()), source);
  };
  if (IsGhostRow(id)) {
    auto* controller = AuxOrganizationWindowController::FromBrowser(browser_.get());
    tabs::TabInterface* ghost_tab = controller ? controller->GhostTabForRowId(id) : nullptr;
    content::WebContents* contents = ghost_tab ? ghost_tab->GetContents() : nullptr;
    if (!ghost_tab || !contents) return;
    menu_->AddItemWithStringId(kOpenNormally, IDS_AUX_GHOST_OPEN_NORMALLY);
    menu_->AddSeparator(ui::NORMAL_SEPARATOR);
    menu_->AddItemWithStringId(kCopyLink, IDS_AUX_ORG_COPY_LINK);
    menu_->AddItemWithStringId(kDuplicate, IDS_TAB_CXMENU_DUPLICATE);
    menu_->AddItemWithStringId(kReload, IDS_TAB_CXMENU_RELOAD);
    menu_->AddItemWithStringId(kMute, contents->IsAudioMuted() ? IDS_AUX_ORG_UNMUTE_TAB
                                                               : IDS_AUX_ORG_MUTE_TAB);
    menu_->AddSeparator(ui::NORMAL_SEPARATOR);
    menu_->AddItemWithStringId(kCloseView, IDS_TAB_CXMENU_CLOSETAB);
    run();
    return;
  }
  if (IsRecovery(id)) {
    auto* controller = AuxOrganizationWindowController::FromBrowser(browser_.get());
    const auto recoveries = controller ? controller->RecoveryEntries() : std::vector<organization::Entry>();
    if (std::ranges::none_of(recoveries, [&](const auto& row) { return row.id == id; })) return;
    menu_->AddItem(kKeepIndependentCopy, l10n_util::GetStringUTF16(IDS_AUX_ORG_KEEP_INDEPENDENT_COPY));
    menu_->AddItem(kCloseView, l10n_util::GetStringUTF16(IDS_AUX_ORG_CLOSE_VIEW));
    run(); return;
  }
  const auto found = snapshot->entries.find(id);
  if (found == snapshot->entries.end()) return;
  const auto& entry = found->second;
  if (entry.archived) return;
  const bool tab = entry.kind == organization::EntryKind::kTab;
  auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get());
  auto* contents = window ? window->LoadedContents(id) : nullptr;
  if (menu_back_) {
    menu_->AddItemWithStringId(kBackToPinned, IDS_AUX_PIN_BACK_TO_PINNED_PAGE);
    menu_->AddSeparator(ui::NORMAL_SEPARATOR);
  }
  auto* collections = AuxSharedCollections::For(browser_->GetProfile());
  if (tab) {
    menu_->AddItemWithStringId(kCopyLink, IDS_AUX_ORG_COPY_LINK);
    // A tab inside a selection shares the selection, as a snapshot.
    if (const size_t selected = SelectionFor(id).size(); collections && selected >= 2)
      menu_->AddItem(kShareTabs, l10n_util::GetPluralStringFUTF16(IDS_AUX_SHARE_TABS,
                                                                  static_cast<int>(selected)));
    menu_->AddItemWithStringId(kDuplicate, IDS_TAB_CXMENU_DUPLICATE);
    menu_->AddItemWithStringId(kReload, IDS_TAB_CXMENU_RELOAD);
    if (contents)
      menu_->AddItemWithStringId(kMute, contents->IsAudioMuted() ? IDS_AUX_ORG_UNMUTE_TAB : IDS_AUX_ORG_MUTE_TAB);
    // A split shows as one row: Undo split puts its two tabs back side by side in the list.
    auto* live = window ? window->LiveTabForLogicalId(id) : nullptr;
    if (live && live->IsSplit())
      menu_->AddItemWithStringId(kUndoSplit, IDS_AUX_ORG_UNDO_SPLIT);
    else if (window_->SelectedLogicalTabId() != id && !window_->SelectedLogicalTabId().empty())
      menu_->AddItemWithStringId(kSplitWithCurrent, IDS_AUX_ORG_SPLIT_WITH_CURRENT);
    // "Install as app…" or "Open in Gmail": the tab as an app of its own, loaded or not.
    if (const std::u16string app = PageAppMenuTitle(*browser_, GURL(entry.current_url), contents);
        !app.empty()) {
      menu_->AddItem(kInstallApp, app);
    }
    // Beside "Open in Gmail": "Uninstall Gmail…".
    if (const auto app = GetPageAppId(*browser_, GURL(entry.current_url), contents)) {
      if (const std::u16string title = UninstallAppMenuTitle(browser_->GetProfile(), *app);
          !title.empty()) {
        menu_->AddItem(kUninstallApp, title);
      }
    }
    menu_->AddSeparator(ui::NORMAL_SEPARATOR);
  }
  if (!tab) {
    const size_t count = FolderTabs(id).size();
    if (count >= 2 && count <= split_tabs::SplitPaneTree::kMaxPanes) {
      menu_->AddItemWithStringId(kOpenFolderSplit, IDS_AUX_OPEN_IN_SPLIT_VIEW);
      menu_->AddSeparator(ui::NORMAL_SEPARATOR);
    }
  }
  // A live folder's own items come first: they are what it is for.
  if (const auto* live = !tab ? AuxLiveFolders::For(browser_->GetProfile()) : nullptr;
      live && live->FolderMark(id)) {
    menu_->AddItemWithStringId(kRefreshLiveFolder, IDS_AUX_LIVE_FOLDER_REFRESH);
    menu_->AddItemWithStringId(kMarkLiveFolderRead, IDS_AUX_LIVE_FOLDER_MARK_ALL_READ);
    menu_->AddItemWithStringId(kEditLiveFolder, IDS_AUX_LIVE_FOLDER_EDIT);
    menu_->AddItemWithStringId(kStopLiveFolder, IDS_AUX_LIVE_FOLDER_STOP);
    menu_->AddSeparator(ui::NORMAL_SEPARATOR);
  }
  menu_->AddItemWithStringId(kPinToggle, organization::IsPin(entry) ? IDS_TAB_CXMENU_UNPIN_TAB : IDS_TAB_CXMENU_PIN_TAB);
  if (tab && outside_) menu_->AddItemWithStringId(kAddBookmark, IDS_AUX_ORG_ADD_TO_BOOKMARKS);
  // Move to another Space: every Space the person has, in any data group, in
  // the sidebar's order, each with its mark. Never the Space it's already in.
  move_menu_ = std::make_unique<ui::SimpleMenuModel>(this);
  {
    const SkColor ink = GetColorProvider()->GetColor(ui::kColorMenuItemForeground);
    for (auto& target : GetSpaceMoveTargets(*browser_, entry.id)) {
      move_menu_->AddItemWithIcon(
          kMoveTargetBase + static_cast<int>(space_targets_.size()), target.label,
          ui::ImageModel::FromImageSkia(SpaceMarkImage(target.space.icon, target.color, ink, 16)));
      space_targets_.push_back(std::move(target.space));
    }
  }
  if (move_menu_->GetItemCount())
    menu_->AddSubMenuWithStringId(kMoveToSpace, IDS_AUX_ORG_MOVE_TO_SPACE, move_menu_.get());
  // Add to a folder in the same Space, never itself or one inside it.
  folder_menu_ = std::make_unique<ui::SimpleMenuModel>(this);
  std::set<std::string> excluded{id};
  for (bool grew = true; grew;) {
    grew = false;
    for (const auto& [child_id, child] : snapshot->entries)
      if (excluded.contains(child.parent_id) && excluded.insert(child_id).second) grew = true;
  }
  // Every folder of this Space, pinned ones too, in the order the sidebar
  // shows them, each with its own icon.
  std::vector<const organization::Entry*> folders;
  const std::string space(organization::ScopeSpace(entry.space_id));
  const auto collect = [&](const auto& self, const std::string& scope, const std::string& parent) -> void {
    for (const auto& child : organization::OrderedChildren(*snapshot, scope, parent)) {
      const auto& folder = snapshot->entries.at(child);
      if (folder.kind != organization::EntryKind::kFolder || folder.archived || excluded.contains(child))
        continue;
      if (child != entry.parent_id) folders.push_back(&folder);
      self(self, scope, child);
    }
  };
  collect(collect, organization::PinScope(space), std::string());
  collect(collect, space, std::string());
  const SkColor folder_ink = GetColorProvider()->GetColor(ui::kColorMenuItemForeground);
  for (const auto* folder : folders) {
    folder_menu_->AddItemWithIcon(kFolderTargetBase + static_cast<int>(move_targets_.size()),
                                  base::UTF8ToUTF16(folder->title),
                                  AuxFolderImage(folder->icon, false, folder_ink));
    move_targets_.push_back({folder->space_id, folder->id});
  }
  if (!folders.empty()) folder_menu_->AddSeparator(ui::NORMAL_SEPARATOR);
  folder_menu_->AddItemWithStringId(kNewFolderWithTab, IDS_AUX_NEW_FOLDER);
  menu_->AddSubMenuWithStringId(kAddToFolder, IDS_AUX_ORG_ADD_TO_FOLDER, folder_menu_.get());
  menu_->AddSeparator(ui::NORMAL_SEPARATOR);
  menu_->AddItemWithStringId(kRename, IDS_AUX_RENAME);
  if (tab && entry.title_mode == organization::TitleMode::kManual)
    menu_->AddItemWithStringId(kResetName, IDS_AUX_ORG_RESET_NAME);
  if (!tab) menu_->AddItemWithStringId(kChangeFolderIcon, IDS_AUX_SPACE_CHANGE_ICON);
  if (!tab) menu_->AddItemWithStringId(kNewFolderInside, IDS_AUX_ORG_NEW_FOLDER_INSIDE);
  if (!organization::IsPin(entry)) menu_->AddCheckItem(kKeepInSpace, l10n_util::GetStringUTF16(IDS_AUX_ORG_KEEP_IN_SPACE));
  // A folder shares as a live link (Shared Collections).
  if (!tab && collections) {
    using Kind = AuxSharedCollections::Kind;
    menu_->AddSeparator(ui::NORMAL_SEPARATOR);
    for (const auto command : collections->CommandsFor(Kind::kFolder, id))
      menu_->AddItemWithStringId(MenuCommandFor(command),
                                 AuxSharedCollections::LabelFor(command, Kind::kFolder));
  }
  if (tab) {
    if (window && window->HasPendingSharedUpdate(id)) {
      menu_->AddItemWithStringId(kUseSharedUrl, IDS_AUX_ORG_USE_SHARED_URL);
      menu_->AddItemWithStringId(kKeepIndependentCopy, IDS_AUX_ORG_KEEP_INDEPENDENT_COPY);
    }
    menu_->AddSeparator(ui::NORMAL_SEPARATOR);
    if (contents) menu_->AddItemWithStringId(kUnload, IDS_AUX_ORG_CLOSE_VIEW_UNLOAD);
    if (!organization::IsPin(entry)) menu_->AddItemWithStringId(kArchive, IDS_AUX_ORG_CLOSE_EVERYWHERE);
    if (!SiblingTabs(id, true).empty()) menu_->AddItemWithStringId(kCloseBelow, IDS_TAB_CXMENU_CLOSETABSBELOW);
    if (!SiblingTabs(id, false).empty()) menu_->AddItemWithStringId(kCloseOthers, IDS_TAB_CXMENU_CLOSEOTHERTABS);
  } else {
    menu_->AddSeparator(ui::NORMAL_SEPARATOR);
    menu_->AddItemWithStringId(kDissolveFolder, IDS_AUX_ORG_REMOVE_FOLDER_KEEP_CONTENTS);
    menu_->AddItemWithStringId(kArchiveFolder, IDS_AUX_ORG_ARCHIVE_FOLDER);
  }
  menu_->AddSeparator(ui::NORMAL_SEPARATOR);
  menu_->AddItemWithStringId(kUndo, IDS_AUX_ORG_UNDO);
  run();
}
void AuxOrganizationTreeView::MenuClosed(ui::SimpleMenuModel* source) {
  if (source == menu_.get()) menu_closed_.RunAndReset();
}
bool AuxOrganizationTreeView::IsCommandIdChecked(int command) const {
  const auto* snapshot = Snapshot();
  return command == kKeepInSpace && snapshot && snapshot->entries.contains(menu_entry_) &&
      snapshot->entries.at(menu_entry_).keep_in_space;
}
bool AuxOrganizationTreeView::IsCommandIdEnabled(int command) const {
  if (command == kOpenNormally) {
    auto* controller = browser_ ? AuxOrganizationWindowController::FromBrowser(browser_.get()) : nullptr;
    const tabs::TabInterface* ghost_tab = controller ? controller->GhostTabForRowId(menu_entry_) : nullptr;
    return ghost_tab && aux::preview::CanOpenGhostNormally(*ghost_tab);
  }
  if (command == kMarkLiveFolderRead) {
    const auto* live = browser_ ? AuxLiveFolders::For(browser_->GetProfile()) : nullptr;
    return live && live->FolderHasUnread(menu_entry_);
  }
  if (command != kUndo || !browser_) return true;
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(browser_->GetProfile());
  return owner && owner->model() && !owner->model()->LastUndoToken().empty();
}
void AuxOrganizationTreeView::ExecuteCommand(int command, int) {
  const auto* snapshot = Snapshot(); if (!snapshot || !browser_) return;
  auto* controller = AuxOrganizationWindowController::FromBrowser(browser_.get());
  if (IsGhostRow(menu_entry_)) {
    if (!controller) return;
    tabs::TabInterface* ghost_tab = controller->GhostTabForRowId(menu_entry_);
    content::WebContents* contents = ghost_tab ? ghost_tab->GetContents() : nullptr;
    if (!ghost_tab || !contents) return;
    switch (command) {
      case kOpenNormally:
        controller->OpenGhostNormallyById(menu_entry_);
        return;
      case kCopyLink: {
        const GURL& visible = contents->GetVisibleURL();
        CopyLink(browser_.get(), visible.is_valid() ? visible : contents->GetLastCommittedURL());
        return;
      }
      case kDuplicate: {
        auto* strip = browser_->GetTabStripModel();
        const int idx = strip ? strip->GetIndexOfTab(ghost_tab) : TabStripModel::kNoTab;
        if (idx != TabStripModel::kNoTab) chrome::DuplicateTabAt(browser_.get(), idx);
        return;
      }
      case kReload:
        contents->GetController().Reload(content::ReloadType::NORMAL, true);
        return;
      case kMute:
        SetTabAudioMuted(contents, !contents->IsAudioMuted(),
                         TabMutedReason::kAudioIndicator, std::string());
        return;
      case kCloseView:
        CloseEntry(menu_entry_);
        return;
    }
    return;
  }
  if (command == kKeepIndependentCopy || command == kCloseView) {
    if (!controller) return;
    auto done = base::BindOnce([](base::WeakPtr<AuxOrganizationTreeView> view, bool keeping, bool success) {
      if (view && !success) view->Status(keeping
          ? l10n_util::GetStringUTF16(IDS_AUX_ORG_REBIND_FAILED)
          : l10n_util::GetStringUTF16(IDS_AUX_ORG_RECOVERY_RETAINED));
    }, weak_.GetWeakPtr(), command == kKeepIndependentCopy);
    if (command == kKeepIndependentCopy) controller->KeepIndependentCopy(menu_entry_, std::move(done));
    else controller->CloseRecovery(menu_entry_, std::move(done));
    return;
  }
  if (command == kUndo) {
    UndoLast();
    return;
  }
  // The menu acts on the entry it was opened for, as it is now. Unrelated
  // saves while the menu was open (a title, a page load) don't matter.
  const auto found = snapshot->entries.find(menu_entry_);
  if (found == snapshot->entries.end()) { Status(l10n_util::GetStringUTF16(IDS_AUX_ORG_LIST_CHANGED_MENU)); return; }
  const auto& entry = found->second;
  auto* row = EnsureRow(menu_entry_);
  auto* contents = controller ? controller->LoadedContents(menu_entry_) : nullptr;
  const GURL url(entry.current_url);
  switch (command) {
    case kBackToPinned:
      if (menu_back_) menu_back_.Run();
      return;
    case kCopyLink:
      CopyLink(browser_.get(), url);
      return;
    case kDuplicate:
      if (url.is_valid()) browser_->OpenGURL(url, WindowOpenDisposition::kNewForegroundTab);
      return;
    case kReload:
      if (contents) contents->GetController().Reload(content::ReloadType::NORMAL, true);
      else Activate(menu_entry_);
      return;
    case kMute:
      if (contents) SetTabAudioMuted(contents, !contents->IsAudioMuted(), TabMutedReason::kAudioIndicator, std::string());
      return;
    case kInstallApp:
      // The tab comes forward (loading if it was asleep), then its sheet
      // opens beside its row, or the page moves into its app's window.
      window_->OpenLogicalTab(menu_entry_, base::BindOnce(
          [](base::WeakPtr<AuxOrganizationTreeView> view, std::string id, bool success) {
            if (!view || !success || !view->browser_) return;
            auto* window = AuxOrganizationWindowController::FromBrowser(view->browser_.get());
            auto* contents = window ? window->LoadedContents(id) : nullptr;
            if (contents)
              InstallOrOpenPageAsApp(*view->browser_, *contents, view->EnsureRow(id),
                                     views::BubbleBorder::LEFT_TOP);
          },
          weak_.GetWeakPtr(), menu_entry_));
      return;
    case kUninstallApp:
      // The uninstall sheet asks first, beside the tab's row.
      if (const auto app = GetPageAppId(*browser_, url, contents)) {
        UninstallApp(*browser_, *app, webapps::WebappUninstallSource::kAppMenu,
                     EnsureRow(menu_entry_), views::BubbleBorder::LEFT_TOP);
      }
      return;
    case kOpenFolderSplit:
      OpenFolderSplit(menu_entry_, FolderTabs(menu_entry_), 0, true);
      return;
    case kUndoSplit: {
      auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get());
      auto* live = window ? window->LiveTabForLogicalId(menu_entry_) : nullptr;
      if (live && live->IsSplit() && browser_)
        browser_->GetTabStripModel()->RemoveSplit(*live->GetSplit());
      return;
    }
    case kSplitWithCurrent:
      window_->SplitLogicalTabs(menu_entry_, window_->SelectedLogicalTabId(), false, false,
          base::BindOnce([](base::WeakPtr<AuxOrganizationTreeView> view, bool success) {
            if (view && !success) view->Status(l10n_util::GetStringUTF16(IDS_AUX_ORG_SPLIT_FAILED));
          }, weak_.GetWeakPtr()));
      return;
    case kAddBookmark:
      if (outside_ && row) outside_->BookmarkRow(OutsideDragFor(*row));
      return;
    case kKeepInSpace: case kDissolveFolder: {
      organization::Command change; change.id = menu_entry_; change.index = kEnd;
      change.action = command == kKeepInSpace ? organization::Action::kSetKeepInSpace
                                              : organization::Action::kDissolveFolder;
      change.value = !entry.keep_in_space; Apply(std::move(change)); return;
    }
    case kArchiveFolder:
      if (controller) controller->ArchiveFolderAndContents(menu_entry_, base::BindOnce(
          [](base::WeakPtr<AuxOrganizationTreeView> view, bool success) {
            if (view && !success) view->Status(l10n_util::GetStringUTF16(IDS_AUX_ORG_FOLDER_ARCHIVE_FAILED));
          }, weak_.GetWeakPtr()));
      return;
    case kRename: BeginInlineRename(menu_entry_); return;
    case kChangeFolderIcon: {
      auto* folder_row = EnsureRow(menu_entry_);
      if (!folder_row) return;
      ShowAuxEmojiPicker(folder_row, base::BindOnce(
          [](base::WeakPtr<AuxOrganizationTreeView> view, std::string id, std::u16string icon) {
            if (!view) return;
            organization::Command change; change.action = organization::Action::kSetFolderIcon;
            change.id = std::move(id); change.icon = base::UTF16ToUTF8(icon);
            view->Apply(std::move(change));
          }, weak_.GetWeakPtr(), menu_entry_));
      return;
    }
    case kResetName: {
      organization::Command reset; reset.action = organization::Action::kRenameEntry;
      reset.id = menu_entry_; reset.index = kEnd; reset.space_id = entry.space_id; reset.parent_id = entry.parent_id;
      reset.title_mode = organization::TitleMode::kAutomatic;
      Apply(std::move(reset)); return;
    }
    case kNewFolderInside: CreateFolder(entry.space_id, entry.id, 0, {}); return;
    case kNewFolderWithTab: CreateFolder(entry.space_id, entry.parent_id, entry.order, FolderSelection(menu_entry_)); return;
    case kUnload:
      for (const auto& id : SelectionFor(menu_entry_))
        window_->UnloadLogicalTab(id, base::BindOnce([](base::WeakPtr<AuxOrganizationTreeView> view, bool success) {
          if (view && !success) view->Status(l10n_util::GetStringUTF16(IDS_AUX_ORG_UNLOAD_BLOCKED));
        }, weak_.GetWeakPtr()));
      return;
    case kUseSharedUrl:
      if (controller) controller->ApplyPendingSharedUpdate(menu_entry_, base::BindOnce(
          [](base::WeakPtr<AuxOrganizationTreeView> view, bool success) {
            if (view && !success) view->Status(l10n_util::GetStringUTF16(IDS_AUX_ORG_URL_RETAINED));
          }, weak_.GetWeakPtr()));
      return;
    case kPinToggle:
      MoveAll(SelectionFor(menu_entry_), organization::IsPin(entry) ? window_->ActiveSpaceId() : organization::PinScope(window_->ActiveSpaceId()), "", kEnd);
      return;
    case kArchive:
      if (controller) controller->ArchiveLogicalEntries(SelectionFor(menu_entry_), base::BindOnce(
          [](base::WeakPtr<AuxOrganizationTreeView> view, bool success) {
            if (view && !success) view->Status(l10n_util::GetStringUTF16(IDS_AUX_ORG_SHARED_CLOSE_FAILED));
          }, weak_.GetWeakPtr()));
      return;
    case kShareFolder: case kCopyShareLink: case kStopSharing: case kStopFollowing: {
      using Command = AuxSharedCollections::Command;
      auto* collections = AuxSharedCollections::For(browser_->GetProfile());
      if (!collections) return;
      const Command shared = command == kShareFolder     ? Command::kShare
                             : command == kCopyShareLink ? Command::kCopyLink
                             : command == kStopSharing   ? Command::kStopSharing
                                                         : Command::kStopFollowing;
      collections->Run(*browser_, shared, AuxSharedCollections::Kind::kFolder, menu_entry_,
                       EnsureRow(menu_entry_), views::BubbleBorder::LEFT_TOP);
      return;
    }
    case kRefreshLiveFolder: case kMarkLiveFolderRead: case kEditLiveFolder: case kStopLiveFolder: {
      auto* live = AuxLiveFolders::For(browser_->GetProfile());
      const auto* mark = live ? live->FolderMark(menu_entry_) : nullptr;
      if (!mark) return;
      // A copy: each action changes the marks.
      const std::string live_id = mark->id;
      if (command == kRefreshLiveFolder) live->Update(live_id);
      else if (command == kMarkLiveFolderRead) live->MarkAllRead(live_id);
      else if (command == kStopLiveFolder) live->StopUpdating(live_id);
      else OpenAccountRoute(*browser_, AuxLiveFolders::EditRoute(live_id));
      return;
    }
    case kShareTabs: {
      auto* collections = AuxSharedCollections::For(browser_->GetProfile());
      if (!collections) return;
      // The selection as it is now; the daemon keeps only web addresses.
      std::vector<AuxSharedCollections::Tab> tabs;
      for (const auto& selected : SelectionFor(menu_entry_)) {
        const auto item = snapshot->entries.find(selected);
        if (item == snapshot->entries.end() || item->second.kind != organization::EntryKind::kTab)
          continue;
        const auto shown = controller ? controller->EntryForDisplay(item->second) : item->second;
        tabs.push_back({base::UTF8ToUTF16(shown.title), shown.current_url});
      }
      const auto space = snapshot->spaces.find(std::string(organization::ScopeSpace(entry.space_id)));
      const std::u16string title = l10n_util::GetStringFUTF16(IDS_AUX_SHARE_TABS_TITLE,
          base::UTF8ToUTF16(space != snapshot->spaces.end() ? space->second.name : std::string()));
      collections->Share(*browser_, AuxSharedCollections::TabsSource(title, tabs));
      return;
    }
    case kCloseBelow: case kCloseOthers:
      for (const auto& id : SiblingTabs(menu_entry_, command == kCloseBelow)) CloseEntry(id);
      return;
  }
  if (command >= kFolderTargetBase) {
    const size_t index = static_cast<size_t>(command - kFolderTargetBase);
    if (index < move_targets_.size()) MoveAll(FolderSelection(menu_entry_), move_targets_[index].first, move_targets_[index].second, 0);
    return;
  }
  if (command >= kMoveTargetBase && static_cast<size_t>(command - kMoveTargetBase) < space_targets_.size()) {
    MoveOrganizationEntriesToSpace(browser_, SelectionFor(menu_entry_),
                                   space_targets_[command - kMoveTargetBase]);
  }
}
bool AuxOrganizationTreeView::Key(const std::string& id, const ui::KeyEvent& event) {
  const auto step_focus = [&](int step) {
    const auto current = std::ranges::find(visible_, id);
    if (current == visible_.end()) return;
    const int next = static_cast<int>(current - visible_.begin()) + step;
    if (next >= 0 && static_cast<size_t>(next) < visible_.size()) FocusRow(visible_[next]);
  };
  if (event.key_code() == ui::VKEY_HOME) { if (!visible_.empty()) FocusRow(visible_.front()); return true; }
  if (event.key_code() == ui::VKEY_END) { if (!visible_.empty()) FocusRow(visible_.back()); return true; }
  if (event.key_code() == ui::VKEY_APPS || (event.key_code() == ui::VKEY_F10 && event.IsShiftDown())) {
    if (auto* row = RowFor(id)) {
      gfx::Point point = row->GetLocalBounds().left_center();
      views::View::ConvertPointToScreen(row, &point);
      ContextMenu(id, point, {}, {}, ui::mojom::MenuSourceType::kKeyboard);
    }
    return true;
  }
  if (IsRecovery(id) || IsGhostRow(id)) {
    if (event.key_code() == ui::VKEY_RETURN || event.key_code() == ui::VKEY_SPACE) { Activate(id); return true; }
    if (IsGhostRow(id) && (event.key_code() == ui::VKEY_BACK || event.key_code() == ui::VKEY_DELETE)) {
      const auto current = std::ranges::find(visible_, id);
      if (current != visible_.end() && current + 1 != visible_.end()) pending_focus_ = *(current + 1);
      else if (current != visible_.begin()) pending_focus_ = *(current - 1);
      CloseEntry(id);
      return true;
    }
    if (event.key_code() == ui::VKEY_UP || event.key_code() == ui::VKEY_DOWN) {
      step_focus(event.key_code() == ui::VKEY_UP ? -1 : 1); return true;
    }
    return false;
  }
  const auto* snapshot = Snapshot(); if (!snapshot || !snapshot->entries.contains(id)) return false;
  const auto entry = snapshot->entries.at(id);
  if (event.key_code() == ui::VKEY_RETURN || event.key_code() == ui::VKEY_SPACE) { Activate(id); return true; }
  if (event.key_code() == ui::VKEY_F2) { BeginInlineRename(id); return true; }
  if (event.key_code() == ui::VKEY_ESCAPE) {
    if (!drag_) return false;
    CancelDrag(); return true;
  }
  if ((event.key_code() == ui::VKEY_BACK || event.key_code() == ui::VKEY_DELETE) &&
      entry.kind == organization::EntryKind::kTab) {
    // The keyboard stays in the list, on the row that takes this one's place.
    const auto current = std::ranges::find(visible_, id);
    if (current != visible_.end() && current + 1 != visible_.end()) pending_focus_ = *(current + 1);
    else if (current != visible_.begin()) pending_focus_ = *(current - 1);
    CloseSelection(id);
    return true;
  }
  if (event.key_code() == ui::VKEY_UP || event.key_code() == ui::VKEY_DOWN) {
    const int step = event.key_code() == ui::VKEY_UP ? -1 : 1;
    if (event.IsAltDown()) {
      const uint64_t index = step < 0 ? (entry.order ? entry.order - 1 : 0) : entry.order + 1;
      Move(id, entry.space_id, entry.parent_id, index); return true;
    }
    step_focus(step);
    return true;
  }
  if (event.key_code() == ui::VKEY_LEFT || event.key_code() == ui::VKEY_RIGHT) {
    const bool collapse =
        (event.key_code() == ui::VKEY_LEFT) != base::i18n::IsRTL();
    if (event.IsAltDown() && collapse && !entry.parent_id.empty()) {
      const auto& parent = snapshot->entries.at(entry.parent_id);
      Move(id, entry.space_id, parent.parent_id, parent.order + 1); return true;
    }
    if (entry.kind == organization::EntryKind::kFolder && Collapsed(entry) != collapse) {
      ToggleFolder(id);
    } else if (collapse && index_by_id_.contains(entry.parent_id)) {
      FocusRow(entry.parent_id);
    } else if (!collapse && entry.kind == organization::EntryKind::kFolder && !Collapsed(entry)) {
      const auto children = organization::OrderedChildren(*snapshot, entry.space_id, entry.id, entry.archived);
      if (!children.empty() && index_by_id_.contains(children.front())) FocusRow(children.front());
    }
    return true;
  }
  // Type to find: jumps to the next row whose name starts with what you type.
  const char16_t character = event.GetCharacter();
  if (character >= 0x20 && !event.IsCommandDown() && !event.IsControlDown() && !event.IsAltDown()) {
    const auto now = base::TimeTicks::Now();
    if (now - type_ahead_at_ > base::Seconds(1)) type_ahead_.clear();
    type_ahead_at_ = now;
    type_ahead_ += base::i18n::ToLower(std::u16string(1, character));
    auto* controller = browser_ ? AuxOrganizationWindowController::FromBrowser(browser_.get()) : nullptr;
    const auto current = IndexOf(id);
    const size_t start = current.value_or(0);
    for (size_t i = 0; i < items_.size(); ++i) {
      const auto& candidate = items_[(start + (type_ahead_.size() == 1 ? 1 : 0) + i) % items_.size()];
      if (base::i18n::ToLower(TitleForItem(candidate, snapshot, controller)).starts_with(type_ahead_)) {
        FocusRow(candidate.id); break;
      }
    }
    return true;
  }
  return false;
}
bool AuxOrganizationTreeView::AcceleratorPressed(const ui::Accelerator& accelerator) {
  if (accelerator.key_code() != ui::VKEY_ESCAPE || !drag_) return false;
  CancelDrag();
  return true;
}
void AuxOrganizationTreeView::ShowHoverCard(OrganizationTreeRow& row) {
  auto* controller = browser_ ? AuxOrganizationWindowController::FromBrowser(browser_.get()) : nullptr;
  // A pinned folder's page raises its web app preview while previews are on,
  // asleep or not.
  if (auto* previews = scope_ == Scope::kPinnedFolders && browser_ && row.IsValidHoverCardTarget()
                           ? AuxAppPreviewController::For(*browser_)
                           : nullptr) {
    if (hover_) hover_->UpdateHoverCard(nullptr, HoverCardUpdateType::kHover);
    AuxAppPreviewController::Target target;
    target.key = row.id();
    target.title = row.title();
    target.url = row.url();
    target.favicon = row.image();
    if (auto* tab = controller ? controller->LiveTabForLogicalId(row.id()) : nullptr)
      target.tab = tab->GetHandle();
    target.open = base::BindRepeating(&AuxOrganizationTreeView::Activate, weak_.GetWeakPtr(),
                                      row.id());
    row.YieldTooltipToHoverCard();
    previews->Hover(row, std::move(target));
    return;
  }
  if (!hover_) return;
  auto* tab = controller && row.IsValidHoverCardTarget()
      ? (IsGhostRow(row.id()) ? controller->GhostTabForRowId(row.id())
                              : controller->LiveTabForLogicalId(row.id()))
      : nullptr;
  if (!tab) { HideHoverCard(); return; }
  row.SetHoverCardTab(*tab);
  row.YieldTooltipToHoverCard();
  hover_->UpdateHoverCard(&row, HoverCardUpdateType::kHover);
  // One card at a time, once the ordinary card is up. Entering this row
  // doesn't put a preview away: the pointer may be crossing it on its way into
  // the card, and the pin's own exit has started the preview's grace. The
  // ordinary card waits the hover pause, which outlasts that grace
  // (aux_app_preview.cc), so only one shown at once takes over here.
  if (hover_->IsHoverCardShowingForTab(&row)) {
    if (auto* previews = browser_ ? AuxAppPreviewController::Get(*browser_) : nullptr)
      previews->Dismiss();
  }
}
void AuxOrganizationTreeView::HideHoverCard() {
  if (auto* previews = browser_ ? AuxAppPreviewController::Get(*browser_) : nullptr)
    previews->UnhoverWithin(*this);
  if (hover_) hover_->UpdateHoverCard(nullptr, HoverCardUpdateType::kHover);
}
void AuxOrganizationTreeView::BeginDrag(const std::string& id, const gfx::Point& point,
                                        std::string previous) {
  CancelDrag();
  // Recovery and Ghost rows don't move into folders or reorder in the saved tree.
  if (!browser_ || IsRecovery(id) || IsGhostRow(id)) return;
  if (previous == id) previous = LastUsedTabBesides(id);
  drag_ = Drag{.id = id, .origin = point, .previous = std::move(previous)};
}
std::string AuxOrganizationTreeView::LastUsedTabBesides(const std::string& id) const {
  // The tab showing can be carried onto its own page too: it splits with the
  // one used before it.
  const auto* snapshot = Snapshot();
  std::string best;
  uint64_t best_time = 0;
  if (!snapshot) return best;
  for (const auto& candidate : visible_) {
    const auto entry = snapshot->entries.find(candidate);
    if (candidate == id || entry == snapshot->entries.end() ||
        entry->second.kind != organization::EntryKind::kTab) continue;
    if (best.empty() || entry->second.last_active_unix_ms > best_time) {
      best = candidate;
      best_time = entry->second.last_active_unix_ms;
    }
  }
  return best;
}
void AuxOrganizationTreeView::ContinueDrag(const gfx::Point& point, bool alt) {
  // A click that wobbles a little is still a click.
  if (!drag_ || (!drag_->moved && !views::View::ExceededDragThreshold(point - drag_->origin))) return;
  auto* source = RowFor(drag_->id);
  const auto source_index = IndexOf(drag_->id);
  if (!source || !source_index) return;
  const int index = static_cast<int>(*source_index);
  const int count = static_cast<int>(items_.size());
  if (!drag_->moved) {
    AddAccelerator(ui::Accelerator(ui::VKEY_ESCAPE, ui::EF_NONE));
    HideHoverCard();
    // The drag starts over the row's own place.
    drag_->detent.slot = index;
  }
  last_drag_point_ = point;
  drag_->alt = alt;
  drag_->moved = true; drag_->target.clear(); drag_->edge = DropEdge::kNone; drag_->into = false;
  // Near the visible top or bottom of a long list, scroll it along; over
  // Bookmarks too, so a tab carried there reaches the ones scrolled away.
  if (auto* scroll = EnclosingScrollView(this)) {
    const gfx::Rect visible = scroll->GetBoundsInScreen();
    const bool near = point.x() >= visible.x() && point.x() < visible.right() &&
                      InAutoscrollBand(*scroll, point);
    if (near && !autoscroll_.IsRunning())
      autoscroll_.Start(FROM_HERE, base::Milliseconds(16), this, &AuxOrganizationTreeView::Autoscroll);
    else if (!near) autoscroll_.Stop();
  }
  // Out of the list, a tab can land on Bookmarks, Pins or the page.
  gfx::Rect list = rows_->GetBoundsInScreen();
  list.Outset(gfx::Outsets::VH(12, 0));
  if (outside_ && !list.Contains(point) &&
      outside_->UpdateOutsideDrop(OutsideDragFor(*source), point)) {
    drag_->outside = true;
    SetDetent({.outside = true});
    drag_->split_shown = false;
    split_arm_.Stop();
    drag_->split_candidate.clear();
    for (const auto& [id, row] : row_by_id_) row->MarkDrop(false);
    // It has left the list: the rows under its place close up.
    ShowDragGap(count, 0);
    return;
  }
  if (std::exchange(drag_->outside, false) && outside_) outside_->CancelOutsideDrop();
  // Rows are hit-tested at their resting slots, so neighbours sliding aside
  // never change the answer under a still pointer.
  const auto previous_edge = drag_->detent.slot == static_cast<int>(DropEdge::kLeft)
                                 ? DropEdge::kLeft : DropEdge::kRight;
  gfx::Point local = point, origin = drag_->origin;
  views::View::ConvertPointFromScreen(rows_, &local);
  views::View::ConvertPointFromScreen(rows_, &origin);
  int over = layout_.IndexAtY(local.y());
  // Well beside the sidebar, and not on a page it could split, there is
  // nowhere to land: the list closes back around the row's own place, and
  // letting go there puts it back.
  const gfx::Rect column = GetBoundsInScreen();
  if (point.x() < column.x() - kDragReach || point.x() >= column.right() + kDragReach) over = index;
  int gap = index;
  OrganizationTreeRow* highlight = nullptr;
  const auto* snapshot = Snapshot();
  bool armed_split = false;
  // A folder can't land inside itself: over its own contents it stays put.
  if (over != index && over >= 0 && static_cast<size_t>(over) < items_.size() &&
      snapshot && !IsWithin(*snapshot, items_[over].id, drag_->id)) {
    const std::string& over_id = items_[over].id;
    auto* row = EnsureRow(over_id);
    if (row) {
      const gfx::Rect bounds = layout_.Bounds(over, rows_->width());
      const int band = bounds.height() * 3 / 10;
      const bool same_split = drag_->split_shown && drag_->detent.into == over_id;
      // Once a split is visible, keep its target until the pointer actually
      // leaves the row. Entering still requires intent in the middle band.
      const bool middle = local.y() >= bounds.y() + band && local.y() < bounds.bottom() - band;
      const auto target = snapshot->entries.find(over_id);
      const auto dragged = snapshot->entries.find(drag_->id);
      drag_->target = over_id;
      const bool tabs = target != snapshot->entries.end() && dragged != snapshot->entries.end() &&
          target->second.kind == organization::EntryKind::kTab && dragged->second.kind == organization::EntryKind::kTab;
      if (tabs && (middle || (same_split && bounds.Contains(local)))) {
        // Onto a tab: after resting on it a moment (or with Option), the two
        // open side by side. Passing over just reorders.
        if (drag_->split_candidate != over_id) {
          drag_->split_candidate = over_id;
          drag_->split_since = base::TimeTicks::Now();
          split_arm_.Start(FROM_HERE, kSplitArmDelay, base::BindOnce(
              [](base::WeakPtr<AuxOrganizationTreeView> view) {
                if (view && view->drag_ && view->drag_->moved && !view->drag_->outside)
                  view->ContinueDrag(view->last_drag_point_, view->drag_->alt);
              }, weak_.GetWeakPtr()));
        }
        armed_split = alt || base::TimeTicks::Now() - drag_->split_since >= kSplitArmDelay;
      }
      if (armed_split) {
        // The side of the row under the pointer is the side the tab lands on.
        const bool leading = local.x() < bounds.CenterPoint().x();
        drag_->edge = leading ? DropEdge::kLeft : DropEdge::kRight;
        highlight = row;
        if (outside_ && (!same_split || previous_edge != drag_->edge)) {
          outside_->ShowTabSplit(OutsideDragFor(*row), leading);
          drag_->split_shown = true;
        }
      } else if (!tabs || !middle) {
        drag_->split_candidate.clear();
      }
      if (!armed_split && target != snapshot->entries.end() && target->second.kind == organization::EntryKind::kFolder &&
                 (middle || (!Collapsed(target->second) && local.y() >= bounds.CenterPoint().y()))) {
        drag_->into = true; highlight = row;
      } else if (armed_split || (tabs && middle)) {
        // On a tab's middle, where resting splits, the tab stays under the
        // pointer: the rows only make way past its near edge, so arming a split
        // or passing on doesn't slide it out from under the pointer and back.
        drag_->after = over < index;
        gap = over + (drag_->after ? 1 : 0);
      } else {
        drag_->after = local.y() >= bounds.CenterPoint().y();
        gap = over + (drag_->after ? 1 : 0);
      }
    }
  }
  if (!armed_split && drag_->target != drag_->split_candidate) {
    drag_->split_candidate.clear();
    split_arm_.Stop();
  }
  if (!armed_split && std::exchange(drag_->split_shown, false) && outside_) outside_->HideTabSplit();
  for (const auto& [id, row] : row_by_id_) row->MarkDrop(row == highlight, row == highlight ? drag_->edge : DropEdge::kNone);
  if (drag_->into || drag_->edge != DropEdge::kNone)
    SetDetent({.into = drag_->target, .slot = static_cast<int>(drag_->edge)});
  else
    SetDetent({.slot = drag_math::LandingSlot(index, gap)});
  ShowDragGap(gap, std::clamp(local.y() - origin.y(), -source->y(), rows_->height() - source->bounds().bottom()));
  if (outside_) outside_->CarryRow(OutsideDragFor(*source), point, drag_->into);
}
void AuxOrganizationTreeView::SetDetent(Drag::Detent detent) {
  if (detent == drag_->detent) return;
  // Aux: out of the list, into a folder or onto a tab to split with is a level
  // change on the trackpad; the next place in the list, or the split's other
  // side, an alignment. Out of the list, TabRowDropRouter feels the rest.
  const bool level = detent.outside != drag_->detent.outside || detent.into != drag_->detent.into;
  drag_->detent = std::move(detent);
  PerformHaptic(level ? Haptic::kLevelChange : Haptic::kAlignment);
}
void AuxOrganizationTreeView::Autoscroll() {
  auto* scroll = EnclosingScrollView(this);
  if (!drag_ || !drag_->moved || !scroll) { autoscroll_.Stop(); return; }
  if (!InAutoscrollBand(*scroll, last_drag_point_)) { autoscroll_.Stop(); return; }
  AutoscrollStep(*scroll, last_drag_point_);
  ContinueDrag(last_drag_point_, drag_->alt);
}
AuxOrganizationTreeView::OutsideDrag AuxOrganizationTreeView::OutsideDragFor(
    OrganizationTreeRow& row) const {
  gfx::Rect source = row.bounds();
  views::View::ConvertRectToScreen(rows_, &source);
  // A split row's title names both tabs; where it lands, it is its own tab.
  const auto* snapshot = Snapshot();
  const auto entry = snapshot ? snapshot->entries.find(row.id()) : decltype(snapshot->entries.end())();
  return {row.id(), row.url(),
          snapshot && entry != snapshot->entries.end() ? base::UTF8ToUTF16(entry->second.title) : row.title(),
          row.image(), source, drag_ ? drag_->previous : std::string(), row.folder()};
}
std::optional<std::string> AuxOrganizationTreeView::MarkFolderAt(std::optional<gfx::Point> screen_point) {
  std::optional<std::string> found;
  for (const auto& [id, row] : row_by_id_) {
    const bool over = screen_point && row->folder() && row->IsDrawn() &&
        row->GetBoundsInScreen().Contains(*screen_point);
    row->MarkDrop(over);
    if (over) found = id;
  }
  return found;
}
std::optional<AuxOrganizationTreeView::ExternalDropTarget>
AuxOrganizationTreeView::UpdateExternalDrop(const gfx::Point& screen_point) {
  const auto* snapshot = Snapshot();
  const std::string space_id = window_->ActiveSpaceId();
  if (scope_ != Scope::kActiveSpace || !ready_ || !snapshot ||
      space_id.empty() || items_.empty() || (drag_ && drag_->moved)) {
    ClearExternalDrop(false);
    return std::nullopt;
  }
  gfx::Point local = screen_point;
  views::View::ConvertPointFromScreen(rows_, &local);
  const int rest_height = layout_.Total();
  const auto top_level_count = [&]() -> uint64_t {
    return organization::OrderedChildren(*snapshot, space_id, "").size();
  };

  ExternalDrop next;
  next.target.space_id = space_id;
  size_t folder_row_index = 0;

  if (local.y() >= rest_height) {
    // Pointer is below the last resting tab: append at top level.
    next.target.parent_id.clear();
    next.target.index = top_level_count();
    next.target.into_folder = false;
    next.gap = static_cast<int>(items_.size());
  } else {
    const int over = layout_.IndexAtY(local.y());
    const std::string& over_id = items_[over].id;
    const auto found = snapshot->entries.find(over_id);
    if (found == snapshot->entries.end() || found->second.archived ||
        found->second.space_id != space_id) {
      // Synthetic row (ghost / recovery): append cleanly at top level.
      next.target.parent_id.clear();
      next.target.index = top_level_count();
      next.target.into_folder = false;
      next.gap = static_cast<int>(items_.size());
    } else {
      const auto& target = found->second;
      const gfx::Rect bounds = layout_.Bounds(over, rows_->width());
      if (target.kind == organization::EntryKind::kFolder) {
        const bool open = !Collapsed(target);
        const auto zone = drag_math::FolderZoneAt(bounds.y(), bounds.height(),
                                                  local.y(), open);
        if (zone == drag_math::FolderZone::kInto) {
          // Into a collapsed folder: leave collapsed and append at end;
          // into an open folder: insert at its top, matching internal drops.
          next.target.parent_id = target.id;
          next.target.index = open ? 0 : kEnd;
          next.target.into_folder = true;
          next.into = target.id;
          next.gap = -1;
          folder_row_index = static_cast<size_t>(over);
        } else if (zone == drag_math::FolderZone::kBefore) {
          next.target.parent_id = target.parent_id;
          next.target.index = target.order;
          next.target.into_folder = false;
          next.gap = over;
        } else {
          // After a closed folder: skip past any visible child (e.g. active tab).
          size_t after_gap = static_cast<size_t>(over) + 1;
          const int folder_depth = items_[over].depth;
          while (after_gap < items_.size() &&
                 items_[after_gap].depth > folder_depth) {
            ++after_gap;
          }
          next.target.parent_id = target.parent_id;
          next.target.index = target.order + 1;
          next.target.into_folder = false;
          next.gap = static_cast<int>(after_gap);
        }
      } else {
        const bool after = local.y() >= bounds.CenterPoint().y();
        next.target.parent_id = target.parent_id;
        next.target.index = target.order + (after ? 1 : 0);
        next.target.into_folder = false;
        next.gap = over + (after ? 1 : 0);
      }
    }
  }

  if (!next.target.into_folder)
    next.placement = layout_.Place(-1, next.gap, !next.target.parent_id.empty());
  const bool had_external = external_drop_.has_value();
  const double prev_extra = external_slot_anim_.GetCurrentValue();
  const bool want_extra_slot = !next.target.into_folder;
  const bool level_change = had_external &&
      (external_drop_->into != next.into ||
       external_drop_->target.parent_id != next.target.parent_id);
  const bool changed = !had_external || external_drop_->gap != next.gap || level_change;

  // Update state before layout so VirtualRowsLayout sees the current stride.
  external_drop_ = next;
  if (want_extra_slot) {
    if (prev_extra < 1.0) {
      external_slot_anim_.Reset(1.0);
      rows_->InvalidateLayout();
      PreferredSizeChanged();
      if (auto* widget = GetWidget()) {
        widget->LayoutRootViewIfNecessary();
      }
    }
  } else if (prev_extra > 0.0) {
    CollapseExternalSlot(/*animate=*/true);
  }

  if (next.target.into_folder) {
    EnsureRow(next.into);
  }
  for (const auto& [id, row] : row_by_id_) {
    row->MarkDrop(next.target.into_folder && id == next.into);
    row->SetDragShift(next.placement.Shift(static_cast<int>(row->logical_index())), true);
  }

  gfx::Rect slot_local;
  if (next.target.into_folder) {
    rows_->SetBox(std::nullopt);
    slot_local = layout_.Bounds(folder_row_index, rows_->width());
  } else {
    slot_local = layout_.Bounds(next.gap, rows_->width());
    slot_local.set_y(next.placement.top);
    rows_->SetBox(slot_local, base::Milliseconds(150), AuxFolderBox::Use::kSlot);
  }
  gfx::Rect slot_screen = slot_local;
  views::View::ConvertRectToScreen(rows_, &slot_screen);
  external_drop_->target.slot_screen = slot_screen;

  // Suppress the first kAlignment immediately after entering Tabs (which just
  // played kLevelChange): one tap on entry, then alignment/level on moves.
  if (had_external && changed) {
    PerformHaptic(level_change ? Haptic::kLevelChange : Haptic::kAlignment);
  }
  return external_drop_->target;
}

void AuxOrganizationTreeView::HoldExternalDrop() {
  if (!external_drop_) {
    return;
  }
  held_gap_ = external_drop_->placement;
  external_drop_.reset();
  for (const auto& [id, row] : row_by_id_) {
    row->MarkDrop(false);
  }
  holding_drop_ = true;
  held_entry_count_ = Snapshot() ? Snapshot()->entries.size() : 0;
  drop_hold_.Start(FROM_HERE, base::Milliseconds(600),
                   base::BindOnce(&AuxOrganizationTreeView::ReleaseDrop,
                                  base::Unretained(this)));
}

void AuxOrganizationTreeView::ClearExternalDrop(bool animate) {
  if (!external_drop_) {
    if (!animate && external_slot_anim_.GetCurrentValue() > 0.0) {
      CollapseExternalSlot(/*animate=*/false);
    }
    return;
  }
  external_drop_.reset();
  for (const auto& [id, row] : row_by_id_) {
    row->MarkDrop(false);
    row->SetDragShift(0, animate);
  }
  UpdateFolderBox(animate ? base::Milliseconds(150) : base::TimeDelta());
  if (external_slot_anim_.GetCurrentValue() > 0.0) {
    CollapseExternalSlot(animate);
  }
  if (std::exchange(refresh_pending_, false)) {
    QueueRefresh();
  }
}
int AuxOrganizationTreeView::ExternalSlotExtraHeight(int stride) const {
  const double value = external_slot_anim_.GetCurrentValue();
  return value > 0.0 ? static_cast<int>(std::lround(value * stride)) : 0;
}
void AuxOrganizationTreeView::CollapseExternalSlot(bool animate) {
  if (animate && gfx::Animation::ShouldRenderRichAnimation() &&
      !gfx::Animation::PrefersReducedMotion()) {
    external_slot_anim_.Hide();
  } else {
    external_slot_anim_.Reset(0.0);
    rows_->InvalidateLayout();
    PreferredSizeChanged();
  }
}
void AuxOrganizationTreeView::StepExternalSlotAnimForTesting(double value) {
  external_slot_anim_.SetCurrentValue(value);
  AnimationProgressed(&external_slot_anim_);
}
views::View* AuxOrganizationTreeView::rows_view_for_testing() const {
  return rows_;
}
void AuxOrganizationTreeView::ShowDragGap(int gap, int lift) {
  auto* source = drag_ ? RowFor(drag_->id) : nullptr;
  const auto source_index = drag_ ? IndexOf(drag_->id) : std::nullopt;
  if (!source || !source_index) return;
  const int index = static_cast<int>(*source_index);
  const int count = static_cast<int>(items_.size());
  // Over a tab it will split with, the row rests faded in the open slot the
  // rows have made beside that tab.
  const bool merging = drag_->edge != DropEdge::kNone;
  const int landing = drag_math::LandingSlot(index, gap);
  const auto target = IndexOf(drag_->target);
  const bool nested = !drag_->outside && items_[target.value_or(*source_index)].depth > 0;
  drag_->placement = layout_.Place(index, gap, nested);
  const int open_slot = drag_->placement.top - layout_.Top(index);
  for (const auto& [id, row] : row_by_id_) {
    const int i = static_cast<int>(row->logical_index());
    if (i == index) {
      // Its card carries it (CarryRow), so its own place is empty.
      if (outside_) { row->Ghost(merging ? 0.4f : 0.f, merging ? open_slot : 0); continue; }
      // It follows the pointer within the list, never past its edges, where
      // the list would cut it off.
      const int kept = std::clamp(lift, -row->y(), std::max(0, rows_->height() - row->bounds().bottom()));
      row->SetDragShift(merging ? open_slot : kept, merging);
      row->Lift(merging);
      continue;
    }
    row->SetDragShift(drag_->placement.Shift(i), true);
  }
  if (!outside_) return;
  // The place the row would take shows as a soft slot in the gap.
  if (drag_->outside || drag_->into || merging || landing < 0 || landing >= count)
    rows_->SetBox(std::nullopt);
  else {
    gfx::Rect slot = layout_.Bounds(landing, rows_->width());
    slot.set_y(drag_->placement.top);
    rows_->SetBox(slot, base::Milliseconds(150), AuxFolderBox::Use::kSlot);
  }
}
void AuxOrganizationTreeView::ResetDragVisuals(const std::string& awaiting) {
  if (drag_ && drag_->moved) return;
  for (const auto& [id, row] : row_by_id_) {
    row->MarkDrop(false);
    // The row whose card is on its way back to it shows once that lands.
    if (outside_ && id == awaiting) row->AwaitCard(0);
    else row->ClearDrag();
  }
  UpdateFolderBox();
}
void AuxOrganizationTreeView::LandCard(const std::string& id, int top, bool dropped) {
  if (!outside_) return;
  gfx::Rect bounds;
  if (const auto idx = IndexOf(id)) {
    bounds = layout_.Bounds(*idx, rows_->width());
    if (top >= 0) bounds.set_y(top);
    views::View::ConvertRectToScreen(rows_, &bounds);
  }
  outside_->LandRow(bounds, dropped, base::BindOnce(
      [](base::WeakPtr<AuxOrganizationTreeView> view, std::string id) {
        if (auto* row = view ? view->RowFor(id) : nullptr) row->Reveal();
      }, weak_.GetWeakPtr(), id));
}
void AuxOrganizationTreeView::CancelDrag() {
  if (drag_ && (drag_->outside || drag_->split_shown) && outside_) outside_->CancelOutsideDrop();
  const std::string moved = drag_ && drag_->moved ? drag_->id : std::string();
  drag_.reset();
  autoscroll_.Stop(); split_arm_.Stop();
  if (!moved.empty()) RemoveAccelerator(ui::Accelerator(ui::VKEY_ESCAPE, ui::EF_NONE));
  // Its card flies back to the row, which shows again once it is there.
  ResetDragVisuals(moved);
  if (!moved.empty()) LandCard(moved, -1, false);
  if (std::exchange(refresh_pending_, false)) QueueRefresh();
}
void AuxOrganizationTreeView::FinishDrag() {
  auto drag = std::move(drag_); drag_.reset();
  autoscroll_.Stop(); split_arm_.Stop();
  if (drag && drag->moved) RemoveAccelerator(ui::Accelerator(ui::VKEY_ESCAPE, ui::EF_NONE));
  if (drag && drag->split_shown && outside_) outside_->HideTabSplit();
  for (const auto& [id, row] : row_by_id_) row->MarkDrop(false);
  // The rows hold the dropped arrangement until its save lands, and then glide
  // the last of the way; a save that never answers lets go on its own.
  const auto settle = [&] {
    holding_drop_ = true;
    held_gap_ = drag->placement;
    drop_hold_.Start(FROM_HERE, base::Milliseconds(600),
        base::BindOnce(&AuxOrganizationTreeView::ReleaseDrop, base::Unretained(this)));
  };
  const auto* snapshot = Snapshot();
  if (drag && drag->outside && outside_) {
    bool leaves = false;
    if (auto* row = RowFor(drag->id)) {
      leaves = outside_->FinishOutsideDrop(OutsideDragFor(*row), base::BindOnce(
          [](base::WeakPtr<AuxOrganizationTreeView> view, std::string id, std::u16string message) {
            if (!view) return;
            view->Status(std::move(message));
            // It didn't go after all: its row comes back.
            if (view->closing_.erase(id)) view->QueueRefresh();
          }, weak_.GetWeakPtr(), drag->id));
    } else {
      outside_->CancelOutsideDrop();
      LandCard(drag->id, -1, false);
    }
    if (leaves) {
      // The row has gone where it was dropped. It leaves the list now, not a
      // moment later when the save lands, so it never shows in both places.
      closing_.insert(drag->id);
      closing_expiry_.Start(FROM_HERE, kCloseGrace, base::BindOnce(
          [](AuxOrganizationTreeView* view) { view->closing_.clear(); view->QueueRefresh(); },
          base::Unretained(this)));
    }
    ResetDragVisuals(); QueueRefresh(); return;
  }
  // Let go where nothing takes it: its card goes back to the row.
  const auto put_back = [&] {
    const std::string back = drag && drag->moved ? drag->id : std::string();
    ResetDragVisuals(back);
    if (!back.empty()) LandCard(back, -1, false);
    QueueRefresh();
  };
  if (!drag || !drag->moved || !snapshot || !snapshot->entries.contains(drag->target) ||
      !snapshot->entries.contains(drag->id)) { put_back(); return; }
  if (drag->edge != DropEdge::kNone) {
    settle();
    // The two open side by side: the drop lands with a tap.
    PerformHaptic(Haptic::kLevelChange);
    // The page shows the split; the card has nothing more to say.
    if (outside_) outside_->LandRow(gfx::Rect(), false, base::OnceClosure());
    const bool stacked = drag->edge == DropEdge::kTop || drag->edge == DropEdge::kBottom;
    const bool leading = drag->edge == DropEdge::kTop || drag->edge == DropEdge::kLeft;
    window_->SplitLogicalTabs(drag->id, drag->target, stacked, leading,
        base::BindOnce([](base::WeakPtr<AuxOrganizationTreeView> view, bool success) {
          if (!view) return;
          if (!success) view->Status(l10n_util::GetStringUTF16(IDS_AUX_ORG_SPLIT_FAILED));
          view->ReleaseDrop();
        }, weak_.GetWeakPtr()));
    return;
  }
  const auto& target = snapshot->entries.at(drag->target);
  const auto& source = snapshot->entries.at(drag->id);
  const bool folder = drag->into;
  // Into an open folder: at its top, where the gap showed. Into a closed one: at its end.
  const uint64_t index = folder ? (Collapsed(target) ? kEnd : 0) : target.order + (drag->after ? 1 : 0);
  const auto& parent = folder ? target.id : target.parent_id;
  // A drag from inside a selection carries all of it. Each goes in after the
  // one before it, the first after the nearest row staying put; the model
  // removes a row before placing it, so `order` tracks each step.
  auto ids = FolderSelection(drag->id);
  std::erase(ids, target.id);
  auto order = organization::OrderedChildren(*snapshot, target.space_id, parent);
  std::string previous;
  for (size_t i = 0; i < std::min<uint64_t>(index, order.size()); ++i)
    if (!std::ranges::contains(ids, order[i])) previous = order[i];
  std::vector<organization::Command> commands;
  for (const auto& id : ids) {
    std::erase(order, id);
    const auto at = previous.empty() ? order.begin() : std::ranges::find(order, previous) + 1;
    organization::Command command; command.action = organization::Action::kMoveEntry;
    command.id = id; command.space_id = target.space_id; command.parent_id = parent;
    command.index = at - order.begin();
    order.insert(at, id);
    previous = id;
    commands.push_back(std::move(command));
  }
  // Dropped back where it was: nothing to save.
  if (commands.empty() || (commands.size() == 1 && source.space_id == target.space_id &&
                           source.parent_id == parent && commands.front().index == source.order)) {
    put_back(); return;
  }
  settle();
  if (auto* row = outside_ ? RowFor(drag->id) : nullptr;
      row && !items_.empty()) {
    if (folder) {
      const auto target_slot = IndexOf(target.id);
      LandCard(drag->id, target_slot ? layout_.Top(*target_slot) : -1, true);
    } else {
      // Settle exactly where the preview was, including the group inset.
      row->AwaitCard(drag->placement.top - row->y());
      LandCard(drag->id, drag->placement.top, true);
    }
  }
  ApplyAll(std::move(commands), base::IgnoreArgs<bool>(base::BindOnce(
      &AuxOrganizationTreeView::ReleaseDrop, weak_.GetWeakPtr())));
}
void AuxOrganizationTreeView::ReleaseDrop() {
  const bool had_external_hold =
      holding_drop_ && held_gap_ && held_gap_->source < 0 &&
      held_gap_->gap >= 0;
  const bool row_added =
      had_external_hold && Snapshot() &&
      Snapshot()->entries.size() > held_entry_count_;
  holding_drop_ = false;
  held_entry_count_ = 0;
  held_gap_.reset();
  drop_hold_.Stop();
  if (had_external_hold && external_slot_anim_.GetCurrentValue() > 0.0) {
    // Skip shrink animation when the committed drop already added the new row
    // (the new row fills the stride cleanly on Refresh); glide down smoothly
    // on fallback/cancel so scroll and sections below never snap.
    CollapseExternalSlot(/*animate=*/!row_added);
  }
  QueueRefresh();
}
void AuxOrganizationTreeView::CloseSelection(const std::string& id) {
  for (const auto& selected : SelectionFor(id)) {
    // A split is one row, and its × closes both tabs.
    std::string partner;
    if (const auto idx = IndexOf(selected)) {
      partner = items_[*idx].partner_id;
    } else if (const auto* row = RowFor(selected)) {
      partner = row->partner_id();
    }
    CloseEntry(selected);
    if (!partner.empty()) CloseEntry(partner);
  }
}
void AuxOrganizationTreeView::CloseEntry(const std::string& id) {
  auto* controller = browser_ ? AuxOrganizationWindowController::FromBrowser(browser_.get()) : nullptr;
  if (!controller) return;
  if (IsGhostRow(id)) {
    closing_.insert(id);
    closing_expiry_.Start(FROM_HERE, kCloseGrace, base::BindOnce(
        [](AuxOrganizationTreeView* view) { view->closing_.clear(); view->QueueRefresh(); },
        base::Unretained(this)));
    QueueRefresh();
    controller->CloseGhost(id);
    return;
  }
  // A row the close takes away goes now. The tab may take a moment longer: the
  // page's unload handlers run and the archive is saved first.
  const auto* snapshot = Snapshot();
  if (IsRecovery(id) || (snapshot && snapshot->entries.contains(id) && !organization::HasRetention(*snapshot, id))) {
    closing_.insert(id);
    closing_expiry_.Start(FROM_HERE, kCloseGrace, base::BindOnce(
        [](AuxOrganizationTreeView* view) { view->closing_.clear(); view->QueueRefresh(); },
        base::Unretained(this)));
    QueueRefresh();
  }
  controller->CloseLogicalTab(id, base::BindOnce([](base::WeakPtr<AuxOrganizationTreeView> view, std::string id, bool success) {
    if (!view || success) return;
    view->closing_.erase(id);
    view->Status(l10n_util::GetStringUTF16(IDS_AUX_ORG_SHARED_CLOSE_FAILED));
    view->QueueRefresh();
  }, weak_.GetWeakPtr(), id));
}
BEGIN_METADATA(AuxOrganizationTreeView)
END_METADATA
}  // namespace aux
