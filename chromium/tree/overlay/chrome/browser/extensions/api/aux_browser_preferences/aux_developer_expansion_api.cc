// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_preferences/aux_developer_expansion_api.h"
#include "base/base64.h"
#include "base/functional/bind.h"
#include "base/task/thread_pool.h"
#include "content/public/browser/render_widget_host_view.h"
#include "ui/gfx/codec/png_codec.h"
#include "ui/gfx/geometry/rect_conversions.h"
#include "ui/gfx/geometry/rect_f.h"
#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/browser/extensions/extension_tab_util.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/aux_developer_commands.h"
#include "chrome/browser/ui/aux_feature_lifecycle.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_capture.h"
#include "chrome/browser/ui/views/frame/aux_tab_search_bubble.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/browser/extension_api_frame_id_map.h"
#include "extensions/browser/extension_util.h"
#include "extensions/common/constants.h"
namespace {
content::WebContents* Pane(BrowserWindowInterface* browser) {
  auto* tab = browser ? browser->GetActiveTabInterface() : nullptr;
  return tab ? tab->GetContents() : nullptr;
}
bool SettingsDocument(content::WebContents* sender, Profile* profile) {
  if (!sender || sender->GetBrowserContext() != profile) return false;
  auto* frame = sender->GetPrimaryMainFrame();
  if (!frame) return false;
  const auto& url = frame->GetLastCommittedURL();
  return url.SchemeIs(extensions::kExtensionScheme) && url.host() == aux::kAgentExtensionId;
}
BrowserWindowInterface* SettingsWindow(content::WebContents* sender) {
  if (!sender) return nullptr;
  for (auto* browser : GetAllBrowserWindowInterfaces()) {
    auto* tabs = browser->GetTabStripModel();
    if (tabs && tabs->GetIndexOfWebContents(sender) != TabStripModel::kNoTab) return browser;
  }
  return nullptr;
}
BrowserWindowInterface* CommandWindow(content::WebContents* sender,
                                      const base::DictValue* request) {
  if (!sender || !request) return nullptr;
  auto context = GetAuxCommandContext(sender);
  const auto* wanted = request->FindString("generation");
  const auto* current = context.FindString("generation");
  return wanted && !wanted->empty() && wanted->size() <= 256 && current && *wanted == *current && context.FindBool("success").value_or(false)
      ? GetAuxProfileSearchBrowser(sender) : nullptr;
}
}  // namespace
namespace extensions {
AuxDeveloperExpansionFunction::AuxDeveloperExpansionFunction() = default;
AuxDeveloperExpansionFunction::~AuxDeveloperExpansionFunction() = default;
ExtensionFunction::ResponseAction AuxDeveloperExpansionFunction::RunAux() {
  if (!util::IsTrustedAuxAgentExtension(extension()) ||
      !IsAuxLocalProfileAdmitted(profile()) ||
      !util::IsTrustedAuxAgentExtension(aux::kAgentExtensionId, profile()))
    return RespondNow(Error("Aux profile authority is unavailable"));
  const std::string_view method = std::string_view(name()).substr(22);
  const auto* request = args().size() == 1 && args()[0].is_dict() ? &args()[0].GetDict() : nullptr;
  if (method == "getDeveloperSettings") {
    if (!args().empty()) return RespondNow(Error("This method takes no arguments"));
  } else if (!request) {
    return RespondNow(Error("One action object is required"));
  }
  if (request) {
    for (const auto [key, value] : *request) {
      const bool allowed = method == "startPageCapture" ? key == "tabId" || key == "documentId" || key == "press" || key == "element" :
          method == "setDeveloperMode" ? key == "enabled" : key == "generation";
      if (!allowed) return RespondNow(Error("Unexpected action field"));
    }
  }
  auto* sender = GetSenderWebContents();
  if (method == "getDeveloperSettings" || method == "setDeveloperMode") {
    if (!SettingsDocument(sender, profile()) ||
        render_frame_host() != sender->GetPrimaryMainFrame())
      return RespondNow(Error("The current Aux Settings document is required"));
    if (method == "getDeveloperSettings") return RespondNow(WithArguments(GetAuxDeveloperSettings(profile())));
    auto enabled = request ? request->FindBool("enabled") : std::nullopt;
    if (!enabled || !user_gesture()) return RespondNow(Error("A developer-mode selection is required"));
    return RespondNow(WithArguments(SetAuxDeveloperMode(profile(), *enabled)));
  }
  if (method == "startPageCapture") {
    if (request->contains("element")) {
      return CapturePickedElement(*request);
    }
    return RespondNow(StartCapture(*request));
  }
  auto* browser = CommandWindow(sender, request);
  const bool from_command_bar = browser != nullptr;
  if (method == "openExtensionManager" && request && !request->contains("generation") &&
      SettingsDocument(sender, profile()) && render_frame_host() == sender->GetPrimaryMainFrame())
    browser = SettingsWindow(sender);
  const bool profile_matches =
      browser &&
      (browser->GetProfile() == profile() ||
       (from_command_bar && browser->GetProfile()->IsOffTheRecord() &&
        browser->GetProfile()->GetOriginalProfile() == profile()));
  if (!profile_matches || !user_gesture())
    return RespondNow(Error("The current page and user action are required"));
  if (method == "openExtensionManager") return RespondNow(WithArguments(OpenAuxExtensionManager(*browser)));
  if (method == "openDeveloperTools") return RespondNow(WithArguments(OpenAuxDeveloperTools(browser->GetProfile(), Pane(browser))));
  return RespondNow(Error("Unknown developer action"));
}
// A picker running beside DevTools has no debugger lease. Copy the actual
// inspected view, even if the neighbouring pane now owns keyboard focus.
ExtensionFunction::ResponseAction
AuxDeveloperExpansionFunction::CapturePickedElement(
    const base::DictValue& request) {
  auto tab_id = request.FindInt("tabId");
  const auto* document = request.FindString("documentId");
  const auto* area = request.FindDict("element");
  content::WebContents* page = nullptr;
  if (!tab_id || !area || !document || request.contains("press") ||
      !ExtensionTabUtil::GetTabById(*tab_id, profile(), false, &page)) {
    return RespondNow(Error("An inspected tab and document are required"));
  }
  auto* frame = page->GetPrimaryMainFrame();
  auto* view = page->GetRenderWidgetHostView();
  if (!view || !view->IsShowing() || !frame ||
      ExtensionApiFrameIdMap::GetDocumentId(frame).ToString() != *document ||
      !frame->HasTransientUserActivation()) {
    return RespondNow(Error("The selection is no longer visible"));
  }
  auto left = area->FindDouble("left");
  auto top = area->FindDouble("top");
  auto right = area->FindDouble("right");
  auto bottom = area->FindDouble("bottom");
  if (!left || !top || !right || !bottom ||
      !(*left >= 0 && *left < *right && *right <= 1 &&
        *top >= 0 && *top < *bottom && *bottom <= 1)) {
    return RespondNow(Error("A visible element is required"));
  }
  auto size = view->GetViewBounds().size();
  gfx::Rect crop = gfx::ToEnclosingRect(gfx::RectF(
      *left * size.width(), *top * size.height(),
      (*right - *left) * size.width(), (*bottom - *top) * size.height()));
  crop.Intersect(gfx::Rect(size));
  if (crop.IsEmpty()) return RespondNow(Error("No visible pixels"));
  view->CopyFromSurface(
      crop, gfx::ScaleToCeiledSize(crop.size(), view->GetDeviceScaleFactor()),
      base::Seconds(5),
      base::BindOnce(
          [](scoped_refptr<AuxDeveloperExpansionFunction> self,
             const content::CopyFromSurfaceResult& image) {
            if (!image || image->bitmap.drawsNothing()) {
              self->Respond(self->NoArguments());
              return;
            }
            base::ThreadPool::PostTaskAndReplyWithResult(
                FROM_HERE, {base::TaskPriority::USER_VISIBLE},
                base::BindOnce([](SkBitmap bitmap) {
                  auto png = gfx::PNGCodec::EncodeBGRASkBitmap(bitmap, false);
                  return png ? base::Base64Encode(*png) : std::string();
                }, image->bitmap),
                base::BindOnce([](scoped_refptr<AuxDeveloperExpansionFunction> call,
                                  std::string encoded) {
                  call->Respond(call->WithArguments(std::move(encoded)));
                }, std::move(self)));
          }, base::WrapRefCounted(this)));
  return did_respond() ? AlreadyResponded() : RespondLater();
}

// Native capture over the page of a tab of this profile, shown in its window:
// the page's right-click Capture, or (`press: true`) the ⇧⌘ press the page
// holds, to follow. `documentId` holds it to the page the press was on. Only
// a person starts it: the menu's click is this call's user gesture, and a
// press is the page's own activation and the browser's own record of the
// press (the browser follows only a ⇧⌘ drag from there), so no page starts
// capture or picks where it begins.
ExtensionFunction::ResponseValue AuxDeveloperExpansionFunction::StartCapture(
    const base::DictValue& request) {
  const auto tab_id = request.FindInt("tabId");
  const auto* document = request.Find("documentId");
  const auto* press = request.Find("press");
  content::WebContents* page = nullptr;
  if (!tab_id || *tab_id < 0 || (document && (!document->is_string() || document->GetString().empty() ||
                                              document->GetString().size() > 64)) ||
      (press && (!press->is_bool() || !press->GetBool())) ||
      !ExtensionTabUtil::GetTabById(*tab_id, profile(), false, &page))
    return Error("An open tab is required");
  auto* tab = tabs::TabInterface::MaybeGetFromContents(page);
  auto* frame = page->GetPrimaryMainFrame();
  if (!tab || !tab->IsVisible() || !frame ||
      (document && ExtensionApiFrameIdMap::GetDocumentId(frame).ToString() != document->GetString()))
    return Error("The page changed");
  if (!press) {
    if (!user_gesture()) return Error("A user action is required");
    return aux::StartAuxCapture(*page) ? NoArguments() : Error("This page can't be captured");
  }
  if (!frame->HasTransientUserActivation()) return Error("A press on the page is required");
  return aux::FollowAuxCapturePress(*page) ? NoArguments() : Error("This page can't be captured");
}
}  // namespace extensions
