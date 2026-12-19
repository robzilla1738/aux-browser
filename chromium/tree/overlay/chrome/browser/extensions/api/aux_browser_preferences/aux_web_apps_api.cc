// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_preferences/aux_web_apps_api.h"

#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/base64.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/raw_ptr.h"
#include "base/scoped_observation.h"
#include "base/supports_user_data.h"
#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/aux_app_uninstall.h"
#include "chrome/browser/ui/aux_feature_lifecycle.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/web_applications/app_browser_controller.h"
#include "chrome/browser/web_applications/model/web_app_icon_types.h"
#include "chrome/browser/web_applications/mojom/user_display_mode.mojom.h"
#include "chrome/browser/web_applications/proto/web_app_install_state.pb.h"
#include "chrome/browser/web_applications/web_app_command_scheduler.h"
#include "chrome/browser/web_applications/web_app_filter.h"
#include "chrome/browser/web_applications/web_app_icon_manager.h"
#include "chrome/browser/web_applications/web_app_install_manager.h"
#include "chrome/browser/web_applications/web_app_install_manager_observer.h"
#include "chrome/browser/web_applications/web_app_provider.h"
#include "chrome/browser/web_applications/web_app_registrar.h"
#include "chrome/browser/web_applications/web_app_registrar_observer.h"
#include "components/services/app_service/public/cpp/app_launch_util.h"
#include "components/tabs/public/tab_interface.h"
#include "components/webapps/browser/installable/installable_metrics.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "extensions/browser/event_router.h"
#include "extensions/browser/extension_event_histogram_value.h"
#include "extensions/browser/extension_util.h"
#include "extensions/common/constants.h"
#include "skia/ext/image_operations.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "ui/base/base_window.h"
#include "ui/gfx/codec/png_codec.h"

