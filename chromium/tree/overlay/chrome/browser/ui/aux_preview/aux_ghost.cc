// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/aux_preview/aux_ghost.h"

#include <algorithm>
#include <memory>
#include <utility>

#include "base/uuid.h"
#include "chrome/browser/aux/aux_experiments.h"
#include "chrome/browser/prefs/incognito_mode_prefs.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_init_state.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/navigator/browser_navigator.h"
#include "chrome/browser/ui/navigator/browser_navigator_params.h"
#include "chrome/browser/ui/tabs/tab_enums.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/unload_controller.h"
#include "chrome/browser/ui/views/frame/aux_split_commands.h"
#include "components/split_tabs/split_pane_tree.h"
#include "components/split_tabs/split_tab_visual_data.h"
#include "components/tabs/public/split_tab_data.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/site_instance.h"
#include "content/public/browser/storage_partition_config.h"
#include "content/public/browser/web_contents.h"
#include "content/public/common/referrer.h"
#include "ui/base/page_transition_types.h"
#include "ui/base/window_open_disposition.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace aux::preview {
namespace {

bool BusyBrowser(const BrowserWindowInterface* browser) {
  const auto* init = browser ? BrowserInitState::From(browser) : nullptr;
  const auto* unload = browser ? UnloadController::From(browser) : nullptr;
  return !browser || !init || init->is_aux_profile_switch_cache() || !unload ||
         unload->is_attempting_to_close_browser() || unload->is_delete_scheduled();
}

bool SafeGhostUrl(const GURL& url) {
  return url.is_valid() && url.SchemeIsHTTPOrHTTPS() && !url.has_username() &&
         !url.has_password();
}

// The address "Open normally" carries: what the Ghost shows, or failing that
// what it last committed.
GURL GhostAddress(content::WebContents* contents) {
  const GURL& visible = contents->GetVisibleURL();
  return visible.is_valid() ? visible : contents->GetLastCommittedURL();
}

}  // namespace

bool CanCreateGhost(Profile* space) {
  return space && space->IsRegularProfile() && !space->IsOffTheRecord() &&
         IncognitoModePrefs::IsIncognitoAllowed(space) &&
         experiments::IsOn(space, experiments::Experiment::kGhostTabs);
}

std::unique_ptr<content::WebContents> CreateGhostContents(Profile* space,
                                                          const GURL& url) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (!CanCreateGhost(space)) {
    return nullptr;
  }
  const auto partition = content::StoragePartitionConfig::Create(
      space, aux::ghost::kPartitionDomain,
      base::Uuid::GenerateRandomV4().AsLowercaseString(), /*in_memory=*/true);
  auto site_instance = content::SiteInstance::CreateForFixedStoragePartition(
      space, url, partition);
  content::WebContents::CreateParams create_params(space,
                                                   std::move(site_instance));
  return content::WebContents::Create(create_params);
}

tabs::TabInterface* OpenGhostTab(BrowserWindowInterface* browser,
                                 const GURL& url,
                                 content::RenderFrameHost* initiator) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (BusyBrowser(browser) ||
      browser->GetType() != BrowserWindowInterface::TYPE_NORMAL ||
      !SafeGhostUrl(url)) {
    return nullptr;
  }
  Profile* space = browser->GetProfile();
  auto* strip = browser->GetTabStripModel();
  if (!CanCreateGhost(space) || !strip) {
    return nullptr;
  }
  int anchor_index = strip->active_index();
  if (initiator) {
    auto* source = content::WebContents::FromRenderFrameHost(initiator);
    const int source_index =
        source ? strip->GetIndexOfWebContents(source) : TabStripModel::kNoTab;
    if (!initiator->IsActive() || initiator->GetBrowserContext() != space ||
        source_index == TabStripModel::kNoTab) {
      return nullptr;
    }
    anchor_index = source_index;
  }
  auto contents = CreateGhostContents(space, url);
  if (!contents) {
    return nullptr;
  }
  const int target_index =
      anchor_index != TabStripModel::kNoTab
          ? std::max(anchor_index + 1, strip->IndexOfFirstNonPinnedTab())
          : -1;
  const ui::PageTransition transition =
      initiator ? ui::PAGE_TRANSITION_LINK : ui::PAGE_TRANSITION_TYPED;
  NavigateParams params(browser, url, transition);
  params.contents_to_insert = std::move(contents);
  params.disposition = WindowOpenDisposition::kNewForegroundTab;
  params.tabstrip_index = target_index;
  params.tabstrip_add_types =
      AddTabTypes::ADD_ACTIVE |
      (target_index != -1 ? AddTabTypes::ADD_FORCE_INDEX : AddTabTypes::ADD_NONE);
  params.window_action = NavigateParams::WindowAction::kShowWindow;
  params.initiator_origin = url::Origin();
  Navigate(&params);

  auto* inserted = params.navigated_or_inserted_contents.get();
  if (!inserted || !aux::ghost::IsGhost(inserted) ||
      strip->GetIndexOfWebContents(inserted) == TabStripModel::kNoTab) {
    return nullptr;
  }
  content::NavigationController::LoadURLParams load_params(url);
  load_params.transition_type = transition;
  load_params.referrer = content::Referrer();
  load_params.initiator_origin = url::Origin();
  inserted->GetController().LoadURLWithParams(load_params);
  return tabs::TabInterface::MaybeGetFromContents(inserted);
}

