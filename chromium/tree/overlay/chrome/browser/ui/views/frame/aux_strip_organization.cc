// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_strip_organization.h"

#include <algorithm>
#include <limits>
#include <optional>
#include <set>
#include <string>
#include <tuple>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/location.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/strings/string_number_conversions.h"
#include "base/values.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/cancelable_task_tracker.h"
#include "base/task/single_thread_task_runner.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/favicon/favicon_service_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/sessions/session_restore.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/navigator/browser_navigator.h"
#include "chrome/browser/ui/navigator/browser_navigator_params.h"
#include "chrome/browser/ui/tabs/aux_bookmark_tab_representation.h"
#include "chrome/browser/ui/tabs/aux_organization_pin_adapter.h"
#include "chrome/browser/ui/tabs/aux_pinned_tab_entry_identity.h"
#include "chrome/browser/ui/tabs/tab_enums.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model_delegate.h"
#include "chrome/browser/ui/tabs/tab_strip_user_gesture_details.h"
#include "chrome/browser/ui/tabs/tab_style.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_confirmation.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_tab_associations.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_tab_exclusion.h"
#include "chrome/browser/ui/views/frame/aux_emoji_picker.h"
#include "chrome/browser/ui/views/frame/aux_folder_box.h"
#include "chrome/browser/ui/views/frame/aux_organization_ui_commands.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_view.h"
#include "chrome/browser/ui/views/frame/aux_space_bookmarks.h"
#include "chrome/browser/ui/views/frame/aux_vertical_tab_bookmark_expansion.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/tabs/tab.h"
#include "chrome/browser/ui/views/tabs/tab_container.h"
#include "chrome/browser/ui/views/tabs/vertical/aux_pinned_tab_entry_actions.h"
#include "chrome/grit/generated_resources.h"
#include "components/bookmarks/browser/bookmark_client.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "components/bookmarks/browser/bookmark_utils.h"
#include "components/bookmarks/common/bookmark_metrics.h"
#include "components/bookmarks/common/bookmark_pref_names.h"
#include "components/favicon/core/favicon_service.h"
#include "components/favicon_base/favicon_types.h"
#include "components/keyed_service/core/service_access_type.h"
#include "components/prefs/pref_service.h"
#include "components/vector_icons/vector_icons.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/web_contents.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/base/page_transition_types.h"
#include "ui/base/window_open_disposition.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/events/event.h"
#include "ui/gfx/font.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/text_constants.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/animation/ink_drop.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "chrome/browser/ui/views/frame/aux_action_menu.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/view_utils.h"
#include "ui/views/widget/widget.h"
#include "ui/gfx/vector_icon_types.h"
#include "url/gurl.h"

#include "chrome/browser/ui/tabs/aux_new_tab_mark.inc"

namespace aux {
namespace {
using bookmarks::BookmarkModel;
using bookmarks::BookmarkNode;

// A chip is a small control of the strip: the pinned tiles' height and
// corner, the tab titles' ink, a 16 DIP icon as every row and tile has.
constexpr int kIcon = 16;
constexpr int kChipInset = 10;
constexpr int kChipIconGap = 6;
constexpr int kChipMaxLabel = 112;
constexpr int kChipText = 12;
constexpr int kChipRadius = 14;
// The folder icon the sidebar's row keeps on the node
// (aux_vertical_tab_bookmarks_view.cc); the same key, so both show one icon.
constexpr char kFolderIconKey[] = "aux_folder_icon";
// Favicons asked for ahead of a folder's list, so its rows have them.
constexpr size_t kWarmFavicons = 48;

// The menus' commands. A folder's are in the sidebar folder row's order,
// with Chrome's tab group commands where a folder has the same.
enum Command {
  kShowList = 1,
  kBookmarkTab,
  kNewFolderInside,
  kRename,
  kChangeIcon,
  kCloseTabs,
  kDelete,
  kManageBookmarks,
  kOpenPin,
  kUnpin,
};

BookmarkModel* LoadedModel(Profile* profile) {
  auto* model = profile ? BookmarkModelFactory::GetForBrowserContext(profile) : nullptr;
  return model && model->loaded() ? model : nullptr;
}

// Where `space` lists its bookmarks: the plain roots for the home Space, else
// the Space's own folder (null until it has one).
std::vector<const BookmarkNode*> SpaceRoots(Profile& profile, BookmarkModel& model,
                                            const std::string& space) {
  if (space.empty() || space == SpaceBookmarksHome(profile)) {
    return {model.bookmark_bar_node(),  model.other_node(),
            model.mobile_node(),        model.account_bookmark_bar_node(),
            model.account_other_node(), model.account_mobile_node()};
  }
  return {FindSpaceBookmarkFolder(model, space)};
}

// Where a new folder of `space` goes: as the sidebar's New Folder puts it
// (VerticalTabBookmarksView's DefaultExternalParent).
const BookmarkNode* NewFolderParent(Profile& profile, BookmarkModel& model,
                                    const std::string& space) {
  if (!space.empty() && space != SpaceBookmarksHome(profile)) {
    auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(&profile);
    if (!owner || !owner->model()) return nullptr;
    const auto& spaces = owner->model()->snapshot().spaces;
    const auto found = spaces.find(space);
    return found == spaces.end()
               ? nullptr
               : EnsureSpaceBookmarkFolder(model, space, base::UTF8ToUTF16(found->second.name));
  }
  const auto roots = SpaceRoots(profile, model, std::string());
  for (const BookmarkNode* root : roots)
    if (root && root->IsVisible()) return root;
  for (const BookmarkNode* root : roots)
    if (root) return root;
  return nullptr;
}

std::string ActiveSpace(BrowserWindowInterface& browser) {
  const auto* window = AuxOrganizationWindowController::FromBrowser(&browser);
  return window ? window->ActiveSpaceId() : std::string();
}

std::u16string FolderName(const BookmarkNode& node) {
  return node.GetTitle().empty() ? l10n_util::GetStringUTF16(IDS_AUX_UNTITLED_FOLDER)
                                 : node.GetTitle();
}

std::string FolderIcon(const BookmarkNode& node) {
  std::string icon;
  node.GetMetaInfo(kFolderIconKey, &icon);
  return icon;
}

// The folders `node` is in show open, here and in the sidebar, which share
// the record of it: a tab that joins a folder shows in it.
void ExpandFoldersOf(Profile& profile, const BookmarkNode& node) {
  PrefService* prefs = profile.GetPrefs();
  if (!prefs->FindPreference(kExpandedBookmarkFolderIdsPref)) return;
  base::ListValue ids = prefs->GetList(kExpandedBookmarkFolderIdsPref).Clone();
  bool changed = false;
  for (const BookmarkNode* at = node.is_folder() ? &node : node.parent();
       at && at->is_folder() && !at->is_permanent_node() && !IsSpaceBookmarkFolder(*at);
       at = at->parent()) {
    const base::Value id(base::NumberToString(at->id()));
    if (!std::ranges::contains(ids, id)) {
      ids.Append(id.Clone());
      changed = true;
    }
  }
  if (changed) prefs->SetList(kExpandedBookmarkFolderIdsPref, std::move(ids));
}

const BookmarkNode* FindOrBookmarkPage(BookmarkModel& model,
                                       const BookmarkNode& folder,
                                       size_t at,
                                       content::WebContents& contents,
                                       const BookmarkNode* source = nullptr) {
  const GURL url = source ? source->url() : contents.GetLastCommittedURL();
  if (!url.is_valid()) return nullptr;
  for (const auto& child : folder.children()) {
    if (child->is_url() && child->url() == url) return child.get();
  }
  const std::u16string title = source ? source->GetTitle() : contents.GetTitle();
  return model.AddNewURL(&folder, at,
                         title.empty() ? base::UTF8ToUTF16(url.spec()) : title, url);
}

// Several tabs can represent the same bookmark, including in another
// window. Query the live bindings before a drag removes or moves the node.
bool HasOtherBookmarkTab(Profile* profile, tabs::TabInterface& dragged,
                         int64_t node_id) {
  for (BrowserWindowInterface* window : GetAllBrowserWindowInterfaces()) {
    if (window->GetProfile() != profile) continue;
    TabStripModel* tabs = window->GetTabStripModel();
    if (!tabs) continue;
    for (int i = 0; i < tabs->count(); ++i) {
      auto* other = tabs->GetTabAtIndex(i);
      if (other == &dragged || !other->GetContents()) continue;
      auto shown = GetBookmarkTabRepresentation(other->GetContents());
      if (shown && shown->node_id == node_id) return true;
    }
  }
  return false;
}

// The tab now stands for bookmark `node`: the mark the sidebar binds a tab to
// its bookmark with, kept in the session as the sidebar keeps it, so in
// either layout and after a restart it is that bookmark's tab.
void RememberBookmarkTab(BrowserWindowInterface& browser, tabs::TabInterface& tab,
                         const BookmarkNode& node) {
  content::WebContents* contents = tab.GetContents();
  // The sidebar binds only pages with a host (BindPendingNavigation), never a Ghost.
  if (!contents || aux::ghost::IsGhost(contents) || !node.is_url() || node.url().host().empty())
    return;
  SetBookmarkTabRepresentation(contents, node.id(), std::string(node.url().host()));
  BookmarkTabAssociations(browser).Import(&tab);
  ExpandFoldersOf(*browser.GetProfile(), node);
}

void ForgetBookmarkTab(BrowserWindowInterface& browser, tabs::TabInterface& tab) {
  BookmarkTabAssociations associations(browser);
  associations.Import(&tab);
  associations.RemoveForTab(&tab);
  // An ordinary tab of the Space now, which the window registers.
  if (auto* window = AuxOrganizationWindowController::FromBrowser(&browser))
    window->RefreshOrdinaryEligibility();
}

// The node a tab stands for, while it is one of this profile's bookmarks.
const BookmarkNode* TabBookmark(BookmarkModel& model, tabs::TabInterface& tab) {
  content::WebContents* contents = tab.GetContents();
  const auto shown = contents ? GetBookmarkTabRepresentation(contents) : std::nullopt;
  const BookmarkNode* node =
      shown && shown->node_id ? bookmarks::GetBookmarkNodeByID(&model, shown->node_id) : nullptr;
  return node && node->is_url() ? node : nullptr;
}

SkColor StripInk(const views::View& view) {
  return view.GetColorProvider()->GetColor(kColorTabForegroundInactiveFrameActive);
}

// The pinned tray's ink, as a pinned tab fills on hover
// (HorizontalTabStyleViews::PaintTab): no color of its own.
SkColor ControlFill(const views::View& view, bool pressed) {
  return SkColorSetA(
      aux_theme::TintedInk(view.GetColorProvider()->GetColor(ui::kColorFrameActive)),
      pressed ? 0x24 : 0x17);
}

// A folder of the Space in the strip: the header of its tabs, as a tab group's
// header heads a group.
class FolderChip final : public views::Button {
  METADATA_HEADER(FolderChip, views::Button)

