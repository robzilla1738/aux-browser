// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_profile_preview_region_owner.h"

#include <cmath>
#include <memory>
#include <string>
#include <utility>
#include <vector>

#include "base/check.h"
#include "base/functional/bind.h"
#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_attributes_entry.h"
#include "chrome/browser/profiles/profile_attributes_storage.h"
#include "chrome/browser/profiles/profile_avatar_icon_util.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/ui/aux_profile_preview_data.h"
#include "chrome/browser/ui/browser_init_state.h"
#include "chrome/browser/ui/browser_window/public/browser_collection.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/profile_browser_collection.h"
#include "chrome/browser/ui/unload_controller.h"
#include "chrome/browser/ui/views/frame/aux_profile_preview_page.h"
#include "chrome/browser/ui/views/frame/aux_profile_search_button.h"
#include "chrome/browser/ui/views/frame/aux_profile_switch_workspaces.h"
#include "chrome/browser/ui/views/frame/aux_vertical_sidebar_profile_button.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h"
#include "chrome/browser/ui/views/profiles/aux_profile_display_label.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/image/image.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/views/view.h"
#include "ui/views/view_utils.h"

namespace aux {
namespace {

// The header avatar is drawn at this size; placeholder avatars are rendered
// for it with their usual padding.
constexpr int kPreviewAvatarSize = 20;

// Index of the region surface the page's rows stand in for.
constexpr size_t kScrollSurface = 2;

// The page lists at most this many entries from the bookmarks bar.
constexpr size_t kMaxBookmarks = 4;

// Below this the gesture has not moved the preview.
constexpr float kRestProgress = 0.001f;

// True when `target` already has a usable window of its own besides
// `source`: a normal window that is not the hidden switch cache and is not
// closing. A preview never creates a hidden workspace next to one.
bool HasOtherNormalWindow(BrowserWindowInterface& source, Profile& target) {
  ProfileBrowserCollection* collection =
      ProfileBrowserCollection::GetForProfile(target.GetOriginalProfile());
  if (!collection) {
    return false;
  }
  const base::FilePath& path = target.GetOriginalProfile()->GetPath();
  bool found = false;
  collection->ForEach([&](BrowserWindowInterface* window) {
    const BrowserInitState* init =
        window ? BrowserInitState::From(window) : nullptr;
    const UnloadController* unload =
        window ? UnloadController::From(window) : nullptr;
    if (!window || window == &source || !init || !unload ||
        init->is_aux_profile_switch_cache() ||
        unload->is_attempting_to_close_browser() ||
        window->GetType() != BrowserWindowInterface::TYPE_NORMAL ||
        !window->GetProfile() ||
        window->GetProfile()->GetOriginalProfile()->GetPath() != path) {
      return true;
    }
    found = true;
    return false;
  });
  return found;
}

// The titles of the first entries on a profile's bookmarks bar, folders
// included, as the bar shows them.
std::vector<std::u16string> BookmarkTitles(Profile* profile) {
  std::vector<std::u16string> titles;
  const bookmarks::BookmarkModel* model =
      profile ? BookmarkModelFactory::GetForBrowserContext(
                    profile->GetOriginalProfile())
              : nullptr;
  if (!model || !model->loaded() || !model->bookmark_bar_node()) {
    return titles;
  }
  for (const auto& node : model->bookmark_bar_node()->children()) {
    if (titles.size() == kMaxBookmarks) {
      break;
    }
    if (node) {
      titles.emplace_back(node->GetTitle());
    }
  }
  return titles;
}

}  // namespace

ProfilePreviewRegionOwner::ProfilePreviewRegionOwner(
    BrowserWindowInterface& browser,
    VerticalTabStripRegionView& region)
    : browser_(browser.GetWeakPtr()),
      region_(&region),
      presentation_(region,
                    region.GetAuxProfilePreviewSurfaces(),
                    region.GetAuxProfilePreviewTopBoundary()),
      request_(browser, presentation_.borrowed_views()) {}

ProfilePreviewRegionOwner::~ProfilePreviewRegionOwner() {
  request_.CancelPendingPreviewCommit();
  presentation_.Reset(false);
}

bool ProfilePreviewRegionOwner::Begin(const base::FilePath& target,
                                      int direction) {
  BrowserWindowInterface* browser = browser_.get();
  auto* region = views::AsViewClass<VerticalTabStripRegionView>(region_.view());
  if (committing_ || !browser || !region || target.empty() ||
      (direction != 1 && direction != -1) || !g_browser_process ||
      !g_browser_process->profile_manager() || !browser->GetProfile() ||
      browser->GetProfile()->IsOffTheRecord() ||
      browser->GetProfile()->GetOriginalProfile()->GetPath() == target) {
    return false;
  }
  // Views may be destroyed by any step below; check after each one.
  base::WeakPtr<ProfilePreviewRegionOwner> alive = weak_factory_.GetWeakPtr();
  request_.CancelPendingPreviewCommit();
  presentation_.Reset(true);
  if (!alive) {
    return false;
  }

  ProfileManager* manager = g_browser_process->profile_manager();
  const bool loaded = manager->GetProfileByPath(target);
  ProfilePagePreviewPageView* page = GetPage(target);
  if (!page || !PopulatePage(*page, target) || !alive) {
    return false;
  }
  views::ViewTracker page_lifetime(page);
  if (!UpdatePageGeometry(*page)) {
    return false;
  }

  // Show the target's own sidebar when it has a workspace; otherwise the
  // page draws the profile's details.
  bool live = false;
  if (Profile* profile = manager->GetProfileByPath(target)) {
    BrowserWindowInterface* workspace =
        FindProfileSwitchWorkspace(browser, target);
    if (!workspace && !HasOtherNormalWindow(*browser, *profile)) {
      workspace = GetOrCreateProfileSwitchWorkspace(browser, profile,
                                                    /*ensure_tab=*/false);
    }
    if (!alive || !page_lifetime.view() || !browser_) {
      return false;
    }
    BrowserView* view =
        workspace ? BrowserView::GetBrowserViewForBrowser(workspace) : nullptr;
    VerticalTabStripRegionView* target_region =
        view ? view->vertical_tab_strip_region_view() : nullptr;
    if (target_region && target_region != region) {
      // The hidden workspace's sidebar takes this sidebar's size so its rows
      // land exactly where the preview shows them.
      views::ViewTracker target_lifetime(target_region);
      target_region->SetSize(region->size());
      if (!alive || !target_lifetime.view() || !page_lifetime.view()) {
        return false;
      }
      target_region->DeprecatedLayoutImmediately();
      if (!alive || !target_lifetime.view() || !page_lifetime.view()) {
        return false;
      }
      live = presentation_.BindPreview(
          *target_region, target_region->GetAuxProfilePreviewSurfaces(),
          target_region->GetAuxProfilePreviewTopBoundary(), *page,
          *page->live_host(), direction);
    }
  }
  if (!alive || !page_lifetime.view()) {
    return false;
  }
  page->ShowLiveContent(live);
  if (!alive || !page_lifetime.view()) {
    return false;
  }
  if (!live && !presentation_.BindFallback(*page, direction)) {
    return false;
  }
  target_ = target;
  direction_ = direction;
  progress_ = 0;
  if (!loaded) {
    RequestPrewarm(target);
  }
  return !!alive;
}

void ProfilePreviewRegionOwner::Update(float progress) {
  progress_ = progress;
  presentation_.Update(progress);
}

void ProfilePreviewRegionOwner::OnPreviewFrame() {
  request_.OnPreviewFrame();
}

bool ProfilePreviewRegionOwner::Commit(
    ProfileSwitchRequest::Completion completion) {
  CHECK(completion);
  if (committing_ || target_.empty() || !browser_ || !region_.view()) {
    return false;
  }
  committing_ = true;
  auto done = base::BindOnce(&ProfilePreviewRegionOwner::Complete,
                             weak_factory_.GetWeakPtr(), std::move(completion));
  // A live preview the gesture has moved waits for its frames to settle. A
  // fallback page, or a switch chosen by click or key with nothing moved,
  // slides fully in and starts at once.
  if (HasLivePreview() && std::abs(progress_) >= kRestProgress) {
    request_.QueuePreviewCommit(target_, std::move(done));
    return true;
  }
  base::WeakPtr<ProfilePreviewRegionOwner> alive = weak_factory_.GetWeakPtr();
  presentation_.Update(static_cast<float>(direction_));
  if (!alive || !browser_) {
    return false;
  }
  request_.Start(target_, std::move(done));
  return true;
}

void ProfilePreviewRegionOwner::Cancel() {
  if (committing_) {
    return;
  }
  request_.CancelPendingPreviewCommit();
  presentation_.Reset(false);
  target_.clear();
  direction_ = 0;
  progress_ = 0;
}

ProfilePagePreviewPageView* ProfilePreviewRegionOwner::GetPage(
    const base::FilePath& target) {
  views::View* region = region_.view();
  if (!region || target.empty()) {
    return nullptr;
  }
  auto it = pages_.find(target);
  if (it != pages_.end()) {
    if (auto* page =
            views::AsViewClass<ProfilePagePreviewPageView>(it->second.view())) {
      return page;
    }
    pages_.erase(it);
  }
  base::WeakPtr<ProfilePreviewRegionOwner> alive = weak_factory_.GetWeakPtr();
  auto owned = std::make_unique<ProfilePagePreviewPageView>();
  views::ViewTracker page_lifetime(owned.get());
  auto* page = region->AddChildView(std::move(owned));
  if (!alive || !page_lifetime.view()) {
    return nullptr;
  }
  pages_.try_emplace(target, page);
  return page;
}

bool ProfilePreviewRegionOwner::UpdatePageGeometry(
    ProfilePagePreviewPageView& page) {
  auto* region = views::AsViewClass<VerticalTabStripRegionView>(region_.view());
  if (!region) {
    return false;
  }
  const ProfilePreviewSurfaces surfaces = region->GetAuxProfilePreviewSurfaces();
  const gfx::Rect bounds = ProfilePreviewPresentation::PreviewBounds(
      *region, surfaces, region->GetAuxProfilePreviewTopBoundary());
  // A region part's bounds in page coordinates; empty unless the part is
  // shown inside this region.
  auto in_page = [&](const views::View* part) {
    gfx::Rect rect;
    if (part && part->GetVisible() && part->parent() &&
        region->Contains(part)) {
      rect = views::View::ConvertRectToTarget(part->parent(), region,
                                              part->bounds());
    }
    rect.Offset(0, -bounds.y());
    return rect;
  };
  const gfx::Rect profile = in_page(region->GetAuxSidebarProfileButton());
  const gfx::Rect search = in_page(region->GetAuxSidebarSearchButton());
  const gfx::Rect scroll = in_page(surfaces[kScrollSurface]);
  base::WeakPtr<ProfilePreviewRegionOwner> alive = weak_factory_.GetWeakPtr();
  views::ViewTracker page_lifetime(&page);
  page.SetBoundsRect(bounds);
  if (!alive || !page_lifetime.view()) {
    return false;
  }
  page.SetFallbackGeometry(profile, search, scroll);
  return alive && page_lifetime.view();
}

bool ProfilePreviewRegionOwner::PopulatePage(ProfilePagePreviewPageView& page,
                                             const base::FilePath& target) {
  BrowserWindowInterface* browser = browser_.get();
  ProfileManager* manager =
      g_browser_process ? g_browser_process->profile_manager() : nullptr;
  if (!browser || !manager) {
    return false;
  }
  base::WeakPtr<ProfilePreviewRegionOwner> alive = weak_factory_.GetWeakPtr();
  views::ViewTracker page_lifetime(&page);
  Profile* profile = manager->GetProfileByPath(target);
  ProfileAttributesStorage& storage = manager->GetProfileAttributesStorage();
  const ProfileAttributesEntry* entry =
      storage.GetProfileAttributesWithPath(target);
  size_t visible_profiles = 0;
  for (const ProfileAttributesEntry* other :
       storage.GetAllProfilesAttributesSortedForDisplay()) {
    if (other && !other->IsOmitted()) {
      ++visible_profiles;
    }
  }
  gfx::ImageSkia avatar;
  // The placeholder silhouette is left to the page's monogram.
  if (entry &&
      entry->GetAvatarIconIndex() != profiles::GetPlaceholderAvatarIndex()) {
    avatar = entry->GetAvatarIcon(kPreviewAvatarSize).AsImageSkia();
  }
  const std::u16string name =
      ProfileDisplayLabel(entry, profile, visible_profiles);
  ProfilePreviewData data = GetProfilePreviewData(*browser, target);
  std::vector<std::u16string> bookmarks = BookmarkTitles(profile);
  if (!alive || !page_lifetime.view()) {
    return false;
  }
  page.SetProfile(name, avatar);
  if (!alive || !page_lifetime.view() || !UpdatePageGeometry(page)) {
    return false;
  }
  page.SetFallbackData(std::move(data.tabs), std::move(bookmarks));
  return alive && page_lifetime.view();
}

void ProfilePreviewRegionOwner::RequestPrewarm(const base::FilePath& target) {
  ProfileManager* manager =
      g_browser_process ? g_browser_process->profile_manager() : nullptr;
  if (!manager || target.empty() || manager->GetProfileByPath(target) ||
      !pending_prewarm_.insert(target).second) {
    return;
  }
  base::WeakPtr<ProfilePreviewRegionOwner> alive = weak_factory_.GetWeakPtr();
  const bool started = manager->LoadProfileByPath(
      target, /*incognito=*/false,
      base::BindOnce(&ProfilePreviewRegionOwner::OnPrewarmed,
                     weak_factory_.GetWeakPtr(),
                     manager->GetWeakPtrForAuxProfilePreview(), target));
  if (alive && !started) {
    pending_prewarm_.erase(target);
  }
}

void ProfilePreviewRegionOwner::OnPrewarmed(
    base::WeakPtr<ProfileManager> manager,
    base::FilePath target,
    Profile* loaded) {
  pending_prewarm_.erase(target);
  if (!manager || !browser_ || !region_.view() || !loaded ||
      loaded->GetOriginalProfile()->GetPath() != target) {
    return;
  }
  base::WeakPtr<ProfilePreviewRegionOwner> alive = weak_factory_.GetWeakPtr();
  // Ready a hidden workspace now so the next preview of this profile is live.
  if (!HasOtherNormalWindow(*browser_.get(), *loaded)) {
    GetOrCreateProfileSwitchWorkspace(browser_.get(), loaded,
                                      /*ensure_tab=*/false);
    if (!alive || !browser_ || !region_.view()) {
      return;
    }
  }
  // Only refresh a page that still exists; never bring back one that was
  // removed while the profile loaded.
  auto it = pages_.find(target);
  if (it == pages_.end()) {
    return;
  }
  auto* page =
      views::AsViewClass<ProfilePagePreviewPageView>(it->second.view());
  if (!page || !PopulatePage(*page, target) || !alive) {
    return;
  }
  // The preview still on screen switches to the live sidebar, where the
  // gesture left it.
  if (target_ == target && !committing_) {
    const float progress = progress_;
    const int direction = direction_;
    if (Begin(target, direction) && alive) {
      Update(progress);
    }
  }
}

void ProfilePreviewRegionOwner::Complete(
    ProfileSwitchRequest::Completion completion,
    Browser* result) {
  committing_ = false;
  target_.clear();
  direction_ = 0;
  progress_ = 0;
  base::WeakPtr<BrowserWindowInterface> sender = browser_;
  presentation_.Reset(false);
  // Resetting can close the window; report no result for a closed one.
  std::move(completion).Run(sender ? result : nullptr);
}

}  // namespace aux
