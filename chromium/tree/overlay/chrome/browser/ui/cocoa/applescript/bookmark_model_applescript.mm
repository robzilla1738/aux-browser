// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#import "chrome/browser/ui/cocoa/applescript/bookmark_model_applescript.h"

#include "base/files/file_path.h"
#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/buildflags.h"
#if BUILDFLAG(ENABLE_AUX_BROWSER)
#include "chrome/browser/aux/organization/space_directory.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/profile_manager.h"
#else
#import "chrome/browser/app_controller_mac.h"
#endif
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/cocoa/applescript/error_applescript.h"
#include "components/bookmarks/browser/bookmark_model.h"

bookmarks::BookmarkModel* GetLoadedBookmarkModelForAppleScript() {
#if BUILDFLAG(ENABLE_AUX_BROWSER)
  // Resolving a scripting object must not enter synchronous profile creation.
  auto* manager = g_browser_process
                      ? g_browser_process->profile_manager_if_initialized()
                      : nullptr;
  const base::FilePath default_path =
      manager ? manager->user_data_dir().AppendASCII(
                    aux::organization::kDefaultGroup)
              : base::FilePath();
  Profile* profile = manager && !default_path.empty()
                         ? manager->GetProfileByPath(default_path)
                         : nullptr;
  if (!profile || !profile->IsRegularProfile() || profile->IsOffTheRecord()) {
#else
  Profile* profile = AppController.sharedController.lastProfile;
  if (!profile) {
#endif
    AppleScript::SetError(AppleScript::Error::kGetProfile);
    return nullptr;
  }

  bookmarks::BookmarkModel* model =
      BookmarkModelFactory::GetForBrowserContext(profile);
  if (!model || !model->loaded()) {
    AppleScript::SetError(AppleScript::Error::kBookmarkModelLoad);
    return nullptr;
  }
  return model;
}