 public:
  FolderChip(AuxStripOrganization& owner, int64_t id, const std::u16string& name,
             std::string icon)
      : views::Button(base::BindRepeating(&FolderChip::Pressed, base::Unretained(this))),
        owner_(owner), id_(id), icon_(std::move(icon)) {
    views::InkDrop::Get(this)->SetMode(views::InkDropHost::InkDropMode::OFF);
    SetAnimateOnStateChange(false);
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(), kChipRadius);
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, kChipInset)));
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), kChipIconGap));
    layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
    image_ = AddChildView(std::make_unique<views::ImageView>());
    image_->SetImageSize(gfx::Size(kIcon, kIcon));
    image_->SetPreferredSize(gfx::Size(kIcon, kIcon));
    image_->SetCanProcessEventsWithinSubtree(false);
    label_ = AddChildView(std::make_unique<views::Label>(name));
    label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    label_->SetElideBehavior(gfx::ELIDE_TAIL);
    label_->SetAutoColorReadabilityEnabled(false);
    label_->SetSubpixelRenderingEnabled(false);
    label_->SetFontList(label_->font_list().Derive(
        kChipText - label_->font_list().GetFontSize(), gfx::Font::NORMAL,
        gfx::Font::Weight::MEDIUM));
    label_->SetMaximumWidthSingleLine(kChipMaxLabel);
    label_->SetCanProcessEventsWithinSubtree(false);
    SetTooltipText(name);
    GetViewAccessibility().SetName(name);
    SetFocusBehavior(FocusBehavior::ACCESSIBLE_ONLY);
    set_context_menu_controller(&owner);
  }

  int64_t id() const { return id_; }
  void SetDropTarget(bool target) {
    drop_target_ = target;
    UpdateColors();
  }
  // Open or closed, and whether its list shows.
  // An empty folder shows a popup. Its saved expansion preference only
  // matters when it actually has tabs in this window.
  void SetHasTabs(bool has_tabs) { has_tabs_ = has_tabs; }

  void StateUpdated() {
    UpdateColors();
    if (IsOpen()) {
      GetViewAccessibility().SetIsExpanded();
    } else {
      GetViewAccessibility().SetIsCollapsed();
    }
  }

 protected:
  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    UpdateColors();
  }
  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    UpdateColors();
  }

 private:
  void Pressed() { owner_->FolderPressed(*this, id_); }

  bool IsOpen() const {
    return (has_tabs_ && owner_->IsFolderExpanded(id_)) ||
           owner_->IsFolderListOpen(id_);
  }

  void UpdateColors() {
    if (!GetColorProvider()) return;
    const bool open = drop_target_ || IsOpen();
    const bool pressed = GetState() == STATE_PRESSED;
    const bool hover = GetState() == STATE_HOVERED;
    const SkColor ink = open || hover || pressed
                            ? GetColorProvider()->GetColor(kColorTabForegroundActiveFrameActive)
                            : StripInk(*this);
    label_->SetEnabledColor(ink);
    image_->SetImage(AuxFolderImage(icon_, open, ink, kIcon));
    const SkColor tint = drop_target_
                             ? SkColorSetA(GetColorProvider()->GetColor(ui::kColorSysPrimary), 0x48)
                             : ControlFill(*this, pressed);
    SetBackground(pressed || hover || open
                      ? views::CreateRoundedRectBackground(
                            pressed || hover || drop_target_ ? tint : SkColorSetA(tint, 0x10),
                            kChipRadius)
                      : nullptr);
  }

  const raw_ref<AuxStripOrganization> owner_;
  const int64_t id_;
  const std::string icon_;
  bool drop_target_ = false;
  bool has_tabs_ = false;
  raw_ptr<views::ImageView> image_ = nullptr;
  raw_ptr<views::Label> label_ = nullptr;
};

BEGIN_METADATA(FolderChip)
END_METADATA

// A pin of the Space that isn't open: a tile of the pinned tray, as an open
// pin is a pinned tab in it. A click opens it, which makes it that tab.
class PinTile final : public views::Button {
  METADATA_HEADER(PinTile, views::Button)