bool CanOpenGhostNormally(const tabs::TabInterface& ghost) {
  auto* contents = ghost.GetContents();
  auto* browser = ghost.GetBrowserWindowInterface();
  return contents && aux::ghost::IsGhost(contents) && !BusyBrowser(browser) &&
         browser->GetType() == BrowserWindowInterface::TYPE_NORMAL &&
         browser->GetTabStripModel() && SafeGhostUrl(GhostAddress(contents));
}

bool OpenGhostNormally(tabs::TabInterface* ghost) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (!ghost || !CanOpenGhostNormally(*ghost)) {
    return false;
  }
  auto* browser = ghost->GetBrowserWindowInterface();
  auto* strip = browser->GetTabStripModel();
  const GURL url = GhostAddress(ghost->GetContents());
  const tabs::TabHandle ghost_handle = ghost->GetHandle();
  const int ghost_index = strip->GetIndexOfTab(ghost);

  // If this Ghost pane is paired in a Split View, remember its partner and
  // layout so we can promote it in-place inside the split cleanly without
  // leaking Ghost state.
  tabs::TabHandle split_partner;
  split_tabs::SplitPaneTree::Axis split_axis =
      split_tabs::SplitPaneTree::Axis::kHorizontal;
  bool ghost_was_before = false;
  if (std::optional<split_tabs::SplitTabId> split_id = ghost->GetSplit()) {
    if (const auto* data = strip->GetSplitData(*split_id)) {
      const auto members = data->ListTabs();
      if (members.size() == 2) {
        ghost_was_before = (members.front() == ghost);
        tabs::TabInterface* other =
            ghost_was_before ? members.back() : members.front();
        if (other && other != ghost) {
          split_partner = other->GetHandle();
        }
        if (data->visual_data() &&
            data->visual_data()->split_layout() ==
                split_tabs::SplitTabLayout::kStacked) {
          split_axis = split_tabs::SplitPaneTree::Axis::kVertical;
        }
      }
    }
  }

  const int target_index =
      ghost_index != TabStripModel::kNoTab
          ? std::max(ghost_index + 1, strip->IndexOfFirstNonPinnedTab())
          : -1;
  NavigateParams nav(browser, url, ui::PAGE_TRANSITION_LINK);
  nav.disposition = WindowOpenDisposition::kNewForegroundTab;
  nav.tabstrip_index = target_index;
  nav.tabstrip_add_types =
      AddTabTypes::ADD_ACTIVE |
      (target_index != -1 ? AddTabTypes::ADD_FORCE_INDEX : AddTabTypes::ADD_NONE);
  nav.window_action = NavigateParams::WindowAction::kShowWindow;
  nav.initiator_origin = url::Origin();
  Navigate(&nav);

  auto* opened = nav.navigated_or_inserted_contents.get();
  if (!opened || aux::ghost::IsGhost(opened) ||
      strip->GetIndexOfWebContents(opened) == TabStripModel::kNoTab) {
    return false;
  }
  tabs::TabInterface* opened_tab = tabs::TabInterface::MaybeGetFromContents(opened);
  const tabs::TabHandle opened_handle =
      opened_tab ? opened_tab->GetHandle() : tabs::TabHandle::Null();
  if (tabs::TabInterface* still = ghost_handle.Get()) {
    const int idx = strip->GetIndexOfTab(still);
    if (idx != TabStripModel::kNoTab) {
      strip->CloseWebContentsAt(idx, TabCloseTypes::CLOSE_USER_GESTURE);
    }
  }
  if (tabs::TabInterface* partner = split_partner.Get();
      partner && opened_handle.Get() && !partner->IsSplit() &&
      !opened_handle.Get()->IsSplit() &&
      strip->GetIndexOfTab(partner) != TabStripModel::kNoTab &&
      strip->GetIndexOfTab(opened_handle.Get()) != TabStripModel::kNoTab) {
    aux::JoinNativeSplit(*browser, partner, opened_handle.Get(), split_axis,
                         ghost_was_before);
    const int idx = strip->GetIndexOfTab(opened_handle.Get());
    if (idx != TabStripModel::kNoTab) {
      strip->ActivateTabAt(idx);
    }
  }
  return true;
}

