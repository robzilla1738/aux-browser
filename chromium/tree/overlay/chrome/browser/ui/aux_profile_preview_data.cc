// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/ui/aux_profile_preview_data.h"

#include <algorithm>

#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/ui/browser_init_state.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/profile_browser_collection.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/unload_controller.h"
#include "chrome/browser/ui/views/frame/aux_profile_switch_workspaces.h"
#include "content/public/browser/web_contents.h"

namespace aux {
namespace {

bool ShowsProfile(BrowserWindowInterface& window, const base::FilePath& path) {
  auto* profile = window.GetProfile();
  return profile && profile->GetOriginalProfile()->GetPath() == path;
}

ProfilePreviewData ReadLivePreview(BrowserWindowInterface& source,
                                   const base::FilePath& path) {
  auto* manager =
      g_browser_process ? g_browser_process->profile_manager() : nullptr;
  auto* profile = manager ? manager->GetProfileByPath(path) : nullptr;
  if (!profile) {
    return {};
  }

  auto* windows =
      ProfileBrowserCollection::GetForProfile(profile->GetOriginalProfile());
  if (!windows) {
    return {};
  }

  ProfilePreviewData live;
  windows->ForEach([&](BrowserWindowInterface* window) {
    if (!window || window == &source) {
      return true;
    }
    auto* state = BrowserInitState::From(window);
    auto* unload = UnloadController::From(window);
    if (!state || state->is_aux_profile_switch_cache() || !unload ||
        unload->is_attempting_to_close_browser() ||
        window->GetType() != BrowserWindowInterface::TYPE_NORMAL ||
        !ShowsProfile(*window, path)) {
      return true;
    }
    if (const auto* tabs = window->GetTabStripModel()) {
      live = CaptureProfilePreviewData(*tabs);
    }
    return live.tabs.empty();
  });
  return live;
}

ProfilePreviewData ReadCachedPreview(BrowserWindowInterface& source,
                                     const base::FilePath& path) {
  auto* workspace = FindProfileSwitchWorkspace(&source, path);
  if (workspace && workspace != &source) {
    auto* state = BrowserInitState::From(workspace);
    if (state && state->is_aux_profile_switch_cache() &&
        workspace->GetType() == BrowserWindowInterface::TYPE_NORMAL) {
      if (const auto* tabs = workspace->GetTabStripModel()) {
        return CaptureProfilePreviewData(*tabs);
      }
    }
  }
  return {};
}

}  // namespace

ProfilePreviewData CaptureProfilePreviewData(const TabStripModel& model) {
  ProfilePreviewData preview;
  preview.selected_index = std::max(0, model.active_index());
  for (int index = 0; index < model.count(); ++index) {
    if (auto* page = model.GetWebContentsAt(index)) {
      preview.tabs.push_back({.title = page->GetTitle(),
                              .active = preview.selected_index == index,
                              .pinned = model.IsTabPinned(index)});
    }
  }
  return preview;
}

ProfilePreviewData GetProfilePreviewData(BrowserWindowInterface& source,
                                         const base::FilePath& target_path) {
  if (target_path.empty()) {
    return {};
  }

  // The current window is authoritative even if its tab strip is empty.
  if (ShowsProfile(source, target_path)) {
    if (const auto* tabs = source.GetTabStripModel()) {
      return CaptureProfilePreviewData(*tabs);
    }
  }

  auto live = ReadLivePreview(source, target_path);
  if (!live.tabs.empty()) {
    return live;
  }
  auto cached = ReadCachedPreview(source, target_path);
  if (!cached.tabs.empty()) {
    return cached;
  }
  if (const auto* state = BrowserInitState::From(&source)) {
    if (const auto* saved = state->GetAuxProfilePreviewData(target_path)) {
      return *saved;
    }
  }
  return {};
}

}  // namespace aux