 public:
  PinTile(AuxStripOrganization& owner, Profile* profile, const PinnedTabEntry& entry)
      : views::Button(base::BindRepeating(&PinTile::Pressed, base::Unretained(this))),
        owner_(owner), id_(entry.logical_id), url_(entry.url) {
    views::InkDrop::Get(this)->SetMode(views::InkDropHost::InkDropMode::OFF);
    SetAnimateOnStateChange(false);
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(), kChipRadius);
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal));
    layout->set_main_axis_alignment(views::BoxLayout::MainAxisAlignment::kCenter);
    layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
    image_ = AddChildView(std::make_unique<views::ImageView>());
    image_->SetImageSize(gfx::Size(kIcon, kIcon));
    image_->SetPreferredSize(gfx::Size(kIcon, kIcon));
    image_->SetCanProcessEventsWithinSubtree(false);
    const std::u16string name =
        !entry.title.empty() ? entry.title
                             : base::UTF8ToUTF16(url_.has_host() ? url_.host() : url_.spec());
    SetTooltipText(name);
    GetViewAccessibility().SetName(name);
    SetFocusBehavior(FocusBehavior::ACCESSIBLE_ONLY);
    set_context_menu_controller(&owner);
    // Aux's own pages show Aux's mark, as the sidebar's tiles do; any other
    // page its icon from history.
    aux_page_ = IsAgentExtensionUrl(url_) ||
                (url_.SchemeIs("chrome") && url_.host() == "newtab");
    if (aux_page_ || !profile || !url_.is_valid()) return;
    auto* service =
        FaviconServiceFactory::GetForProfile(profile, ServiceAccessType::EXPLICIT_ACCESS);
    if (!service) return;
    service->GetFaviconImageForPageURL(
        url_,
        base::BindOnce(
            [](base::WeakPtr<PinTile> tile, const favicon_base::FaviconImageResult& result) {
              if (!tile || result.image.IsEmpty()) return;
              tile->favicon_ = ui::ImageModel::FromImage(result.image);
              tile->UpdateColors();
            },
            weak_.GetWeakPtr()),
        &icon_tasks_);
  }

  const std::string& id() const { return id_; }

 protected:
  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    UpdateColors();
  }
  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    UpdateColors();
  }

 private:
  void Pressed() { owner_->PinPressed(id_); }

  void UpdateColors() {
    if (!GetColorProvider()) return;
    const SkColor ink = StripInk(*this);
    image_->SetImage(aux_page_ ? ui::ImageModel::FromVectorIcon(kAuxNewTabMarkIcon, ink, kIcon)
                     : !favicon_.IsEmpty()
                         ? favicon_
                         : ui::ImageModel::FromVectorIcon(vector_icons::kGlobeIcon, ink, kIcon));
    const bool pressed = GetState() == STATE_PRESSED;
    SetBackground(pressed || GetState() == STATE_HOVERED
                      ? views::CreateRoundedRectBackground(
                            ControlFill(*this, pressed), kChipRadius)
                      : nullptr);
  }

  const raw_ref<AuxStripOrganization> owner_;
  const std::string id_;
  const GURL url_;
  bool aux_page_ = false;
  raw_ptr<views::ImageView> image_ = nullptr;
  ui::ImageModel favicon_;
  base::CancelableTaskTracker icon_tasks_;
  base::WeakPtrFactory<PinTile> weak_{this};
};

BEGIN_METADATA(PinTile)
END_METADATA
}  // namespace

std::vector<const BookmarkNode*> SpaceBookmarkFolders(BrowserWindowInterface& browser) {
  std::vector<const BookmarkNode*> folders;
  Profile* profile = browser.GetProfile();
  auto* model = LoadedModel(profile);
  if (!model || !AuxOrganizationWindowController::FromBrowser(&browser)) return folders;
  for (const BookmarkNode* root : SpaceRoots(*profile, *model, ActiveSpace(browser))) {
    if (!root) continue;
    // The home Space's roots hold the other Spaces' folders too; those are
    // not its own.
    for (const auto& child : root->children())
      if (child->is_folder() && child->IsVisible() && !IsSpaceBookmarkFolder(*child))
        folders.push_back(child.get());
  }
  return folders;
}

bool NewSpaceBookmarkFolder(BrowserWindowInterface& browser, tabs::TabInterface* tab) {
  auto* view = BrowserView::GetBrowserViewForBrowser(&browser);
  Profile* profile = browser.GetProfile();
  auto* model = LoadedModel(profile);
  const std::string space = ActiveSpace(browser);
  if (!view || !view->GetWidget() || !model || !NewFolderParent(*profile, *model, space))
    return false;
  const std::u16string caption = l10n_util::GetStringUTF16(IDS_AUX_NEW_FOLDER);
  ShowOrganizationNameDialog(*view, caption, caption, std::nullopt, base::BindOnce(
      [](base::WeakPtr<BrowserWindowInterface> browser, base::WeakPtr<Profile> asked_in,
         std::string space, std::optional<tabs::TabHandle> with, std::u16string name,
         std::u16string) {
        base::TrimWhitespace(name, base::TRIM_ALL, &name);
        // The folder is the Space's it was asked for in, in that profile.
        if (!browser || !asked_in || browser->GetProfile() != asked_in.get() || name.empty())
          return;
        auto* model = LoadedModel(asked_in.get());
        const BookmarkNode* parent =
            model ? NewFolderParent(*asked_in, *model, space) : nullptr;
        if (!parent) return;
        const BookmarkNode* created =
            model->AddFolder(parent, parent->children().size(), name);
        tabs::TabInterface* tab = with ? with->Get() : nullptr;
        content::WebContents* contents = tab ? tab->GetContents() : nullptr;
        if (!created || !contents || aux::ghost::IsGhost(contents) ||
            !contents->GetLastCommittedURL().is_valid())
          return;
        const GURL url = contents->GetLastCommittedURL();
        const std::u16string title = contents->GetTitle();
        const BookmarkNode* page = model->AddNewURL(
            created, 0, title.empty() ? base::UTF8ToUTF16(url.spec()) : title, url);
        // The tab is that page now, so it heads into the folder it made.
        if (page && !tab->IsPinned() && !tab->IsSplit())
          RememberBookmarkTab(*browser, *tab, *page);
      }, browser.GetWeakPtr(), profile->GetWeakPtr(), space,
      tab ? std::make_optional(tab->GetHandle()) : std::nullopt));
  return true;
}

void OpenSpaceBookmark(BrowserWindowInterface& browser, int64_t id) {
  auto* model = LoadedModel(browser.GetProfile());
  const BookmarkNode* node = model ? bookmarks::GetBookmarkNodeByID(model, id) : nullptr;
  TabStripModel* tabs = browser.GetTabStripModel();
  if (!node || !node->is_url() || !node->url().is_valid() || !tabs) return;
  const GURL url = node->url();
  const auto* window = AuxOrganizationWindowController::FromBrowser(&browser);
  // The tab that already stands for the bookmark, else one of this Space's
  // showing its address.
  int same_address = TabStripModel::kNoTab;
  for (int index = 0; index < tabs->count(); ++index) {
    tabs::TabInterface* tab = tabs->GetTabAtIndex(index);
    content::WebContents* contents = tab->GetContents();
    if (!contents || tab->IsPinned() || IsBookmarkTabExcluded(tab, tabs) ||
        aux::ghost::IsGhost(contents) ||
        (window && !window->ShowsInStrip(*tab)))
      continue;
    const auto shown = GetBookmarkTabRepresentation(contents);
    if (shown && shown->node_id == id) {
      tabs->ActivateTabAt(index, TabStripUserGestureDetails(
                                     TabStripUserGestureDetails::GestureType::kOther));
      return;
    }
    if (same_address == TabStripModel::kNoTab && !shown && contents->GetVisibleURL() == url)
      same_address = index;
  }
  if (same_address != TabStripModel::kNoTab) {
    tabs->ActivateTabAt(same_address, TabStripUserGestureDetails(
                                          TabStripUserGestureDetails::GestureType::kOther));
    return;
  }
  NavigateParams params(&browser, url, ui::PAGE_TRANSITION_AUTO_BOOKMARK);
  params.disposition = WindowOpenDisposition::kNewForegroundTab;
  params.window_action = NavigateParams::WindowAction::kShowWindow;
  const auto alive = browser.GetWeakPtr();
  Navigate(&params);
  // The sidebar binds a tab it opens to its bookmark through the same mark, so
  // in either layout this tab is that bookmark's.
  if (!alive || !params.navigated_or_inserted_contents) return;
  const int index = tabs->GetIndexOfWebContents(params.navigated_or_inserted_contents.get());
  if (index != TabStripModel::kNoTab)
    RememberBookmarkTab(browser, *tabs->GetTabAtIndex(index), *node);
}