namespace {

// Settings draws an app's icon at 32 points: read at twice that for Retina.
constexpr int kIconPx = 64;
const char kAppsWatchKey[] = "aux.WebAppsWatch";

bool SettingsDocument(content::WebContents* sender, Profile* profile) {
  if (!sender || sender->GetBrowserContext() != profile) return false;
  auto* frame = sender->GetPrimaryMainFrame();
  if (!frame) return false;
  const auto& url = frame->GetLastCommittedURL();
  return url.SchemeIs(extensions::kExtensionScheme) && url.host() == aux::kAgentExtensionId;
}

// The apps Settings lists: pages the person installed as apps, each opening in
// a window of its own with a Dock icon and an entry in ~/Applications. Apps
// that came preinstalled, by policy or as isolated apps are left out.
bool Listed(const web_app::WebAppRegistrar& registrar, const webapps::AppId& id) {
  return registrar.AppMatches(id, web_app::WebAppFilter::InstalledByUser() &
                                      web_app::WebAppFilter::OpensInDedicatedWindow() &
                                      !web_app::WebAppFilter::IsIsolatedApp()) &&
         registrar.GetInstallState(id) == web_app::proto::INSTALLED_WITH_OS_INTEGRATION;
}

// The icon the Dock shows, before macOS shapes it: maskable first, as the app's
// shim takes it on a Mac.
std::vector<web_app::IconPurpose> IconPurposes() {
  return {web_app::IconPurpose::MASKABLE, web_app::IconPurpose::ANY};
}

std::string DataUrlOf(const SkBitmap& icon) {
  if (icon.drawsNothing()) return std::string();
  const SkBitmap sized = icon.width() == kIconPx && icon.height() == kIconPx
                             ? icon
                             : skia::ImageOperations::Resize(
                                   icon, skia::ImageOperations::RESIZE_BEST, kIconPx, kIconPx);
  const auto png = gfx::PNGCodec::EncodeBGRASkBitmap(sized, /*discard_transparency=*/false);
  return png ? "data:image/png;base64," + base::Base64Encode(*png) : std::string();
}

// Tells Settings that its list of apps changed: one installed or uninstalled,
// renamed or given a new icon, or moved between its own window and a tab. Made
// by the first list a profile is asked for, so a Space whose Settings never
// shows its apps watches nothing.
class AppsWatch final : public base::SupportsUserData::Data,
                        public web_app::WebAppInstallManagerObserver,
                        public web_app::WebAppRegistrarObserver {
 public:
  static void EnsureFor(Profile& profile, web_app::WebAppProvider& provider) {
    if (!profile.GetUserData(kAppsWatchKey))
      profile.SetUserData(kAppsWatchKey, std::make_unique<AppsWatch>(profile, provider));
  }

  AppsWatch(Profile& profile, web_app::WebAppProvider& provider) : profile_(&profile) {
    install_.Observe(&provider.install_manager());
    registrar_.Observe(&provider.registrar_unsafe());
  }

  void OnWebAppInstalledWithOsHooks(const webapps::AppId&) override { Changed(); }
  void OnWebAppUninstalled(const webapps::AppId&, webapps::WebappUninstallSource) override {
    Changed();
  }
  void OnWebAppManifestUpdated(const webapps::AppId&) override { Changed(); }
  void OnWebAppInstallManagerDestroyed() override { install_.Reset(); }
  void OnWebAppUserDisplayModeChanged(const webapps::AppId&,
                                      web_app::mojom::UserDisplayMode) override {
    Changed();
  }
  void OnAppRegistrarDestroyed() override { registrar_.Reset(); }

 private:
  void Changed() {
    if (profile_->ShutdownStarted()) return;
    auto* router = extensions::EventRouter::Get(profile_);
    if (!router) return;
    router->DispatchEventToExtension(
        aux::kAgentExtensionId,
        std::make_unique<extensions::Event>(
            extensions::events::AUXBROWSERPREFERENCES_ONWEBAPPSCHANGED,
            "auxBrowserPreferences.onWebAppsChanged",
            base::MakeRefCounted<extensions::EventArgs>(base::ListValue()), profile_));
  }

  const raw_ptr<Profile> profile_;
  base::ScopedObservation<web_app::WebAppInstallManager, web_app::WebAppInstallManagerObserver>
      install_{this};
  base::ScopedObservation<web_app::WebAppRegistrar, web_app::WebAppRegistrarObserver> registrar_{
      this};
};

}  // namespace

