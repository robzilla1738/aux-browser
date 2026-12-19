// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/chromium_clone_photo.h"

#import <AppKit/AppKit.h>

#include <utility>

#include "chrome/browser/browser_process.h"
#include "chrome/browser/extensions/api/aux_browser_import/chromium_clone_worker.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_attributes_entry.h"
#include "chrome/common/pref_names.h"
#include "components/prefs/pref_service.h"
#include "ui/gfx/image/image.h"

namespace aux_import {

void ApplyChromiumClonePhoto(Profile& profile,
                             ProfileAttributesEntry& entry,
                             const ChromiumClonePhoto& photo) {
  if (photo.bytes.empty()) {
    return;
  }
  NSData* data = [NSData dataWithBytes:photo.bytes.data()
                                length:photo.bytes.size()];
  NSImage* ns_image = [[NSImage alloc] initWithData:data];
  if (!ns_image) {
    return;
  }
  gfx::Image image(ns_image);
  if (image.IsEmpty()) {
    return;
  }
  entry.SetLastDownloadedGAIAPictureUrlWithSize(photo.url);
  entry.SetGAIAPicture(photo.url, std::move(image));
  entry.SetIsUsingDefaultAvatar(true);
  entry.SetIsUsingGAIAPicture(true);
  if (g_browser_process && g_browser_process->local_state()) {
    g_browser_process->local_state()->CommitPendingWrite();
  }
  if (PrefService* prefs = profile.GetPrefs()) {
    prefs->SetBoolean(prefs::kProfileUsingDefaultAvatar, true);
    prefs->SetBoolean(prefs::kProfileUsingGAIAAvatar, true);
    prefs->CommitPendingWrite();
  }
}

}  // namespace aux_import