void BookmarkActiveTabInFolder(BrowserWindowInterface& browser, int64_t id) {
  auto* model = LoadedModel(browser.GetProfile());
  const BookmarkNode* folder = model ? bookmarks::GetBookmarkNodeByID(model, id) : nullptr;
  TabStripModel* tabs = browser.GetTabStripModel();
  tabs::TabInterface* tab = tabs ? tabs->GetActiveTab() : nullptr;
  content::WebContents* contents = tab ? tab->GetContents() : nullptr;
  if (!folder || !folder->is_folder() || !contents || aux::ghost::IsGhost(contents)) return;
  const BookmarkNode* page =
      FindOrBookmarkPage(*model, *folder, folder->children().size(), *contents);
  // A pinned tab or a split stays where it is; any other tab joins the folder.
  if (page && !tab->IsPinned() && !tab->IsSplit() && !IsBookmarkTabExcluded(tab, tabs))
    RememberBookmarkTab(browser, *tab, *page);
}

AuxStripOrganization::AuxStripOrganization(BrowserWindowInterface& browser,
                                           TabContainer& container)
    : browser_(browser.GetWeakPtr()), container_(container) {
  if (TabStripModel* model = browser.GetTabStripModel()) model->AddObserver(this);
  // A window's strip is made before its organization controller, so this
  // binds to it now if it is there and otherwise when it first refreshes.
  if (auto* window = AuxOrganizationWindowController::FromBrowser(&browser))
    BindWindow(*window);
  Bind();
  QueueRefresh();
}

void AuxStripOrganization::BindWindow(AuxOrganizationWindowController& window) {
  window_bound_ = true;
  // The Space, its pins and which tabs are in it change with the window's
  // organization; a same-window switch of profile changes whose they are.
  window_changes_ = window.ObserveWindowState(
      base::BindRepeating(&AuxStripOrganization::QueueRefresh, weak_.GetWeakPtr()));
  // Cmd+1-9 count what this strip shows.
  window.SetStripNumbering(base::BindRepeating(
      [](base::WeakPtr<AuxStripOrganization> self, int index) {
        return self && self->SelectNumbered(index);
      },
      weak_.GetWeakPtr()));
}

AuxStripOrganization::~AuxStripOrganization() {
  if (browser_)
    if (auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get()))
      window->SetStripNumbering({});
  if (list_) list_->Close();
  menu_runner_.reset();
  // The strip's container outlives this; the rooms are this's to take away.
  SetRoomViews({});
  for (int i = 0; i < container_->GetTabCount(); ++i) {
    Tab* const tab = container_->GetTabAtModelIndex(i);
    tab->set_aux_hidden(false);
    tab->set_aux_folder(0);
  }
  container_->SetAuxRooms({});
}

void AuxStripOrganization::Bind() {
  bookmarks_.Reset();
  expansion_.reset();
  bound_profile_.reset();
  if (!browser_) return;
  Profile* profile = browser_->GetProfile();
  bound_profile_ = profile->GetWeakPtr();
  // Not yet loaded is fine: BookmarkModelLoaded refreshes.
  if (auto* model = BookmarkModelFactory::GetForBrowserContext(profile))
    bookmarks_.Observe(model);
  if (profile->GetPrefs()->FindPreference(kExpandedBookmarkFolderIdsPref)) {
    expansion_ = std::make_unique<VerticalTabBookmarkExpansion>(
        *profile->GetPrefs(),
        base::BindRepeating(
            [](base::WeakPtr<AuxStripOrganization> self, bool) {
              if (self) self->QueueRefresh();
            },
            weak_.GetWeakPtr()));
  }
}

void AuxStripOrganization::StripChanged() {
  QueueRefresh();
}

void AuxStripOrganization::OnTabStripModelChanged(TabStripModel*, const TabStripModelChange&,
                                                  const TabStripSelectionChange&) {
  QueueRefresh();
}

void AuxStripOrganization::OnTabPinnedStateChanged(tabs::TabInterface*, int) {
  QueueRefresh();
}

void AuxStripOrganization::OnTabStripModelDestroyed(TabStripModel*) {
  browser_.reset();
}

void AuxStripOrganization::BookmarkModelChanged() {
  QueueRefresh();
}

void AuxStripOrganization::BookmarkModelBeingDeleted() {
  bookmarks_.Reset();
  QueueRefresh();
}

void AuxStripOrganization::QueueRefresh() {
  // Posted: the models notify from inside their changes, and several come at
  // once. The tab strip's own views follow its model in the same notices.
  if (refresh_queued_) return;
  refresh_queued_ = true;
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(
                     [](base::WeakPtr<AuxStripOrganization> self) {
                       if (self) self->Refresh();
                     },
                     weak_.GetWeakPtr()));
}

bookmarks::BookmarkModel* AuxStripOrganization::Model() const {
  return browser_ ? LoadedModel(browser_->GetProfile()) : nullptr;
}

const BookmarkNode* AuxStripOrganization::Folder(int64_t id, bool editable) const {
  auto* model = Model();
  const BookmarkNode* node = model ? bookmarks::GetBookmarkNodeByID(model, id) : nullptr;
  if (!node || !node->is_folder() || !node->parent() || node->is_permanent_node())
    return nullptr;
  if (editable &&
      (!browser_->GetProfile()->GetPrefs()->GetBoolean(bookmarks::prefs::kEditBookmarksEnabled) ||
       model->client()->IsNodeManaged(node)))
    return nullptr;
  return node;
}

std::vector<tabs::TabInterface*> AuxStripOrganization::FolderTabs(int64_t id) const {
  std::vector<tabs::TabInterface*> tabs;
  TabStripModel* model = browser_ ? browser_->GetTabStripModel() : nullptr;
  if (!model || model->count() != container_->GetTabCount()) return tabs;
  for (int i = 0; i < model->count(); ++i)
    if (container_->GetTabAtModelIndex(i)->aux_folder() == id)
      tabs.push_back(model->GetTabAtIndex(i));
  return tabs;
}

bool AuxStripOrganization::IsFolderExpanded(int64_t id) const {
  return expansion_ && expansion_->IsExpanded(id);
}

bool AuxStripOrganization::IsFolderListOpen(int64_t id) const {
  return list_ && list_->IsVisible() && list_folder_ == id;
}