namespace extensions {

AuxWebAppsFunction::AuxWebAppsFunction() = default;
AuxWebAppsFunction::~AuxWebAppsFunction() = default;

ExtensionFunction::ResponseAction AuxWebAppsFunction::RunAux() {
  auto* sender = GetSenderWebContents();
  if (!util::IsTrustedAuxAgentExtension(extension()) || !IsAuxLocalProfileAdmitted(profile()) ||
      !SettingsDocument(sender, profile()) || render_frame_host() != sender->GetPrimaryMainFrame())
    return RespondNow(Error("The current Aux Settings document is required"));
  auto* provider = web_app::WebAppProvider::GetForWebApps(profile());
  if (!provider) return RespondNow(Error("Apps are unavailable in this Space"));
  const std::string_view method = std::string_view(name()).substr(sizeof("auxBrowserPreferences.") - 1);
  if (method == "listWebApps") {
    if (!args().empty()) return RespondNow(Error("This method takes no arguments"));
    AppsWatch::EnsureFor(*profile(), *provider);
    // Posted, so it runs once the registry has loaded, and never inside this call.
    provider->on_registry_ready().Post(FROM_HERE, base::BindOnce(&AuxWebAppsFunction::ListApps, this));
    return RespondLater();
  }

  const auto* request = args().size() == 1 && args()[0].is_dict() ? &args()[0].GetDict() : nullptr;
  const std::string* id = request && request->size() == 1 ? request->FindString("id") : nullptr;
  if (!id) return RespondNow(Error("One app id is required"));
  if (!provider->on_registry_ready().is_signaled() || !Listed(provider->registrar_unsafe(), *id))
    return RespondNow(Error("This app is no longer installed"));
  if (!user_gesture()) return RespondNow(Error("A user action is required"));

  if (method == "openWebApp") {
    // As a click on its Dock icon: its window comes to the front when it has
    // one open, else it opens in a new one.
    BrowserWindowInterface* open = nullptr;
    ForEachCurrentBrowserWindowInterfaceOrderedByActivation([&](BrowserWindowInterface* browser) {
      if (browser->GetProfile() == profile() && web_app::AppBrowserController::IsForWebApp(browser, *id))
        open = browser;
      return !open;
    });
    if (open)
      open->GetWindow()->Show();
    else
      provider->scheduler().LaunchApp(*id, /*url=*/std::nullopt, base::DoNothing(),
                                      apps::LaunchSource::kFromAppHomePage);
    return RespondNow(NoArguments());
  }

  if (method == "uninstallWebApp") {
    if (!provider->registrar_unsafe().CanUserUninstallWebApp(*id))
      return RespondNow(Error("This app can't be uninstalled"));
    // Aux's uninstall sheet, at the top of the page that shows Settings: it
    // offers to clear the site's data, and uninstalling removes the app from
    // ~/Applications and closes its windows.
    auto* tab = tabs::TabInterface::MaybeGetFromContents(sender);
    auto* browser = tab ? tab->GetBrowserWindowInterface() : nullptr;
    if (!browser) return RespondNow(Error("Settings isn't in a window"));
    aux::UninstallApp(*browser, *id, webapps::WebappUninstallSource::kAppManagement,
                      base::BindOnce(&AuxWebAppsFunction::DidUninstall, this));
    return RespondLater();
  }
  return RespondNow(Error("Unknown apps action"));
}

// Each app as {id, name, url (where it starts), canUninstall, icon (a PNG data
// URL, or empty when it has none of the size)}, in the registry's order.
void AuxWebAppsFunction::ListApps() {
  auto* provider = browser_context() ? web_app::WebAppProvider::GetForWebApps(profile()) : nullptr;
  if (!provider) return Respond(Error("Apps are unavailable in this Space"));
  const auto& registrar = provider->registrar_unsafe();
  auto& icons = provider->icon_manager();
  for (const webapps::AppId& id : registrar.GetAppIds()) {
    if (!Listed(registrar, id)) continue;
    apps_.Append(base::DictValue()
                     .Set("id", id)
                     .Set("name", registrar.GetAppShortName(id))
                     .Set("url", registrar.GetAppStartUrl(id).spec())
                     .Set("canUninstall", registrar.CanUserUninstallWebApp(id))
                     .Set("icon", std::string()));
    if (!icons.HasSmallestIcon(id, IconPurposes(), kIconPx)) continue;
    ++icons_pending_;
    icons.ReadSmallestIcon(id, IconPurposes(), kIconPx,
                           base::BindOnce(
                               [](scoped_refptr<AuxWebAppsFunction> function, size_t index,
                                  web_app::IconPurpose, SkBitmap icon) {
                                 function->DidReadIcon(index, std::move(icon));
                               },
                               scoped_refptr<AuxWebAppsFunction>(this), apps_.size() - 1));
  }
  if (!icons_pending_) Respond(WithArguments(base::DictValue().Set("apps", std::move(apps_))));
}

void AuxWebAppsFunction::DidReadIcon(size_t index, SkBitmap icon) {
  apps_[index].GetDict().Set("icon", DataUrlOf(icon));
  if (--icons_pending_ == 0) Respond(WithArguments(base::DictValue().Set("apps", std::move(apps_))));
}

void AuxWebAppsFunction::DidUninstall(bool uninstalled) {
  Respond(WithArguments(base::DictValue().Set("uninstalled", uninstalled)));
}

}  // namespace extensions
