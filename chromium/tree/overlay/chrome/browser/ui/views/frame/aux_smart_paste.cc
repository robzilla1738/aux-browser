// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_smart_paste.h"

#include <memory>
#include <string>
#include <utility>

#include "base/strings/stringprintf.h"
#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_split_commands.h"
#include "components/sessions/content/session_tab_helper.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/web_contents.h"
#include "extensions/browser/event_router.h"
#include "extensions/browser/extension_api_frame_id_map.h"
#include "extensions/browser/extension_event_histogram_value.h"
#include "ui/native_theme/native_theme.h"
#include "url/gurl.h"

namespace aux {
namespace {

const char* SourceName(SmartPasteSource source) {
  switch (source) {
    case SmartPasteSource::kShortcut:
      return "shortcut";
    case SmartPasteSource::kContextMenu:
      return "context-menu";
    case SmartPasteSource::kEditMenu:
      return "edit-menu";
  }
}

bool IsEligibleWebPage(content::WebContents* contents) {
  if (!contents || contents->IsBeingDestroyed() || contents->IsCrashed()) {
    return false;
  }
  const GURL& url = contents->GetLastCommittedURL();
  return url.is_valid() && url.SchemeIsHTTPOrHTTPS();
}

}  // namespace

bool CanSmartPaste(BrowserWindowInterface* browser,
                   content::WebContents* contents,
                   bool require_focused_editable) {
  if (!browser || !IsEligibleWebPage(contents) ||
      aux::ghost::IsGhost(contents)) {
    return false;
  }
  Profile* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  if (!profile || profile->IsOffTheRecord()) {
    return false;
  }
  if (!require_focused_editable) {
    return true;
  }
  content::RenderWidgetHostView* rwhv = contents->GetRenderWidgetHostView();
  return rwhv && rwhv->HasFocus() && contents->IsFocusedElementEditable();
}

bool CanSmartPasteShortcut(BrowserWindowInterface* browser) {
  if (!browser || browser->GetType() != BrowserWindowInterface::TYPE_NORMAL) {
    return false;
  }
  auto* strip = browser->GetTabStripModel();
  content::WebContents* contents =
      strip ? strip->GetActiveWebContents() : nullptr;
  return CanSmartPaste(browser, contents, /*require_focused_editable=*/true);
}

bool SmartPaste(BrowserWindowInterface* browser,
                content::WebContents* contents,
                content::RenderFrameHost* frame,
                SmartPasteSource source) {
  const bool require_focused_editable = source == SmartPasteSource::kShortcut;
  if (!CanSmartPaste(browser, contents, require_focused_editable)) {
    return false;
  }
  Profile* profile = Profile::FromBrowserContext(contents->GetBrowserContext());
  auto* router = profile ? extensions::EventRouter::Get(profile) : nullptr;
  if (!router) {
    return false;
  }
  const int tab_id = sessions::SessionTabHelper::IdForTab(contents).id();
  if (tab_id < 0) {
    return false;
  }

  content::RenderFrameHost* target_frame =
      frame ? frame : contents->GetFocusedFrame();
  base::DictValue request;
  request.Set("tabId", tab_id);
  if (target_frame) {
    request.Set("frameId",
                extensions::ExtensionApiFrameIdMap::GetFrameId(target_frame));
  }
  request.Set("source", SourceName(source));

  const bool dark =
      ui::NativeTheme::GetInstanceForNativeUi()->preferred_color_scheme() ==
      ui::NativeTheme::PreferredColorScheme::kDark;
  const SkColor accent = SplitDropAccent(*browser, dark);
  request.Set("accent",
              base::StringPrintf("#%02x%02x%02x", SkColorGetR(accent),
                                 SkColorGetG(accent), SkColorGetB(accent)));

  base::DictValue clipboard = ReadSmartPasteClipboardSnapshot();
  if (!clipboard.empty()) {
    request.Set("clipboard", std::move(clipboard));
  }

  base::ListValue args;
  args.Append(std::move(request));
  router->DispatchEventToExtension(
      kAgentExtensionId,
      std::make_unique<extensions::Event>(
          extensions::events::AUXBROWSERPREFERENCES_ONSMARTPASTEREQUESTED,
          "auxBrowserPreferences.onSmartPasteRequested",
          base::MakeRefCounted<extensions::EventArgs>(std::move(args)),
          profile));
  return true;
}

}  // namespace aux