void AuxStripOrganization::Refresh() {
  refresh_queued_ = false;
  // A drag moves tabs as it goes; what it settles on is read when it ends
  // (DragStopped), and nothing here may lay the strip out under it.
  if (dragging_ || !browser_) return;
  if (bound_profile_.get() != browser_->GetProfile()) Bind();
  Profile* profile = browser_->GetProfile();
  TabStripModel* model = browser_->GetTabStripModel();
  auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get());
  if (window && !window_bound_) BindWindow(*window);
  // The strip's views follow the model in its notices; until they match, the
  // next notice refreshes again.
  if (!model || !window || model->count() != container_->GetTabCount()) return;
  tabs::TabInterface* const active = model->GetActiveTab();

  // The Space's folders, and where each of their pages is in them.
  const std::vector<const BookmarkNode*> folders =
      bookmarks_.IsObserving() ? SpaceBookmarkFolders(*browser_) : std::vector<const BookmarkNode*>();
  std::map<int64_t, std::pair<size_t, int>> places;
  for (size_t f = 0; f < folders.size(); ++f) {
    // In the order the sidebar lists them, folders inside included.
    int order = 0;
    const auto walk = [&](const auto& self, const BookmarkNode& node) -> void {
      for (const auto& child : node.children()) {
        if (child->is_folder()) {
          self(self, *child);
        } else if (child->is_url()) {
          places.emplace(child->id(), std::make_pair(f, order++));
        }
      }
    };
    walk(walk, *folders[f]);
  }

  // The Space's pins, in their order, and which of them are open here.
  const auto pins = ReadOrganizationPinnedEntries(*profile, window->ActiveSpaceId());
  std::map<std::string, tabs::TabInterface*> open_pins;
  for (int i = 0; i < model->IndexOfFirstNonPinnedTab(); ++i) {
    tabs::TabInterface* tab = model->GetTabAtIndex(i);
    if (const auto id = tab->GetContents() ? GetRememberedPinnedTabEntryId(*tab->GetContents())
                                           : std::nullopt)
      open_pins.emplace(*id, tab);
  }
  std::vector<tabs::TabInterface*> pinned_order;
  if (pins) {
    for (const auto& entry : *pins)
      if (const auto found = open_pins.find(entry.logical_id); found != open_pins.end())
        pinned_order.push_back(found->second);
  }

  // Each tab's folder, and whether the strip shows it.
  std::vector<int64_t> tab_folder(model->count(), 0);
  std::vector<bool> hidden(model->count(), false);
  std::vector<std::tuple<size_t, int, int>> member_keys;
  std::vector<tabs::TabInterface*> members;
  for (int i = 0; i < model->count(); ++i) {
    tabs::TabInterface* tab = model->GetTabAtIndex(i);
    std::optional<std::pair<size_t, int>> place;
    if (!tab->IsPinned() && !tab->IsSplit() && !IsBookmarkTabExcluded(tab, model) &&
        tab->GetContents()) {
      if (const auto shown = GetBookmarkTabRepresentation(tab->GetContents());
          shown && shown->node_id) {
        if (const auto found = places.find(shown->node_id); found != places.end()) {
          place = found->second;
        } else if (BookmarkModel* store = Model();
                   store && !bookmarks::GetBookmarkNodeByID(store, shown->node_id)) {
          // Its bookmark is gone: the tab is an ordinary tab again, as the
          // sidebar lets go of it (BookmarkTabAssociations::Reconcile).
          ForgetBookmarkTab(*browser_, *tab);
        }
      }
    }
    if (place) {
      const BookmarkNode* folder = folders[place->first];
      tab_folder[i] = folder->id();
      // A closed folder shows its header alone; the tab in front still shows,
      // as the sidebar keeps it in a closed folder.
      hidden[i] = !IsFolderExpanded(folder->id()) && tab != active;
      member_keys.emplace_back(place->first, place->second, i);
    } else {
      // What the sidebar's Tabs list leaves out (a chat, the agent's tabs) the
      // strip leaves out too; Ghost tabs stay in their own Space's strip via
      // ShowsInStrip even when inactive, and the tab in front always shows.
      hidden[i] = !window->ShowsInStrip(*tab) ||
                  (tab != active && !tab->IsPinned() &&
                   !aux::ghost::IsGhost(tab->GetContents()) &&
                   window->HasOrdinaryEligibility() &&
                   !window->OrdinaryEligible(*tab));
    }
  }
  std::sort(member_keys.begin(), member_keys.end());
  for (const auto& key : member_keys) members.push_back(model->GetTabAtIndex(std::get<2>(key)));

  if (Reorder(pinned_order, members)) return;

  // The rooms, in strip order: tiles for the pins that aren't open, each
  // before the next open one; then a chip for each folder, before its first
  // tab.
  std::vector<Room> rooms;
  std::vector<std::pair<int, int>> placed;
  const TabStyle* const style = TabStyle::Get();
  const int pin_width = style->GetPinnedWidth(false) - 2 * style->GetBottomExtensionWidth();
  const int first_unpinned = model->IndexOfFirstNonPinnedTab();
  std::map<std::string, PinnedTabEntry> tiles;
  if (pins) {
    int last_open = 0;
    for (size_t p = 0; p < pins->size(); ++p) {
      const PinnedTabEntry& entry = (*pins)[p];
      if (entry.logical_id.empty()) continue;
      if (const auto found = open_pins.find(entry.logical_id); found != open_pins.end()) {
        last_open = model->GetIndexOfTab(found->second) + 1;
        continue;
      }
      // Before the next open pin of the Space, or after the last one.
      int before = last_open;
      for (size_t q = p + 1; q < pins->size(); ++q) {
        if (const auto next = open_pins.find((*pins)[q].logical_id); next != open_pins.end()) {
          before = model->GetIndexOfTab(next->second);
          break;
        }
      }
      before = std::max(before, placed.empty() ? 0 : placed.back().first);
      rooms.push_back({.key = "pin\n" + entry.logical_id + '\n' + entry.url.spec() + '\n' +
                              base::UTF16ToUTF8(entry.title),
                       .pin = entry.logical_id});
      placed.emplace_back(before, pin_width);
      tiles.emplace(entry.logical_id, entry);
    }
  }
  size_t warmed = 0;
  // Empty folders share the next occupied slot, or follow the final
  // member. Resolve that slot once per folder even for long empty runs.
  int next_slot = first_unpinned;
  std::map<int64_t, int> first_member;
  for (int i = first_unpinned; i < model->count(); ++i) {
    if (!tab_folder[i]) continue;
    first_member.try_emplace(tab_folder[i], i);
    next_slot = i + 1;
  }
  std::vector<int> slots(folders.size());
  for (size_t f = folders.size(); f > 0; --f) {
    const auto it = first_member.find(folders[f - 1]->id());
    if (it != first_member.end()) next_slot = it->second;
    slots[f - 1] = next_slot;
  }
  for (size_t f = 0; f < folders.size(); ++f) {
    const BookmarkNode* folder = folders[f];
    int before = slots[f];
    before = std::max({before, first_unpinned, placed.empty() ? 0 : placed.back().first});
    rooms.push_back({.key = "folder\n" + base::NumberToString(folder->id()) + '\n' +
                            FolderIcon(*folder) + '\n' + base::UTF16ToUTF8(folder->GetTitle()),
                     .folder = folder->id()});
    placed.emplace_back(before, 0);
    // A folder's list shows each page's icon; the model loads one when first
    // asked, so ask now.
    for (const auto& child : folder->children())
      if (child->is_url() && warmed++ < kWarmFavicons) bookmarks_.GetSource()->GetFavicon(child.get());
  }

  // Make the views when what the rooms show changed.
  const bool same_rooms =
      rooms.size() == rooms_.size() &&
      std::equal(rooms.begin(), rooms.end(), rooms_.begin(),
                 [](const Room& a, const Room& b) { return a.key == b.key; });
  if (!same_rooms) {
    pins_ = std::move(tiles);
    for (Room& room : rooms) {
      if (!room.pin.empty()) {
        room.view = container_->AddAuxRoomView(
            std::make_unique<PinTile>(*this, profile, pins_.at(room.pin)));
      } else if (const BookmarkNode* folder = Folder(room.folder, false)) {
        room.view = container_->AddAuxRoomView(std::make_unique<FolderChip>(
            *this, folder->id(), FolderName(*folder), FolderIcon(*folder)));
      }
    }
    SetRoomViews(std::move(rooms));
  }
  // A chip's width is its own; a tile's the pinned tabs'.
  for (size_t r = 0; r < rooms_.size() && r < placed.size(); ++r) {
    if (auto* chip = views::AsViewClass<FolderChip>(rooms_[r].view.get())) {
      const int first = placed[r].first;
      chip->SetHasTabs(first < model->count() && tab_folder[first] == chip->id());
      chip->StateUpdated();
      placed[r].second = chip->GetPreferredSize().width();
    }
  }

  bool tabs_changed = false;
  for (int i = 0; i < model->count(); ++i) {
    Tab* const tab = container_->GetTabAtModelIndex(i);
    if (tab->aux_hidden() != hidden[i] || tab->aux_folder() != tab_folder[i]) {
      tab->set_aux_hidden(hidden[i]);
      tab->set_aux_folder(tab_folder[i]);
      tabs_changed = true;
    }
  }
  if (!same_rooms || tabs_changed || placed != placed_) {
    placed_ = placed;
    std::vector<TabContainer::AuxRoom> container_rooms;
    for (size_t r = 0; r < rooms_.size() && r < placed.size(); ++r) {
      if (!rooms_[r].view) continue;
      container_rooms.push_back({.view = rooms_[r].view,
                                 .before = placed[r].first,
                                 .width = placed[r].second,
                                 .pinned = !rooms_[r].pin.empty(),
                                 .folder = rooms_[r].folder});
    }
    // A Space switch shows another Space at once, and new chips or tiles start
    // in place; anything else (a folder opening or closing, a tab joining one)
    // slides there, as a tab group does.
    const bool same_space = window->ActiveSpaceId() == shown_space_;
    shown_space_ = window->ActiveSpaceId();
    container_->SetAuxRooms(std::move(container_rooms), same_space && same_rooms);
  }
  container_->SchedulePaint();
}