bool CanSplitWithGhost(BrowserWindowInterface* browser,
                       tabs::TabInterface* anchor,
                       const GURL& url) {
  if (BusyBrowser(browser) ||
      browser->GetType() != BrowserWindowInterface::TYPE_NORMAL ||
      !CanCreateGhost(browser->GetProfile())) {
    return false;
  }
  auto* strip = browser->GetTabStripModel();
  if (!strip || strip->closing_all()) {
    return false;
  }
  tabs::TabInterface* target = anchor ? anchor : strip->GetActiveTab();
  if (!target || strip->GetIndexOfTab(target) == TabStripModel::kNoTab ||
      target->IsPinned() || target->GetGroup().has_value() ||
      aux::ghost::IsGhost(target->GetContents())) {
    return false;
  }
  if (target->IsSplit()) {
    const auto* data = strip->GetSplitData(*target->GetSplit());
    if (!data || data->ListTabs().size() >= split_tabs::SplitPaneTree::kMaxPanes) {
      return false;
    }
  }
  const GURL resolved =
      url.is_valid() ? url
                     : (target->GetContents() ? GhostAddress(target->GetContents())
                                              : GURL());
  return SafeGhostUrl(resolved);
}

tabs::TabInterface* OpenSplitWithGhost(BrowserWindowInterface* browser,
                                       tabs::TabInterface* anchor,
                                       const GURL& url,
                                       content::RenderFrameHost* initiator) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (BusyBrowser(browser) ||
      browser->GetType() != BrowserWindowInterface::TYPE_NORMAL) {
    return nullptr;
  }
  Profile* space = browser->GetProfile();
  auto* strip = browser->GetTabStripModel();
  if (!CanCreateGhost(space) || !strip || strip->closing_all()) {
    return nullptr;
  }
  tabs::TabInterface* target = anchor ? anchor : strip->GetActiveTab();
  if (initiator) {
    auto* source = content::WebContents::FromRenderFrameHost(initiator);
    if (!initiator->IsActive() || initiator->GetBrowserContext() != space ||
        !source) {
      return nullptr;
    }
    if (auto* source_tab = tabs::TabInterface::MaybeGetFromContents(source)) {
      target = source_tab;
    }
  }
  if (!target) {
    return nullptr;
  }
  const GURL resolved =
      url.is_valid() ? url
                     : (target->GetContents() ? GhostAddress(target->GetContents())
                                              : GURL());
  if (!CanSplitWithGhost(browser, target, resolved)) {
    return nullptr;
  }
  const tabs::TabHandle anchor_handle = target->GetHandle();
  const int anchor_index = strip->GetIndexOfTab(target);
  if (anchor_index == TabStripModel::kNoTab) {
    return nullptr;
  }
  auto contents = CreateGhostContents(space, resolved);
  if (!contents) {
    return nullptr;
  }
  const int target_index =
      std::max(anchor_index + 1, strip->IndexOfFirstNonPinnedTab());
  const ui::PageTransition transition =
      initiator ? ui::PAGE_TRANSITION_LINK : ui::PAGE_TRANSITION_TYPED;
  NavigateParams params(browser, resolved, transition);
  params.contents_to_insert = std::move(contents);
  params.disposition = WindowOpenDisposition::kNewBackgroundTab;
  params.tabstrip_index = target_index;
  params.tabstrip_add_types = AddTabTypes::ADD_FORCE_INDEX;
  params.window_action = NavigateParams::WindowAction::kShowWindow;
  params.initiator_origin = url::Origin();
  Navigate(&params);

  auto* inserted = params.navigated_or_inserted_contents.get();
  tabs::TabInterface* ghost_tab =
      inserted ? tabs::TabInterface::MaybeGetFromContents(inserted) : nullptr;
  tabs::TabInterface* live_anchor = anchor_handle.Get();
  if (!inserted || !ghost_tab || !aux::ghost::IsGhost(inserted) ||
      strip->GetIndexOfTab(ghost_tab) == TabStripModel::kNoTab) {
    return nullptr;
  }
  if (!live_anchor ||
      strip->GetIndexOfTab(live_anchor) == TabStripModel::kNoTab) {
    const int idx = strip->GetIndexOfTab(ghost_tab);
    if (idx != TabStripModel::kNoTab) {
      strip->CloseWebContentsAt(idx, TabCloseTypes::CLOSE_NONE);
    }
    return nullptr;
  }

  // Pair Left = normal tab, Right = Ghost tab in ONE native Chromium Split View.
  const bool joined = aux::JoinNativeSplit(
      *browser, live_anchor, ghost_tab,
      split_tabs::SplitPaneTree::Axis::kHorizontal, /*before=*/false);
  if (!joined) {
    const int idx = strip->GetIndexOfTab(ghost_tab);
    if (idx != TabStripModel::kNoTab) {
      strip->CloseWebContentsAt(idx, TabCloseTypes::CLOSE_NONE);
    }
    return nullptr;
  }
  content::NavigationController::LoadURLParams load_params(resolved);
  load_params.transition_type = transition;
  load_params.referrer = content::Referrer();
  load_params.initiator_origin = url::Origin();
  inserted->GetController().LoadURLWithParams(load_params);
  const int ghost_idx = strip->GetIndexOfTab(ghost_tab);
  if (ghost_idx != TabStripModel::kNoTab) {
    strip->ActivateTabAt(ghost_idx);
  }
  return ghost_tab;
}

}  // namespace aux::preview
