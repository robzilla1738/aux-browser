// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_app_icon.h"

#import <AppKit/AppKit.h>

#include <array>

#include "base/memory/ref_counted_memory.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/grit/browser_resources.h"
#include "components/prefs/pref_service.h"
#include "ui/base/resource/resource_bundle.h"

namespace aux {
namespace {
// Rendered by Icon Composer like the bundle's AppIcon.icon (scripts/make-app-icons.py), in Settings'
// order after it. The sealed bundle can't change, so these show only in the Dock while Aux runs.
constexpr auto kIcons = std::to_array<int>(
    {IDR_AUX_APP_ICON_AURORA_LIGHT, IDR_AUX_APP_ICON_LAGOON_DARK,
     IDR_AUX_APP_ICON_LAGOON_LIGHT, IDR_AUX_APP_ICON_VIOLET_DARK,
     IDR_AUX_APP_ICON_VIOLET_LIGHT, IDR_AUX_APP_ICON_EMBER_DARK,
     IDR_AUX_APP_ICON_EMBER_LIGHT, IDR_AUX_APP_ICON_CHROME_DARK,
     IDR_AUX_APP_ICON_CHROME_LIGHT});
}  // namespace

int AuxAppIconCount() {
  return static_cast<int>(kIcons.size()) + 1;
}

void ApplyAuxAppIcon() {
  const int choice = g_browser_process->local_state()->GetInteger(aux_theme::kAppIconPref);
  if (choice < 1 || choice > static_cast<int>(kIcons.size())) {
    NSApp.applicationIconImage = nil;  // The bundle's own icon.
    return;
  }
  const auto png =
      ui::ResourceBundle::GetSharedInstance().LoadDataResourceBytes(kIcons[choice - 1]);
  NSApp.applicationIconImage = [[NSImage alloc]
      initWithData:[NSData dataWithBytes:png->data() length:png->size()]];
}
}  // namespace aux