void AuxStripOrganization::SetRoomViews(std::vector<Room> rooms) {
  // A menu or list open on a room that goes closes with it.
  if (list_) list_->Close();
  menu_runner_.reset();
  menu_model_.reset();
  for (Room& room : rooms_) {
    if (room.view) container_->RemoveAuxRoomView(room.view.ExtractAsDangling());
  }
  rooms_ = std::move(rooms);
  placed_.clear();
}

bool AuxStripOrganization::Reorder(const std::vector<tabs::TabInterface*>& pins,
                                   const std::vector<tabs::TabInterface*>& members) {
  TabStripModel* model = browser_->GetTabStripModel();
  // Not while a restore is still putting tabs in, nor round and round: a
  // place a move couldn't reach is left as it is rather than tried forever.
  if (!model->delegate() || !model->delegate()->IsTabStripEditable() ||
      model->closing_all() || SessionRestore::IsRestoring(browser_->GetProfile()) ||
      reorder_passes_ >= 3) {
    reorder_passes_ = 0;
    return false;
  }
  // Chrome keeps a group's tabs together; a folder's are kept together the
  // same way, after this Space's open pins, which keep their order.
  // MoveWebContentsAt with no group never joins a moved tab to one, and each
  // goes to the boundary of the tabs already in place, never inside a group.
  bool moved = false;
  const auto place = [&](const std::vector<tabs::TabInterface*>& tabs, int start) {
    for (size_t k = 0; k < tabs.size(); ++k) {
      const int from = model->GetIndexOfTab(tabs[k]);
      const int to = start + static_cast<int>(k);
      if (from == TabStripModel::kNoTab || from == to) continue;
      model->MoveWebContentsAt(from, to, /*select_after_move=*/false, std::nullopt);
      moved = true;
    }
  };
  for (tabs::TabInterface* tab : pins) {
    if (tab->IsSplit() || tab->GetGroup()) return false;
  }
  place(pins, 0);
  place(members, model->IndexOfFirstNonPinnedTab());
  reorder_passes_ = moved ? reorder_passes_ + 1 : 0;
  return moved;
}

bool AuxStripOrganization::CanDropInFolder(tabs::TabInterface* tab) const {
  if (!browser_ || !tab || tab->IsPinned() || tab->IsSplit() ||
      IsBookmarkTabExcluded(tab, browser_->GetTabStripModel()))
    return false;
  content::WebContents* contents = tab->GetContents();
  return contents && !ghost::IsGhost(contents) &&
         contents->GetLastCommittedURL().is_valid() &&
         !contents->GetLastCommittedURL().host().empty() &&
         std::ranges::any_of(rooms_, [](const Room& room) { return room.folder != 0; });
}

void AuxStripOrganization::DragStarted(const std::vector<Dropped>& tabs) {
  dragging_ = true;
  drag_pointer_x_.reset();
  can_drop_in_folder_ = std::ranges::any_of(tabs, [this](const Dropped& start) {
    return CanDropInFolder(start.tab.Get());
  });
  drag_start_.clear();
  TabStripModel* model = browser_ ? browser_->GetTabStripModel() : nullptr;
  if (!model) return;
  for (const Dropped& start : tabs)
    if (tabs::TabInterface* tab = start.tab.Get())
      drag_start_[start.tab] = {model->GetIndexOfTab(tab), start.bounds};
}

void AuxStripOrganization::DragUpdated(const gfx::Point& screen_point) {
  if (!dragging_) return;
  const gfx::Point point =
      views::View::ConvertPointFromScreen(&*container_, screen_point);
  drag_pointer_x_ = container_->GetMirroredXInView(point.x());
  if (!can_drop_in_folder_) return;
  // The dragged view is clamped to the strip. Its center can be hundreds
  // of points from the cursor, especially with just one or two wide tabs.
  for (const Room& room : rooms_) {
    if (room.folder && room.view && room.view->GetVisible() &&
        room.view->GetMirroredBounds().Contains(point) &&
        container_->GetVisibleBounds().Contains(point)) {
      SetDropFolder(room.folder);
      return;
    }
  }
  SetDropFolder(0);
}

void AuxStripOrganization::SetDropFolder(int64_t id) {
  if (id == drop_folder_) return;
  const int64_t old = std::exchange(drop_folder_, id);
  for (const Room& room : rooms_) {
    if (!room.folder || (room.folder != old && room.folder != id)) continue;
    if (auto* chip = views::AsViewClass<FolderChip>(room.view.get()))
      chip->SetDropTarget(room.folder == id);
  }
}

void AuxStripOrganization::DragEnded() {
  SetDropFolder(0);
  dragging_ = false;
  drag_start_.clear();
  QueueRefresh();
}

void AuxStripOrganization::DragStopped(const std::vector<Dropped>& dropped) {
  dragging_ = false;
  const int64_t target = drop_folder_;
  SetDropFolder(0);
  const auto started = std::exchange(drag_start_, {});
  TabStripModel* model = browser_ ? browser_->GetTabStripModel() : nullptr;
  if (model) {
    for (const Dropped& drop : dropped) {
      tabs::TabInterface* tab = drop.tab.Get();
      const int index = tab ? model->GetIndexOfTab(tab) : TabStripModel::kNoTab;
      const auto found = started.find(drop.tab);
      if (index == TabStripModel::kNoTab || found == started.end()) continue;
      const auto& [start_index, start_bounds] = found->second;
      const int center = drop.bounds.CenterPoint().x();
      const bool moved = start_index != index &&
                         (center < start_bounds.x() || center > start_bounds.right());
      // A chip is a destination even when the dragged tab was already
      // first, or the folder is empty and has no model slot of its own.
      if (tab->IsPinned()) {
        // A saved tile occupies space without occupying a model index.
        // The live tab can be clamped in place even as the pointer crosses it.
        const int x = drag_pointer_x_.value_or(center);
        if (moved || x < start_bounds.x() || x >= start_bounds.right())
          DropPin(*tab, x);
      } else if ((target || moved) && CanDropInFolder(tab)) {
        DropIntoFolders(*tab, center, start_bounds, target);
      }
    }
  }
  QueueRefresh();
}

void AuxStripOrganization::DropPin(tabs::TabInterface& tab, int center) {
  auto* window = browser_ ? AuxOrganizationWindowController::FromBrowser(browser_.get()) : nullptr;
  content::WebContents* contents = tab.GetContents();
  const auto id = contents ? GetRememberedPinnedTabEntryId(*contents) : std::nullopt;
  if (!window || !id) return;
  const auto pins = ReadOrganizationPinnedEntries(*browser_->GetProfile(), window->ActiveSpaceId());
  if (!pins || std::ranges::none_of(*pins, [&](const auto& entry) { return entry.logical_id == *id; }))
    return;
  // Its place among the Space's pins is where it was dropped among the open
  // ones and the tiles.
  TabStripModel* model = browser_->GetTabStripModel();
  size_t index = 0;
  for (const PinnedTabEntry& entry : *pins) {
    if (entry.logical_id == *id) continue;
    std::optional<int> x;
    for (const Room& room : rooms_)
      if (room.pin == entry.logical_id && room.view) x = room.view->bounds().CenterPoint().x();
    if (!x) {
      for (int i = 0; i < model->IndexOfFirstNonPinnedTab() && !x; ++i) {
        content::WebContents* other = model->GetTabAtIndex(i)->GetContents();
        if (other && GetRememberedPinnedTabEntryId(*other) == entry.logical_id)
          x = container_->GetTabAtModelIndex(i)->bounds().CenterPoint().x();
      }
    }
    if (x && *x < center) ++index;
  }
  ReorderOrganizationPin(*browser_->GetProfile(), *id, index, base::BindOnce(
      [](base::WeakPtr<AuxStripOrganization> self, bool) {
        if (self) self->QueueRefresh();
      },
      weak_.GetWeakPtr()));
}

void AuxStripOrganization::DropIntoFolders(tabs::TabInterface& tab, int center,
                                           const gfx::Rect& start, int64_t target) {
  BookmarkModel* store = Model();
  TabStripModel* model = browser_ ? browser_->GetTabStripModel() : nullptr;
  if (!store || !model || aux::ghost::IsGhost(tab.GetContents()) ||
      model->count() != container_->GetTabCount())
    return;
  const int ext = TabStyle::Get()->GetBottomExtensionWidth();
  const int index = model->GetIndexOfTab(&tab);
  const int64_t current = container_->GetTabAtModelIndex(index)->aux_folder();
  // Each folder takes what it shows: from its chip to the end of its last tab
  // in view, as a tab group takes from its header to its last tab. A closed
  // folder still shows the tab in front, and the dragged tab's own folder
  // still holds the place it was dragged from.
  const bool on_chip = target != 0;
  if (!on_chip) {
    for (const Room& room : rooms_) {
      if (!room.folder || !room.view) continue;
      int right = room.view->bounds().right();
      for (int i = 0; i < model->count(); ++i) {
        const Tab* const view = container_->GetTabAtModelIndex(i);
        if (model->GetTabAtIndex(i) != &tab && view->aux_folder() == room.folder &&
            !view->aux_hidden() && view->GetVisible())
          right = std::max(right, view->bounds().right() - ext);
      }
      if (room.folder == current) right = std::max(right, start.right() - ext);
      if (center >= room.view->bounds().x() && center <= right) {
        target = room.folder;
        break;
      }
    }
  }
  const BookmarkNode* node = TabBookmark(*store, tab);
  if (node && current) {
    // A sync or another window can move the bookmark during the drag.
    const BookmarkNode* source = Folder(current, true);
    if (!source || !node->HasAncestor(source)) return;
  }
  if (!target) {
    // Out of its folder: the bookmark goes and the tab is an ordinary tab of
    // the Space, as a bookmark dragged out into the sidebar's Tabs is.
    if (current && node) {
      const bool shared = HasOtherBookmarkTab(browser_->GetProfile(), tab, node->id());
      ForgetBookmarkTab(*browser_, tab);
      if (!shared)
        store->Remove(node, bookmarks::metrics::BookmarkEditSource::kUser, FROM_HERE);
    }
    return;
  }
  const BookmarkNode* folder = Folder(target, true);
  if (!folder) return;
  // A chip accepts the selection at the end, in drag order. Between
  // members, use the neighboring bookmark to preserve the slot.
  size_t at = folder->children().size();
  for (int i = 0; !on_chip && i < model->count(); ++i) {
    tabs::TabInterface* other = model->GetTabAtIndex(i);
    const Tab* const view = container_->GetTabAtModelIndex(i);
    if (other == &tab || view->aux_folder() != target || !view->GetVisible() ||
        view->bounds().CenterPoint().x() <= center)
      continue;
    const BookmarkNode* next = TabBookmark(*store, *other);
    if (next && next->parent() == folder) {
      at = folder->GetIndexOf(next).value_or(at);
      break;
    }
  }
  if (node && current) {
    if (current != target && HasOtherBookmarkTab(browser_->GetProfile(), tab, node->id())) {
      // Keep the original URL and title, even if this tab has since navigated.
      if (const BookmarkNode* page =
              FindOrBookmarkPage(*store, *folder, at, *tab.GetContents(), node))
        RememberBookmarkTab(*browser_, tab, *page);
      return;
    }
    // Within its folder or into another: the bookmark moves with it.
    if (on_chip || current != target)
      ExpandFoldersOf(*browser_->GetProfile(), *folder);
    if (current != target || (!on_chip && node->parent() == folder))
      store->Move(node, folder, at);
    return;
  }
  // Into a folder: the page is bookmarked there and the tab stands for it.
  if (const BookmarkNode* page = FindOrBookmarkPage(*store, *folder, at, *tab.GetContents()))
    RememberBookmarkTab(*browser_, tab, *page);
}

bool AuxStripOrganization::SelectNumbered(int index) {
  TabStripModel* model = browser_ ? browser_->GetTabStripModel() : nullptr;
  if (!model || model->count() != container_->GetTabCount()) return false;
  // What the strip shows, left to right, as Chrome counts the tabs it can
  // select: no tab of another Space or of a closed folder (as Chrome skips a
  // collapsed group's), and no folder chip; a pin that isn't open counts, as
  // its tile stands where its tab would.
  struct Item {
    int x;
    tabs::TabHandle tab;
    std::string pin;
  };
  std::vector<Item> items;
  for (int i = 0; i < model->count(); ++i) {
    if (!container_->GetTabAtModelIndex(i)->aux_hidden())
      items.push_back({container_->GetIdealBounds(i).x(), model->GetTabAtIndex(i)->GetHandle(), {}});
  }
  for (const Room& room : rooms_) {
    if (!room.pin.empty() && room.view) items.push_back({room.view->x(), {}, room.pin});
  }
  if (items.empty()) return false;
  std::ranges::stable_sort(items, {}, &Item::x);
  const size_t position = index < 0 ? items.size() - 1 : static_cast<size_t>(index);
  if (position >= items.size()) return true;
  const Item& item = items[position];
  if (!item.pin.empty()) {
    PinPressed(item.pin);
  } else if (tabs::TabInterface* tab = item.tab.Get()) {
    model->ActivateTabAt(model->GetIndexOfTab(tab),
                         TabStripUserGestureDetails(
                             TabStripUserGestureDetails::GestureType::kKeyboard));
  }
  return true;
}

void AuxStripOrganization::PinPressed(const std::string& id) {
  const auto found = pins_.find(id);
  if (!browser_ || found == pins_.end()) return;
  // Opening it makes it that pin's tab, which takes the tile's place.
  OpenPinnedTabEntry(*browser_, found->second);
}

void AuxStripOrganization::FolderPressed(views::View& chip, int64_t id) {
  const BookmarkNode* folder = Folder(id, false);
  if (!browser_ || !folder) return;
  // As a tab group's header does: a click closes or opens the folder's tabs.
  // A folder with none open here has nothing to show that way, so it lists
  // its pages to open instead.
  if (!FolderTabs(id).empty() && expansion_) {
    if (list_) list_->Close();
    // A mouse-close can freeze the old tab widths until the pointer leaves
    // the strip. A deliberate folder toggle needs the full allocation now.
    container_->ExitTabClosingMode();
    expansion_->ToggleFolder(folder);
    return;
  }
  // A press on the chip whose list is open only closes it (SetPopupToggle), as
  // a key press does here; a press on another chip moves the list there.
  if (list_) {
    const bool same = IsFolderListOpen(id);
    list_->Close();
    if (same) return;
  }
  ShowFolderList(chip, id);
}

void AuxStripOrganization::ShowFolderList(views::View& anchor, int64_t id) {
  list_folder_ = id;
  list_ = ShowAuxFolderMenu(browser_.get(), &anchor, id,
                            base::BindOnce(&AuxStripOrganization::FolderListClosed,
                                           weak_.GetWeakPtr(), ++list_generation_));
  if (list_) SetPopupToggle(anchor, *list_);
  QueueRefresh();
}

void AuxStripOrganization::FolderListClosed(int generation) {
  if (generation != list_generation_) return;
  list_.reset();
  for (const Room& room : rooms_)
    if (auto* chip = views::AsViewClass<FolderChip>(room.view.get())) chip->StateUpdated();
}

void AuxStripOrganization::ShowContextMenuForViewImpl(views::View* source, const gfx::Point& point,
                                                      ui::mojom::MenuSourceType source_type) {
  if (!source || !source->GetWidget()) return;
  menu_runner_.reset();
  menu_folder_ = 0;
  menu_pin_.clear();
  menu_source_.SetView(source);
  menu_model_ = std::make_unique<ui::SimpleMenuModel>(this);
  if (auto* chip = views::AsViewClass<FolderChip>(source)) {
    if (!Folder(chip->id(), false)) return;
    menu_folder_ = chip->id();
    menu_model_->AddItem(kShowList, l10n_util::GetStringUTF16(IDS_AUX_STRIP_FOLDER_SHOW));
    menu_model_->AddItem(kBookmarkTab, l10n_util::GetStringUTF16(IDS_AUX_BOOKMARK_THIS_TAB));
    menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
    menu_model_->AddItem(kNewFolderInside, l10n_util::GetStringUTF16(IDS_AUX_NEW_MENU_FOLDER));
    menu_model_->AddItem(kRename, l10n_util::GetStringUTF16(IDS_AUX_RENAME));
    menu_model_->AddItem(kChangeIcon, l10n_util::GetStringUTF16(IDS_AUX_SPACE_CHANGE_ICON));
    menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
    menu_model_->AddItem(kCloseTabs, l10n_util::GetStringUTF16(IDS_AUX_STRIP_FOLDER_CLOSE_TABS));
    menu_model_->AddItem(kDelete, l10n_util::GetStringUTF16(IDS_AUX_DELETE));
    menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
    menu_model_->AddItem(kManageBookmarks, l10n_util::GetStringUTF16(IDS_AUX_MANAGE_BOOKMARKS));
  } else if (auto* tile = views::AsViewClass<PinTile>(source)) {
    menu_pin_ = tile->id();
    menu_model_->AddItem(kOpenPin, l10n_util::GetStringUTF16(IDS_AUX_OPEN));
    menu_model_->AddItem(kUnpin, l10n_util::GetStringUTF16(IDS_TAB_CXMENU_UNPIN_TAB));
  } else {
    return;
  }
  menu_runner_ = std::make_unique<ActionMenu>(menu_model_.get());
  menu_runner_->Run(source->GetWidget(), gfx::Rect(point, gfx::Size()), source_type);
}

bool AuxStripOrganization::IsCommandIdEnabled(int command_id) const {
  switch (command_id) {
    case kManageBookmarks:
    case kShowList:
      return Folder(menu_folder_, false) != nullptr;
    case kOpenPin:
    case kUnpin:
      return pins_.contains(menu_pin_);
    case kCloseTabs:
      return !FolderTabs(menu_folder_).empty();
    case kBookmarkTab: {
      auto* tabs = browser_ ? browser_->GetTabStripModel() : nullptr;
      auto* contents = tabs ? tabs->GetActiveWebContents() : nullptr;
      return Folder(menu_folder_, true) && contents &&
             contents->GetLastCommittedURL().is_valid();
    }
    case kNewFolderInside:
    case kRename:
    case kChangeIcon:
    case kDelete:
      return Folder(menu_folder_, true) != nullptr;
    default:
      return false;
  }
}

void AuxStripOrganization::ExecuteCommand(int command_id, int event_flags) {
  views::View* source = menu_source_.view();
  if (!browser_ || !source || !source->GetWidget() || !IsCommandIdEnabled(command_id)) return;
  const int64_t id = menu_folder_;
  if (command_id == kOpenPin) {
    PinPressed(menu_pin_);
    return;
  }
  if (command_id == kUnpin) {
    auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get());
    if (window)
      UnpinOrganizationEntry(*browser_->GetProfile(), menu_pin_, window->ActiveSpaceId(),
                             base::BindOnce(
                                 [](base::WeakPtr<AuxStripOrganization> self, bool) {
                                   if (self) self->QueueRefresh();
                                 },
                                 weak_.GetWeakPtr()));
    return;
  }
  if (command_id == kManageBookmarks) {
    // As the sidebar folder row's Manage Bookmarks does.
    NavigateParams params(browser_.get(), GURL("chrome://bookmarks/"), ui::PAGE_TRANSITION_LINK);
    params.disposition = WindowOpenDisposition::kCurrentTab;
    Navigate(&params);
    return;
  }
  const BookmarkNode* folder = Folder(id, command_id != kNewFolderInside &&
                                              command_id != kShowList &&
                                              command_id != kCloseTabs);
  if (!folder) return;
  // Each answer finds the folder again: it can go while a dialog is up.
  switch (command_id) {
    case kShowList:
      if (list_) list_->Close();
      ShowFolderList(*source, id);
      break;
    case kBookmarkTab:
      BookmarkActiveTabInFolder(*browser_, id);
      break;
    case kNewFolderInside: {
      const std::u16string caption = l10n_util::GetStringUTF16(IDS_AUX_NEW_FOLDER);
      ShowOrganizationNameDialog(*source, caption, caption, std::nullopt, base::BindOnce(
          [](base::WeakPtr<AuxStripOrganization> self, int64_t id, std::u16string name,
             std::u16string) {
            base::TrimWhitespace(name, base::TRIM_ALL, &name);
            const BookmarkNode* parent = self ? self->Folder(id, false) : nullptr;
            if (parent && !name.empty())
              self->Model()->AddFolder(parent, parent->children().size(), name);
          }, weak_.GetWeakPtr(), id));
      break;
    }
    case kRename:
      ShowOrganizationNameDialog(*source, l10n_util::GetStringUTF16(IDS_AUX_RENAME_FOLDER),
          folder->GetTitle(), std::nullopt, base::BindOnce(
              [](base::WeakPtr<AuxStripOrganization> self, int64_t id, std::u16string name,
                 std::u16string) {
                base::TrimWhitespace(name, base::TRIM_ALL, &name);
                const BookmarkNode* node = self ? self->Folder(id, true) : nullptr;
                // An empty name keeps the old one, as the sidebar's rename does.
                if (node && !name.empty() && name != node->GetTitle())
                  self->Model()->SetTitle(node, name,
                                          bookmarks::metrics::BookmarkEditSource::kUser);
              }, weak_.GetWeakPtr(), id));
      break;
    case kChangeIcon:
      ShowAuxEmojiPicker(source, base::BindOnce(
          [](base::WeakPtr<AuxStripOrganization> self, int64_t id, std::u16string icon) {
            const BookmarkNode* node = self ? self->Folder(id, true) : nullptr;
            if (!node) return;
            if (icon.empty())
              self->Model()->DeleteNodeMetaInfo(node, kFolderIconKey);
            else
              self->Model()->SetNodeMetaInfo(node, kFolderIconKey, base::UTF16ToUTF8(icon));
          }, weak_.GetWeakPtr(), id), base::UTF8ToUTF16(FolderIcon(*folder)));
      break;
    case kCloseTabs: {
      // As Chrome's Close Group does: the folder's open tabs close, and the
      // folder and its pages stay.
      TabStripModel* model = browser_->GetTabStripModel();
      std::vector<tabs::TabHandle> handles;
      for (tabs::TabInterface* tab : FolderTabs(id)) handles.push_back(tab->GetHandle());
      for (const tabs::TabHandle& handle : handles) {
        tabs::TabInterface* tab = handle.Get();
        const int index = tab ? model->GetIndexOfTab(tab) : TabStripModel::kNoTab;
        if (index != TabStripModel::kNoTab)
          model->CloseWebContentsAt(index, TabCloseTypes::CLOSE_USER_GESTURE |
                                               TabCloseTypes::CLOSE_CREATE_HISTORICAL_TAB);
      }
      break;
    }
    case kDelete:
      // The sidebar's own confirmation, in its words.
      ShowBookmarkDeleteConfirmation(
          source->GetWidget()->GetNativeWindow(), l10n_util::GetStringUTF16(IDS_AUX_DELETE_FOLDER),
          folder->GetTitle().empty()
              ? l10n_util::GetStringUTF16(IDS_AUX_DELETE_FOLDER_BODY)
              : l10n_util::GetStringFUTF16(IDS_AUX_DELETE_NAMED_FOLDER_BODY, folder->GetTitle()),
          base::BindOnce(
              [](base::WeakPtr<AuxStripOrganization> self, int64_t id, bool accepted) {
                const BookmarkNode* node = accepted && self ? self->Folder(id, true) : nullptr;
                if (node)
                  self->Model()->Remove(node, bookmarks::metrics::BookmarkEditSource::kUser,
                                        FROM_HERE);
              }, weak_.GetWeakPtr(), id));
      break;
  }
}
}  // namespace aux
