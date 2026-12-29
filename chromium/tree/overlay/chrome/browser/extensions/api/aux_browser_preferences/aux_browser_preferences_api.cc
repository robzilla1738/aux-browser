// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// Independently authored preference bindings: native/apis-core A2.
#include "chrome/browser/extensions/api/aux_browser_preferences/aux_browser_preferences_api.h"
#include "content/public/browser/render_frame_host.h"
#include "extensions/browser/extension_system.h"
#include "extensions/browser/user_script_manager.h"
#if BUILDFLAG(IS_MAC)
#include "chrome/app/aux_crash_reporting_mac.h"  // nogncheck
#endif

#include <algorithm>
#include <cmath>
#include "chrome/browser/ui/aux/page_identity.h"  // nogncheck
#include "chrome/browser/ui/views/frame/aux_sidebar_view.h"  // nogncheck
#include "chrome/browser/aux/agent_extension_pages.h"
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/base64.h"
#include "base/functional/bind.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/thread_pool.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/extensions/extension_tab_util.h"  // nogncheck
#include "chrome/browser/extensions/webstore_install_with_prompt.h"  // nogncheck
#include "components/crx_file/id_util.h"
#include "extensions/common/extension.h"
#include "chrome/browser/ui/navigator/browser_navigator.h"  // nogncheck
#include "chrome/browser/ui/navigator/browser_navigator_params.h"  // nogncheck
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"  // nogncheck
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"  // nogncheck
#include "chrome/browser/ui/aux_preview/aux_ghost.h"  // nogncheck
#include "chrome/browser/ui/aux_preview/aux_workspace_browser.h"  // nogncheck
#include "chrome/browser/ui/aux_preview/aux_preview_controller.h"  // nogncheck
#include "chrome/browser/ui/tabs/tab_strip_model.h"  // nogncheck
#include "chrome/browser/ui/views/frame/aux_split_commands.h"  // nogncheck
#include "components/tabs/public/split_tab_data.h"  // nogncheck
#include "components/tabs/public/tab_interface.h"  // nogncheck
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/devtools_agent_host.h"
#include "ui/base/window_open_disposition.h"
#include "chrome/browser/aux/aux_dark_pages.h"  // nogncheck
#include "chrome/browser/aux/aux_experiments.h"  // nogncheck
#include "chrome/browser/aux/aux_neural_filter.h"  // nogncheck
#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/browser/aux/first_restore_status.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "chrome/browser/aux/ordinary_startup_build.h"
#include "chrome/browser/aux/shared_browser_settings.h"
#include "chrome/browser/ui/views/frame/aux_site_engine_service.h"  // nogncheck
#include "chrome/browser/aux/ui_storage_migration_worker.h"
#include "chrome/browser/content_settings/host_content_settings_map_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/search_engines/template_url_service_factory.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/views/frame/aux_app_icon.h"
#include "chrome/browser/ui/views/frame/aux_capture_style.h"
#include "chrome/browser/ui/views/frame/aux_dropped_session_store.h"
#include "chrome/browser/ui/views/frame/aux_theme_picker.h"
#include "chrome/browser/themes/theme_service.h"
#include "chrome/browser/themes/theme_service_factory.h"
#include "chrome/browser/ui/aux_keyboard_shortcuts.h"
#include "chrome/browser/ui/views/frame/aux_app_preview_prefs.h"
#include "chrome/browser/ui/views/frame/aux_app_preview_source.h"
#include "chrome/browser/ui/views/frame/aux_mac_calendar.h"
#include "chrome/browser/ui/views/frame/aux_space_bookmarks.h"
#include "chrome/browser/ui/views/frame/aux_tab_search_bubble.h"
#include "chrome/grit/generated_resources.h"
#include "chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h"  // nogncheck
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"  // nogncheck
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"  // nogncheck
#include "chrome/browser/ui/views/frame/browser_view.h"  // nogncheck
#include "chrome/browser/ui/views/frame/themed_background.h"  // nogncheck
#include "chrome/browser/ui/views/frame/aux_setup_window.h"  // nogncheck
#include "chrome/browser/ui/views/frame/aux_space_menu.h"  // nogncheck
#include "chrome/browser/ui/views/frame/aux_theme_picker.h"  // nogncheck
#include "chrome/browser/ui/views/frame/aux_vertical_sidebar_profile_button.h"  // nogncheck
#include "components/tabs/public/tab_interface.h"
#include "components/omnibox/browser/omnibox_pref_names.h"
#include "chrome/browser/ui/tabs/tab_strip_prefs.h"
#include "chrome/browser/ui/zoom/chrome_zoom_level_prefs.h"
#include "base/files/file_path.h"
#include "chrome/common/pref_names.h"
#include "components/content_settings/core/browser/host_content_settings_map.h"
#include "components/language/core/browser/language_prefs.h"
#include "components/language/core/browser/pref_names.h"
#include "components/live_caption/pref_names.h"
#include "components/pref_registry/pref_registry_syncable.h"
#include "components/prefs/pref_service.h"
#include "components/search_engines/template_url.h"
#include "components/search_engines/template_url_data.h"
#include "components/search_engines/template_url_data_util.h"
#include "components/search_engines/template_url_prepopulate_data.h"
#include "components/search_engines/template_url_service.h"
#include "components/spellcheck/browser/pref_names.h"
#include "components/spellcheck/browser/spellcheck_platform.h"
#include "components/version_info/version_info.h"
#include "chrome/browser/aux/browser_platform.h"
#include "third_party/blink/public/common/page/page_zoom.h"
#include "ui/views/controls/webview/webview.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/gfx/geometry/rect_f.h"
namespace extensions {
base::DictValue ReadAuxDockState();
base::DictValue AddAuxToDock();
void AuxSystemNotifications(bool request, base::OnceCallback<void(std::string status)> done);
std::string ReadAuxProductVersion();
std::string ReadAuxReleaseLabel();
void CheckAuxForUpdates(
    bool user_initiated,
    base::OnceCallback<void(std::string status, std::string detail)> done);
base::DictValue ReadAuxAutomaticUpdates();
bool WriteAuxAutomaticUpdates(bool enabled);
bool ReadAuxWindowVibrancyEnabled();
bool ReadAuxWindowFrosted();
bool WriteAuxWindowVibrancyEnabled(bool enabled, bool frosted);
int AuxWindowBlurMax();
int ReadAuxWindowBlur();
bool WriteAuxWindowBlur(int blur);
void StartAuxDictation(std::vector<std::string> vocabulary,
                       base::OnceCallback<void(std::string error)> done);
void StopAuxDictation(base::OnceCallback<void(std::string text, std::string error)> done);
base::DictValue GetAuxDictationProgress();
void PlayAuxAlertSound(std::vector<uint8_t> bytes, std::string extension,
                       base::OnceCallback<void(std::string error)> done);
namespace {
// The Space the sender's window shows; empty outside a window. The Space
// itself, whose saved theme these read and write, not the scope a picker in
// that window previews in.
std::string ThemeSpaceFor(content::WebContents* contents) {
  auto* tab = contents ? tabs::TabInterface::MaybeGetFromContents(contents) : nullptr;
  auto* browser = tab ? tab->GetBrowserWindowInterface() : nullptr;
  auto* controller = browser ? aux::AuxOrganizationWindowController::FromBrowser(browser) : nullptr;
  return controller ? controller->ActiveSpaceId() : std::string();
}

constexpr const char* kShrink = tabs::kAuxProfileHorizontalTabShrinkEnabled;
constexpr char kMru[] = "aux.browser.tab_switcher_mru";
constexpr char kKagiOption[] = "aux:kagi";
constexpr char16_t kKagiKeyword[] = u"kagi.com";

std::unique_ptr<TemplateURLData> KagiSearchEngine() {
  const auto* builtin = TemplateURLPrepopulateData::GetPrepopulatedEngineFromBuiltInData(
      kKagiKeyword, {}, {});
  return builtin ? TemplateURLDataFromPrepopulatedEngine(*builtin) : nullptr;
}

TemplateURL* FindKagi(TemplateURLService& service, const TemplateURLData& kagi) {
  for (auto engine : service.GetTemplateURLs()) {
    if (engine->url() == kagi.url() &&
        (engine == service.GetDefaultSearchProvider() || service.CanMakeDefault(engine))) {
      return engine;
    }
  }
  return nullptr;
}

// A minimized pane remains an ordinary live tab. Preserve the layout and
// session id of its siblings, including when a middle leaf is removed.
bool MinimizeDeskPane(TabStripModel* model, tabs::TabInterface* pane) {
  const auto split = pane->GetSplit();
  if (!split || !model->ContainsSplit(*split)) return false;
  const auto* data = model->GetSplitData(*split);
  auto members = data->ListTabs();
  const auto at = std::ranges::find(members, pane);
  if (members.size() < 2 || at == members.end()) return false;
  auto visual = *data->visual_data();
  if (members.size() > 2) {
    if (!visual.pane_tree()) return false;
    auto tree = *visual.pane_tree();
    if (tree.pane_slots().size() != members.size() ||
        !tree.RemoveLeaf(tree.pane_slots()[at - members.begin()])) return false;
    aux::BalanceDeskColumns(*visual.pane_tree(), tree);
    if (!visual.SetPaneTree(std::move(tree))) return false;
  }
  members.erase(at);
  const auto focus = (model->GetActiveTab() == pane ? members.front()
                                                   : model->GetActiveTab())->GetHandle();
  std::vector<tabs::TabHandle> keep;
  for (auto* member : members) keep.push_back(member->GetHandle());
  model->RemoveSplit(*split);
  if (keep.size() > 1) {
    std::vector<int> indices;
    for (const auto& handle : keep) {
      auto* tab = handle.Get();
      if (!tab || tab->IsSplit() || model->GetIndexOfTab(tab) < 0) return false;
      indices.push_back(model->GetIndexOfTab(tab));
    }
    if (!std::ranges::is_sorted(indices)) return false;
    model->RestoreSplit(*split, indices, std::move(visual));
  }
  if (focus.Get() && model->GetIndexOfTab(focus.Get()) >= 0)
    model->ActivateTabAt(model->GetIndexOfTab(focus.Get()));
  return true;
}

base::DictValue DeskCommand(Profile* profile, content::WebContents* sender,
                            const base::DictValue& request, base::OnceClosure closed) {
  const auto* op = request.FindString("operation");
  BrowserWindowInterface* browser = nullptr;
  ForEachCurrentBrowserWindowInterfaceOrderedByActivation([&](BrowserWindowInterface* each) {
    if (each->GetProfile() != profile ||
        each->GetType() != BrowserWindowInterface::TYPE_NORMAL ||
        request.FindInt("windowId") != each->GetSessionID().id()) return true;
    browser = each;
    return false;
  });
  auto* model = browser ? browser->GetTabStripModel() : nullptr;
  auto* active = model ? model->GetActiveTab() : nullptr;
  auto* window = browser ? aux::AuxOrganizationWindowController::FromBrowser(browser) : nullptr;
  if (!op || !active || !active->GetContents() || !window ||
      model->closing_all() || aux::ghost::IsGhost(active->GetContents()))
    return base::DictValue().Set("available", false);
  const int current = ExtensionTabUtil::GetTabId(active->GetContents());
  const auto valid = [&](tabs::TabInterface* tab) {
    return tab && tab->GetContents() && !aux::ghost::IsGhost(tab->GetContents()) &&
           (tab == active || window->ShowsInStrip(*tab) ||
            (active->IsSplit() && tab->GetSplit() == active->GetSplit()));
  };
  if (*op == "snapshot") {
    base::ListValue rows;
    for (int i = 0; i < model->count(); ++i) {
      auto* tab = model->GetTabAtIndex(i);
      if (!valid(tab)) continue;
      auto* contents = tab->GetContents();
      const auto split = tab->GetSplit();
      base::DictValue row;
      row.Set("id", ExtensionTabUtil::GetTabId(contents));
      // Page identity follows replacement and restore and does not change
      // when the Space adopts a provisional tab or a chat is first titled.
      row.Set("key", aux::PageIdentity::GetOrCreate(profile, contents));
      row.Set("url", contents->GetLastCommittedURL().spec());
      row.Set("title", base::UTF16ToUTF8(contents->GetTitle()));
      row.Set("split", split ? split->ToString() : "");
      row.Set("join", aux::CanJoinNativeSplit(*browser, active, tab));
      rows.Append(std::move(row));
    }
    base::DictValue snapshot;
    if (request.FindBool("menu").value_or(false))
      snapshot.Set("items", AuxNewMenuItems(*browser));
    return std::move(snapshot).Set("available", true).Set("active", current)
        .Set("canAppend", aux::CanAppendNativePane(*browser, active))
        .Set("space", window->ActiveSpaceId()).Set("tabs", std::move(rows));
  }
  if (request.FindInt("active") != current)
    return base::DictValue().Set("error", "The active tab changed. Reopen the menu.");
  if (*op == "submenu") {
    const auto* section = request.FindString("section");
    return base::DictValue().Set("success", section && ShowAuxNewSubmenu(
        sender, *browser, current, *section, request.FindInt("top").value_or(0),
        request.FindInt("rows").value_or(1), std::move(closed)));
  }
  if (*op == "new") {
    const auto* action = request.FindString("action");
    return base::DictValue().Set("success", action && RunAuxNewMenuItem(*browser, *action));
  }
  for (int i = 0; i < model->count(); ++i) {
    auto* tab = model->GetTabAtIndex(i);
    if (!valid(tab) ||
        request.FindInt("target") != ExtensionTabUtil::GetTabId(tab->GetContents())) continue;
    const bool beside = active->IsSplit() && active->GetSplit() == tab->GetSplit();
    if (*op == "park" && beside)
      return base::DictValue().Set("success", MinimizeDeskPane(model, tab));
    if ((*op == "focus" && beside) || (*op == "join" &&
        aux::AppendDeskPane(*browser, active, tab))) {
      model->ActivateTabAt(model->GetIndexOfTab(tab));
      return base::DictValue().Set("success", true);
    }
  }
  return base::DictValue().Set("error", "This tab can’t join the current split.");
}

base::DictValue SearchEngines(Profile* profile) {
  auto* service = TemplateURLServiceFactory::GetForProfile(profile);
  base::ListValue engines;
  const auto* current = service->GetDefaultSearchProvider();
  for (const auto& engine : service->GetTemplateURLs()) {
    if (!engine->SupportsReplacement(service->search_terms_data())) {
      continue;
    }
    base::DictValue row;
    row.Set("id", base::NumberToString(engine->id().value()));
    row.Set("name", base::UTF16ToUTF8(engine->short_name()));
    row.Set("keyword", base::UTF16ToUTF8(engine->keyword()));
    row.Set("isDefault", engine == current);
    engines.Append(std::move(row));
  }
  if (const auto kagi = KagiSearchEngine();
      kagi && service->CanDefaultSearchProviderBeModifiedByUser() &&
      !FindKagi(*service, *kagi)) {
    engines.Append(base::DictValue()
                       .Set("id", kKagiOption)
                       .Set("name", base::UTF16ToUTF8(kagi->short_name()))
                       .Set("keyword", base::UTF16ToUTF8(kagi->keyword()))
                       .Set("isDefault", false));
  }
  base::DictValue result;
  result.Set("searchEngines", std::move(engines));
  if (current) {
    result.Set("defaultEngineId", base::NumberToString(current->id().value()));
  }
  return result;
}
// The person pressed Get extension for this item, which is their consent: the
// install runs without Chrome's second "Add …?" prompt and without the
// post-install bubble, and the extension's own first run (its sign-in) comes
// when the person opens it.
class AuxStoreInstall final : public extensions::WebstoreInstallWithPrompt {
 public:
  AuxStoreInstall(const std::string& id, Profile* profile, Callback callback)
      : WebstoreInstallWithPrompt(id, profile, gfx::NativeWindow(), std::move(callback)) {
    set_show_post_install_ui(false);
  }

 protected:
  ~AuxStoreInstall() override = default;
  std::unique_ptr<extensions::InstallPromptData> CreateInstallPrompt() const override { return nullptr; }
};
}  // namespace
void RegisterAuxProfilePrefs(user_prefs::PrefRegistrySyncable* registry) {
  aux::RegisterKeyboardShortcutPrefs(registry);
  aux::RegisterSpaceBookmarkPrefs(registry);
  registry->RegisterListPref("aux.browser.sidebar.expanded_bookmark_folders");
  registry->RegisterListPref("aux.browser.sidebar.collapsed_sections");
  registry->RegisterListPref("aux.browser.import.source_profiles");
  registry->RegisterBooleanPref(kShrink, true);
  registry->RegisterBooleanPref(kMru, true);
  // Each data group has its own preferences for previews
  // of web apps on pinned tabs.
  aux::app_preview::RegisterProfilePrefs(registry);

}
void RegisterAuxBrowserLocalStatePrefs(PrefRegistrySimple* registry) {
  aux::shared_browser_settings::RegisterLocalStatePrefs(registry);
  registry->RegisterDictionaryPref("aux.routing.rules");
  registry->RegisterDictionaryPref("aux.routing.profile_index");
  registry->RegisterStringPref(tabs::kAuxVerticalTabInsertionPosition, "top");
  registry->RegisterBooleanPref(tabs::kAuxHorizontalTabShrinkEnabled, true);
  aux::app_preview::RegisterLocalStatePrefs(registry);
  aux::capture_style::RegisterLocalStatePrefs(registry);
}
ExtensionFunction::ResponseAction AuxBrowserPreferencesFunction::RunAux() {
  const std::string_view method = std::string_view(name()).substr(22);
  if (method == "replyUiMigrationWorkerControl") {
    if (args().size() != 1 || !args()[0].is_dict())
      return RespondNow(Error("A finite worker-control reply is required"));
    const auto& request = args()[0].GetDict();
    const auto* request_id = request.FindString("requestId");
    const auto* operation = request.FindString("operation");
    const auto* result_json = request.FindString("resultJson");
    if (request.size() != 3 || !request_id || !operation || !result_json ||
        request_id->size() != 36 || operation->size() > 8 ||
        result_json->size() > 65536)
      return RespondNow(Error("Malformed or oversized worker-control reply"));
    // The helper binds the actual ExtensionFunction worker, Profile, process,
    // version/start token and retained native RPC. JSON supplies no identity.
    return RespondNow(WithArguments(aux::AcceptUiStorageMigrationWorkerReply(
        *this, *request_id, *operation, *result_json)));
  }
  auto* prefs = profile()->GetPrefs();
  if (method == "getCommandContext") {
    // Generated bindings may normalize an omitted optional argument to null.
    const bool has_ack = !args().empty() && !args()[0].is_none();
    if (args().size() > 1 || (has_ack && !args()[0].is_dict()))
      return RespondNow(Error("Invalid command input acknowledgment"));
    const auto* ack = has_ack ? &args()[0].GetDict() : nullptr;
    if (ack && (ack->size() != 2 || !ack->FindString("generation") || !ack->FindString("inputRevision")))
      return RespondNow(Error("Invalid command input acknowledgment"));
    return RespondNow(WithArguments(GetAuxCommandContext(GetSenderWebContents(), ack)));
  }
  if (method == "commitCommand") {
    if (args().size() != 1 || !args()[0].is_dict())
      return RespondNow(Error("Command request required"));
    const auto* kind = args()[0].GetDict().FindString("kind");
    // Only the owner's explicit click in the packaged editor can change
    // the extension's user-script permission. Website documents cannot.
    if (kind && *kind == "studioScripts") {
      const auto* enabled = args()[0].GetDict().Find("enabled");
      if (!extension() || extension()->id() != aux::kAgentExtensionId ||
          !user_gesture() || !render_frame_host() ||
          !render_frame_host()->IsInPrimaryMainFrame() ||
          !render_frame_host()->GetLastCommittedURL().EqualsIgnoringRef(
              extension()->GetResourceURL("aux-studio.html")) ||
          !enabled || !enabled->is_bool()) {
        return RespondNow(Error("Change script access from Site Studio."));
      }
      auto* scripts = extensions::ExtensionSystem::Get(browser_context())
                          ->user_script_manager();
      if (!scripts) {
        return RespondNow(Error("User scripts are unavailable in this window."));
      }
      scripts->SetUserScriptPrefEnabled(extension()->id(), enabled->GetBool());
      return RespondNow(WithArguments(base::DictValue().Set(
          "enabled", scripts->AreUserScriptsAllowed(*extension()))));
    }
    if (kind && *kind == "chatSpace") {
      const auto& request = args()[0].GetDict();
      const auto window_id = request.FindInt("windowId");
      const auto tab_id = request.FindInt("tabId");
      if ((request.contains("windowId") && !window_id) ||
          (request.contains("tabId") && !tab_id))
        return RespondNow(Error("Invalid chat target"));
      auto* contents = GetSenderWebContents();
      if (tab_id && !ExtensionTabUtil::GetTabById(*tab_id, browser_context(),
              false, &contents, /*allow_ghost_split_pane=*/true))
        return RespondNow(Error("That tab is not open"));
      auto* tab = contents ? tabs::TabInterface::MaybeGetFromContents(contents) : nullptr;
      BrowserWindowInterface* browser = nullptr;
      if (tab_id || (tab && !window_id)) {
        browser = tab ? tab->GetBrowserWindowInterface() : nullptr;
      } else {
        contents = nullptr;
        ForEachCurrentBrowserWindowInterfaceOrderedByActivation([&](BrowserWindowInterface* each) {
          if (each->GetProfile() != profile() ||
              each->GetType() != BrowserWindowInterface::TYPE_NORMAL ||
              (window_id && *window_id != each->GetSessionID().id())) return true;
          browser = each;
          return false;
        });
      }
      // A page in no browser window (setup, before any window opens) works in
      // its profile's Space.
      if (!browser && !tab && !window_id && !tab_id) {
        auto scope = aux::ProfileChatSpace(*profile());
        if (scope.empty()) return RespondNow(Error("Chat Space unavailable"));
        return RespondNow(WithArguments(std::move(scope)));
      }
      if (!browser || browser->GetProfile() != profile() ||
          (window_id && *window_id != browser->GetSessionID().id()))
        return RespondNow(Error("Chat window unavailable"));
      auto scope = aux::ChatSpace(*browser, contents);
      if (scope.empty()) return RespondNow(Error("Chat Space unavailable"));
      return RespondNow(WithArguments(std::move(scope)));
    }
    if (kind && *kind == "site-engine") {
      const auto& request = args()[0].GetDict();
      const auto* operation = request.FindString("operation");
      if (!operation || (request.size() != 2 && *operation != "set-rule" &&
                         *operation != "remove-rule" && *operation != "set-streaming"))
        return RespondNow(Error("Invalid site engine request"));
      if (*operation == "status")
        return RespondNow(WithArguments(aux::site_engine::Settings(GetSenderWebContents(), true)));
      auto completed = base::BindOnce(
          [](AuxBrowserPreferencesFunction* self, bool success) {
            if (self->browser_context())
              self->Respond(self->WithArguments(aux::site_engine::Settings(self->GetSenderWebContents(), success)));
          },
          base::RetainedRef(this));
      if (*operation == "enable") {
        aux::site_engine::Enable(std::move(completed));
      } else if (*operation == "disable") {
        aux::site_engine::Disable(std::move(completed));
      } else if (*operation == "set-rule" || *operation == "remove-rule" ||
                 *operation == "set-streaming") {
        aux::site_engine::ChangeRule(GetSenderWebContents(), request,
                                     std::move(completed));
      } else {
        return RespondNow(Error("Unknown site engine operation"));
      }
      return did_respond() ? AlreadyResponded() : RespondLater();
    }
    if (kind && *kind == "desk" && extension() &&
        extension()->id() == aux::kAgentExtensionId && !profile()->IsOffTheRecord()) {
      const auto& request = args()[0].GetDict();
      auto* sender = GetSenderWebContents();
      const auto* op = request.FindString("operation");
      if (op && *op == "noteMenu") {
        const GURL url = sender ? sender->GetLastCommittedURL() : GURL();
        if (!url.EqualsIgnoringRef(extension()->GetResourceURL("aux-desk.html")) ||
            !url.ref().starts_with("notes:"))
          return RespondNow(Error("Note actions require the Notes library"));
        ShowAuxNoteMenu(*sender, request, base::BindOnce(
            [](AuxBrowserPreferencesFunction* self, int command) {
              self->Respond(self->WithArguments(base::DictValue().Set("command", command)));
            }, base::RetainedRef(this)));
        return did_respond() ? AlreadyResponded() : RespondLater();
      }
      // A hover request completes when its child retires. This resets the
      // matching web row even if the pointer never enters the parent again.
      const auto* section = request.FindString("section");
      const bool hover = op && *op == "submenu" && section && !section->empty();
      base::OnceClosure closed;
      if (hover) {
        closed = base::BindOnce([](AuxBrowserPreferencesFunction* self) {
          self->Respond(self->WithArguments(base::DictValue()
              .Set("success", true).Set("dismissed", true)));
        }, base::RetainedRef(this));
      }
      auto result = DeskCommand(profile(), sender, request, std::move(closed));
      if (hover && result.FindBool("success").value_or(false))
        return did_respond() ? AlreadyResponded() : RespondLater();
      return RespondNow(WithArguments(std::move(result)));
    }
    if (kind && *kind == "workspace-browser")
      return RespondNow(WithArguments(aux::WorkspaceBrowserCommand(
          render_frame_host(), args()[0].GetDict())));
    // Aux migrates no UI storage (NC-18); legacy migration is out of scope.
    if (kind && *kind == "prepare-ui-state-upgrade")
      return RespondNow(Error("UI state migration is not part of Aux"));
    CommitAuxCommandAsync(GetSenderWebContents(), args()[0].GetDict(),
        base::BindOnce([](AuxBrowserPreferencesFunction* self, base::DictValue result) {
          if (!self->browser_context()) result = base::DictValue().Set("success", false).Set("error", "Profile closed");
          self->Respond(self->WithArguments(std::move(result)));
        }, base::RetainedRef(this)));
    return did_respond() ? AlreadyResponded() : RespondLater();
  }
  if (method == "openInLittleAux") {
    if (args().size() != 1 || !args()[0].is_string()) return RespondNow(Error("An address is required"));
    const GURL url(args()[0].GetString());
    if (!url.is_valid() || !url.SchemeIsHTTPOrHTTPS()) return RespondNow(Error("An http or https address is required"));
    // Over the calling page's own window; from the side panel or the mini
    // popup (no tab of their own), over the profile's last used window.
    auto* contents = GetSenderWebContents();
    auto* tab = contents ? tabs::TabInterface::MaybeGetFromContents(contents) : nullptr;
    BrowserWindowInterface* browser = tab ? tab->GetBrowserWindowInterface() : nullptr;
    if (!browser) {
      ForEachCurrentBrowserWindowInterfaceOrderedByActivation([&](BrowserWindowInterface* each) {
        if (each->GetProfile() != profile() || each->GetType() != BrowserWindowInterface::TYPE_NORMAL) return true;
        browser = each;
        return false;
      });
    }
    const auto opened = browser && aux::preview::CanOpenQuick(browser)
        ? aux::preview::OpenQuick(browser, url)
        : aux::preview::OpenQuickForProfile(profile(), url);
    if (!opened.error.empty()) return RespondNow(Error(opened.error));
    return RespondNow(NoArguments());
  }
  if (method == "takeDroppedSessions") {
    if (args().size() != 1 || !args()[0].is_string())
      return RespondNow(Error("A token is required"));
    base::ListValue paths;
    for (const base::FilePath& file :
         aux::TakeDroppedSessions(*profile(), args()[0].GetString())) {
      paths.Append(file.AsUTF8Unsafe());
    }
    return RespondNow(WithArguments(std::move(paths)));
  }
  if (method == "installWebStoreExtension") {
    if (args().size() != 1 || !args()[0].is_string() || !crx_file::id_util::IdIsValid(args()[0].GetString()))
      return RespondNow(Error("A Chrome Web Store extension id is required"));
    base::MakeRefCounted<AuxStoreInstall>(args()[0].GetString(), profile(),
        base::BindOnce([](AuxBrowserPreferencesFunction* self, bool success, const std::string& error,
                          extensions::webstore_install::Result) {
          self->Respond(success ? self->NoArguments()
                                : self->Error(error.empty() ? std::string("The extension could not be installed") : error));
        }, base::RetainedRef(this)))->BeginInstall();
    return did_respond() ? AlreadyResponded() : RespondLater();
  }
  if (method == "openInSplitView") {
    if (args().size() != 1 || !args()[0].is_dict()) return RespondNow(Error("Details required"));
    const auto& details = args()[0].GetDict();
    const auto* url_text = details.FindString("url");
    const GURL url(url_text ? *url_text : std::string());
    // The trusted Agent may open its own pages beside the selected page.
    const auto route = url.ref();
    int account = 0;
    const bool routines = route.starts_with("/u/") && route.ends_with("/routines") &&
        route.size() > 12 &&
        base::StringToInt(route.substr(3, route.size() - 12), &account) &&
        account >= 0;
    // Only the in-app route varies. Never project the app into a Ghost jar.
    const bool own_app =
        extension() && extension()->id() == aux::kAgentExtensionId &&
        !details.FindBool("ghost").value_or(false) &&
        (url.EqualsIgnoringRef(extension()->GetResourceURL("aux-app.html")) ||
         (routines && url.EqualsIgnoringRef(extension()->GetResourceURL("aux-settings.html"))) ||
         (url.EqualsIgnoringRef(extension()->GetResourceURL("aux-desk.html")) &&
          url.ref().starts_with("note:")) || url == GURL("chrome://newtab/"));
    if (!url.is_valid() || (!url.SchemeIsHTTPOrHTTPS() && !own_app))
      return RespondNow(Error("An http or https address or Aux app route is required"));
    content::WebContents* anchor_contents = nullptr;
    if (const auto tab_id = details.FindInt("tabId")) {
      if (!ExtensionTabUtil::GetTabById(*tab_id, browser_context(), false,
                                        &anchor_contents,
                                        /*allow_ghost_split_pane=*/true))
        return RespondNow(Error("That tab is not open"));
    } else {
      anchor_contents = GetSenderWebContents();
    }
    auto* anchor = anchor_contents ? tabs::TabInterface::MaybeGetFromContents(anchor_contents) : nullptr;
    auto* browser = anchor ? anchor->GetBrowserWindowInterface() : nullptr;
    auto* model = browser ? browser->GetTabStripModel() : nullptr;
    if (!model || model->GetIndexOfTab(anchor) < 0) return RespondNow(Error("That tab has no window"));
    // A popup or app window opens new tabs in another browser, where a split
    // can't join them (NC-06).
    if (browser->GetType() != BrowserWindowInterface::TYPE_NORMAL)
      return RespondNow(Error("That tab is not in a browser window"));
    if (details.FindBool("ghost").value_or(false)) {
      const tabs::TabHandle anchor_handle = anchor->GetHandle();
      tabs::TabInterface* ghost_tab =
          aux::preview::OpenSplitWithGhost(browser, anchor, url, nullptr);
      if (!ghost_tab || !ghost_tab->GetContents())
        return RespondNow(Error("Could not open Ghost split pane"));
      base::DictValue reply;
      reply.Set("split", ghost_tab->IsSplit());
      reply.Set("tabId", ExtensionTabUtil::GetTabId(ghost_tab->GetContents()));
      reply.Set("targetId",
                content::DevToolsAgentHost::GetOrCreateFor(ghost_tab->GetContents())
                    ->GetId());
      if (auto split_id = ghost_tab->GetSplit()) {
        reply.Set("splitId", split_id->ToString());
        reply.Set("pane", "right");
      }
      reply.Set("ghost", true);
      if (tabs::TabInterface* live_anchor = anchor_handle.Get();
          live_anchor && live_anchor->GetContents()) {
        reply.Set("partnerTabId",
                  ExtensionTabUtil::GetTabId(live_anchor->GetContents()));
        reply.Set("partnerTargetId",
                  content::DevToolsAgentHost::GetOrCreateFor(
                      live_anchor->GetContents())
                      ->GetId());
      }
      return RespondNow(WithArguments(std::move(reply)));
    }
    NavigateParams params(browser, url, ui::PAGE_TRANSITION_LINK);
    params.disposition = WindowOpenDisposition::kNewBackgroundTab;
    params.tabstrip_index = model->GetIndexOfTab(anchor) + 1;
    Navigate(&params);
    auto* opened = params.navigated_or_inserted_contents
        ? tabs::TabInterface::MaybeGetFromContents(params.navigated_or_inserted_contents) : nullptr;
    if (!opened) return RespondNow(Error("The page did not open"));
    // The page lands in the anchor's window; should it land anywhere else,
    // it shows there and nothing joins or activates by a stale index.
    auto* opened_browser = opened->GetBrowserWindowInterface();
    // Beside the tab, on its right; a tab that can't split (already in a full split, say) still shows.
    const bool desk = extension() && extension()->id() == aux::kAgentExtensionId &&
        GetSenderWebContents() && GetSenderWebContents()->GetLastCommittedURL()
            .EqualsIgnoringRef(extension()->GetResourceURL("aux-desk.html"));
    const bool split = opened_browser == browser &&
        (desk ? aux::AppendDeskPane(*browser, anchor, opened)
              : aux::JoinNativeSplit(*browser, anchor, opened,
                                     split_tabs::SplitPaneTree::Axis::kHorizontal, false));
    auto* opened_model = opened_browser ? opened_browser->GetTabStripModel() : nullptr;
    if (const int index = opened_model ? opened_model->GetIndexOfTab(opened) : -1; index >= 0)
      opened_model->ActivateTabAt(index);
    return RespondNow(WithArguments(base::DictValue()
        .Set("split", split)
        .Set("tabId", ExtensionTabUtil::GetTabId(opened->GetContents()))));
  }
  if (method == "getTabPaneMetadata") {
    std::optional<int> filter_tab_id;
    if (!args().empty() && !args()[0].is_none()) {
      if (!args()[0].is_dict()) {
        return RespondNow(Error("Options must be an object"));
      }
      filter_tab_id = args()[0].GetDict().FindInt("tabId");
    }
    base::ListValue panes;
    ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
        [&](BrowserWindowInterface* browser) {
          if (!browser || browser->GetProfile() != profile() ||
              browser->GetType() != BrowserWindowInterface::TYPE_NORMAL) {
            return true;
          }
          auto* model = browser->GetTabStripModel();
          if (!model) {
            return true;
          }
          for (int i = 0; i < model->count(); ++i) {
            tabs::TabInterface* tab = model->GetTabAtIndex(i);
            content::WebContents* wc = tab ? tab->GetContents() : nullptr;
            if (!wc) {
              continue;
            }
            const bool is_ghost = aux::ghost::IsGhost(wc);
            // Keep standalone Ghosts completely invisible to Aux's agent.
            if (is_ghost && !aux::ghost::IsGhostSplitPane(wc)) {
              continue;
            }
            const int tab_id = ExtensionTabUtil::GetTabId(wc);
            if (filter_tab_id && tab_id != *filter_tab_id) {
              continue;
            }
            base::DictValue row;
            row.Set("tabId", tab_id);
            row.Set("windowId", ExtensionTabUtil::GetWindowIdOfTab(wc));
            row.Set("targetId",
                    content::DevToolsAgentHost::GetOrCreateFor(wc)->GetId());
            row.Set("ghost", is_ghost);
            if (std::optional<split_tabs::SplitTabId> split_id = tab->GetSplit()) {
              row.Set("splitId", split_id->ToString());
              if (const auto* data = model->GetSplitData(*split_id)) {
                const auto members = data->ListTabs();
                if (members.size() >= 2) {
                  const bool is_left = members.front() == tab;
                  row.Set("pane", is_left ? "left" : "right");
                  tabs::TabInterface* partner =
                      is_left ? members.back() : members.front();
                  if (partner && partner->GetContents()) {
                    row.Set("partnerTabId",
                            ExtensionTabUtil::GetTabId(partner->GetContents()));
                    row.Set("partnerTargetId",
                            content::DevToolsAgentHost::GetOrCreateFor(
                                partner->GetContents())
                                ->GetId());
                  }
                }
              }
            }
            panes.Append(std::move(row));
          }
          return true;
        });
    return RespondNow(WithArguments(std::move(panes)));
  }
  if (method == "setNeuralFilterState") {
    if (args().size() != 1 || !args()[0].is_dict()) {
      return RespondNow(Error("Neural filter state object is required"));
    }
    const auto& dict = args()[0].GetDict();
    const bool enabled = dict.FindBool("enabled").value_or(true);
    const bool engine_available =
        dict.FindBool("engineAvailable").value_or(true);
    const bool add_error = dict.FindBool("addError").value_or(false);
    std::vector<aux::neural_filter::Rule> rules;
    if (const auto* list = dict.FindList("rules")) {
      rules.reserve(list->size());
      for (const auto& entry : *list) {
        const auto* item = entry.GetIfDict();
        if (!item) {
          continue;
        }
        const auto* id = item->FindString("id");
        const auto* text = item->FindString("text");
        if (!id || id->empty() || !text || text->empty()) {
          continue;
        }
        aux::neural_filter::Rule rule;
        rule.id = *id;
        rule.text = *text;
        if (const auto* label = item->FindString("label");
            label && !label->empty()) {
          rule.label = *label;
        } else {
          rule.label = rule.text;
        }
        const auto* scope = item->FindString("scope");
        rule.scope = (scope && *scope == "global") ? "global" : "space";
        if (const auto* space_id = item->FindString("spaceId")) {
          rule.space_id = *space_id;
        }
        rule.enabled = item->FindBool("enabled").value_or(true);
        rules.push_back(std::move(rule));
      }
    }
    aux::neural_filter::SetState(profile(), enabled, engine_available,
                                 std::move(rules), dict.FindInt("tabId"),
                                 dict.FindInt("mutedCount"), add_error);
    return RespondNow(NoArguments());
  }
  if (method == "getNeuralFilterState") {
    std::optional<int> tab_id;
    if (!args().empty() && !args()[0].is_none()) {
      if (!args()[0].is_int()) {
        return RespondNow(Error("tabId must be an integer"));
      }
      tab_id = args()[0].GetInt();
    }
    return RespondNow(
        WithArguments(aux::neural_filter::GetStateDict(profile(), tab_id)));
  }
  if (method == "openThemePicker") {
    // Generated bindings may normalize an omitted optional argument to null.
    const bool has_scope = !args().empty() && !args()[0].is_none();
    if (args().size() > 2 || (has_scope && !args()[0].is_string()))
      return RespondNow(Error("The scope is 'space' or 'default'"));
    const std::string scope = has_scope ? args()[0].GetString() : std::string();
    if (has_scope && scope != "space" && scope != "default")
      return RespondNow(Error("The scope is 'space' or 'default'"));
    auto* contents = GetSenderWebContents();
#if BUILDFLAG(IS_MAC)
    // Make it yours, in the setup window: the picker opens under the page's
    // "Choose a theme".
    if (const auto* control = args().size() > 1 ? args()[1].GetIfDict() : nullptr;
        control && contents) {
      const auto edge = [control](std::string_view key) {
        return static_cast<float>(control->FindDouble(key).value_or(0));
      };
      const gfx::RectF box(edge("x"), edge("y"), edge("width"), edge("height"));
      if (auto* setup = aux::SetupWindowAnchor(*contents, box)) {
        aux::ShowAuxThemePickerUnder(setup, profile(),
                                     l10n_util::GetStringUTF16(IDS_AUX_PROFILE_THEME_TITLE));
        return RespondNow(NoArguments());
      }
    }
#endif
    auto* tab = contents ? tabs::TabInterface::MaybeGetFromContents(contents) : nullptr;
    auto* browser = tab ? tab->GetBrowserWindowInterface() : nullptr;
    auto* view = browser ? BrowserView::GetBrowserViewForBrowser(browser) : nullptr;
    if (!view) return RespondNow(Error("Open Settings in a browser window to edit the theme"));
    views::View* anchor = view->vertical_tab_strip_region_view()
        ? view->vertical_tab_strip_region_view()->GetAuxSidebarProfileButton() : nullptr;
    if (!anchor || !anchor->IsDrawn()) anchor = view->GetActiveContentsWebView();
    if (!anchor || !anchor->GetWidget() || !aux_theme::IsAvailable(profile()))
      return RespondNow(Error("The theme picker is unavailable in this window"));
    // The theme the person is looking at comes first: a window whose Space has
    // its own theme shows that one, so that is the one "Edit theme" edits
    // unless the default is asked for by name. Opening the default there saved
    // it correctly and changed nothing in view, which read as a save that did
    // not stick. Use the active Space to select the theme that
    // the window actually displays.
    auto* window = aux::AuxOrganizationWindowController::FromBrowser(browser);
    const std::string space = window ? window->ActiveSpaceId() : std::string();
    const bool edit_space =
        !space.empty() &&
        (scope == "space" ||
         (scope.empty() && aux_theme::HasSpaceTheme(profile(), space)));
    if (edit_space) {
      aux::EditAuxSpaceTheme(*browser, *anchor, space);
      return RespondNow(NoArguments());
    }
    // The default theme: every Space without its own theme uses it.
    aux::ShowAuxThemePicker(anchor, profile(), std::string(),
                            l10n_util::GetStringUTF16(IDS_AUX_PROFILE_THEME_TITLE));
    return RespondNow(NoArguments());
  }
#if BUILDFLAG(IS_MAC)
  // Crash reports go to Aux only with the person's yes (the same choice the
  // after-a-crash question records), and only from builds with an endpoint.
  if (method == "getCrashReports") {
    if (!args().empty()) return RespondNow(Error("This method takes no arguments"));
    return RespondNow(WithArguments(base::DictValue()
        .Set("available", aux_crash_reporting::HasConfiguredEndpoint())
        .Set("enabled", aux_crash_reporting::HasConsent())));
  }
  if (method == "setCrashReports") {
    if (args().size() != 1 || !args()[0].is_bool()) return RespondNow(Error("Boolean required"));
    if (!aux_crash_reporting::HasConfiguredEndpoint())
      return RespondNow(Error("This build doesn't send crash reports"));
    if (!aux_crash_reporting::SetConsent(args()[0].GetBool()))
      return RespondNow(Error("The crash report choice couldn't be saved"));
    return RespondNow(NoArguments());
  }
  // The agent's short sounds, played by the system's sound server
  // (aux_browser_preferences_api_mac.mm), which opens the output device itself.
  if (method == "playAlertSound") {
    const base::DictValue* sound = args().size() == 1 ? args()[0].GetIfDict() : nullptr;
    const std::string* mime_type = sound ? sound->FindString("mimeType") : nullptr;
    const std::string* data = sound ? sound->FindString("data") : nullptr;
    if (!mime_type || !data) return RespondNow(Error("A sound's mimeType and data are required"));
    // The types System Sound Services reads, by the extension its file takes.
    std::string extension;
    if (*mime_type == "audio/wav") extension = "wav";
    else if (*mime_type == "audio/mpeg") extension = "mp3";
    else if (*mime_type == "audio/mp4") extension = "m4a";
    else if (*mime_type == "audio/aac") extension = "aac";
    else return RespondNow(Error("The system can't play this kind of sound"));
    constexpr size_t kMostBytes = 524288;
    auto bytes = base::Base64Decode(*data);
    if (!bytes || bytes->empty() || bytes->size() > kMostBytes)
      return RespondNow(Error("The sound must be base64 of at most 512 KB"));
    PlayAuxAlertSound(std::move(*bytes), std::move(extension),
        base::BindOnce([](AuxBrowserPreferencesFunction* self, std::string error) {
          self->Respond(error.empty() ? self->NoArguments() : self->Error(std::move(error)));
        }, base::RetainedRef(this)));
    return did_respond() ? AlreadyResponded() : RespondLater();
  }
  // Dictation for the agent composer: on-device speech recognition in the
  // browser process (aux_browser_preferences_api_mac.mm). One session at a time.
  if (method == "startDictation") {
    std::vector<std::string> vocabulary;
    if (args().size() > 1)
      return RespondNow(Error("Invalid dictation vocabulary"));
    // An omitted vocabulary arrives as null: the bindings pad optional
    // arguments, as for getCommandContext above.
    if (!args().empty() && !args().front().is_none()) {
      const auto* terms = args().front().GetIfList();
      if (!terms || terms->size() > 100)
        return RespondNow(Error("Invalid dictation vocabulary"));
      for (const auto& term : *terms) {
        const std::string* word = term.GetIfString();
        // The extension's project schema limits each term to 80 characters.
        if (!word || word->empty() || word->size() > 320)
          return RespondNow(Error("Invalid dictation vocabulary"));
        vocabulary.push_back(*word);
      }
    }
    StartAuxDictation(std::move(vocabulary), base::BindOnce([](AuxBrowserPreferencesFunction* self, std::string error) {
      self->Respond(error.empty() ? self->NoArguments() : self->Error(std::move(error)));
    }, base::RetainedRef(this)));
    return did_respond() ? AlreadyResponded() : RespondLater();
  }
  if (method == "stopDictation") {
    if (!args().empty()) return RespondNow(Error("This method takes no arguments"));
    StopAuxDictation(base::BindOnce([](AuxBrowserPreferencesFunction* self, std::string text,
                                       std::string error) {
      self->Respond(error.empty() ? self->WithArguments(std::move(text))
                                  : self->Error(std::move(error)));
    }, base::RetainedRef(this)));
    return did_respond() ? AlreadyResponded() : RespondLater();
  }
  // The dictation view polls this to draw the microphone level and the words so far.
  if (method == "getDictationProgress") {
    if (!args().empty()) return RespondNow(Error("This method takes no arguments"));
    return RespondNow(WithArguments(GetAuxDictationProgress()));
  }
#endif
  if (method == "getAlwaysShowFullUrl") {
    if (!args().empty()) return RespondNow(Error("This method takes no arguments"));
    return RespondNow(WithArguments(prefs->GetBoolean(omnibox::kPreventUrlElisionsInOmnibox)));
  }
  if (method == "setAlwaysShowFullUrl") {
    if (args().size() != 1 || !args()[0].is_bool()) return RespondNow(Error("Boolean required"));
    if (prefs->IsManagedPreference(omnibox::kPreventUrlElisionsInOmnibox))
      return RespondNow(Error("URL display is managed"));
    aux::shared_browser_settings::MirrorPreference(profile(), omnibox::kPreventUrlElisionsInOmnibox, args()[0]);
    return RespondNow(NoArguments());
  }
  if (method == "getKeyboardShortcuts") {
    if (!args().empty()) return RespondNow(Error("This method takes no arguments"));
    return RespondNow(WithArguments(aux::GetKeyboardShortcuts(profile()->GetOriginalProfile())));
  }
  if (method == "setShortcutHandlingSuspended") {
    if (args().size() != 1 || !args()[0].is_bool() || !GetSenderWebContents())
      return RespondNow(Error("Capture flag and live calling page required"));
    aux::SetShortcutCapture(GetSenderWebContents(), args()[0].GetBool());
    return RespondNow(NoArguments());
  }
  if (method == "setKeyboardShortcut" || method == "resetKeyboardShortcut") {
    const bool reset = method == "resetKeyboardShortcut";
    if (args().empty() || !args()[0].is_int() ||
        (!reset && (args().size() < 2 || !args()[1].is_string())))
      return RespondNow(Error("Shortcut command and value required"));
    const bool replace = !reset && args().size() > 2 && args()[2].is_bool() && args()[2].GetBool();
    auto error = reset
        ? aux::ResetKeyboardShortcut(profile()->GetOriginalProfile(), args()[0].GetInt())
        : aux::SetKeyboardShortcut(profile()->GetOriginalProfile(), args()[0].GetInt(),
                                   args()[1].GetString(), replace);
    if (error) return RespondNow(Error(*error));
    return RespondNow(NoArguments());
  }
  if (method == "setShortcutAlwaysForAux") {
    if (args().size() != 2 || !args()[0].is_int() || !args()[1].is_bool())
      return RespondNow(Error("Shortcut command and flag required"));
    auto error = aux::SetShortcutAlwaysForAux(profile()->GetOriginalProfile(), args()[0].GetInt(),
                                              args()[1].GetBool());
    if (error) return RespondNow(Error(*error));
    return RespondNow(NoArguments());
  }
  if (method == "getAutomaticUpdates") {
    if (!args().empty()) return RespondNow(Error("This method takes no arguments"));
#if BUILDFLAG(IS_MAC)
    return RespondNow(WithArguments(ReadAuxAutomaticUpdates()));
#else
    return RespondNow(WithArguments(
        base::DictValue().Set("available", false).Set("enabled", false)));
#endif
  }
  if (method == "setAutomaticUpdates") {
    if (args().size() != 1 || !args()[0].is_bool()) return RespondNow(Error("Boolean required"));
#if BUILDFLAG(IS_MAC)
    if (WriteAuxAutomaticUpdates(args()[0].GetBool())) return RespondNow(NoArguments());
#endif
    return RespondNow(Error("Updates are off in this build"));
  }
  if (method == "checkForUpdates") {
    const bool has_flag = !args().empty() && !args()[0].is_none();
    if (args().size() > 1 || (has_flag && !args()[0].is_bool())) {
      return RespondNow(Error("The update check flag must be a boolean"));
    }
#if BUILDFLAG(IS_MAC)
    // Settings shows the message as is: "Aux 1.0 Beta (build N). Aux is up to date."
    const bool user_initiated = has_flag && args()[0].GetBool();
    CheckAuxForUpdates(user_initiated, base::BindOnce(
        [](AuxBrowserPreferencesFunction* self, std::string status,
           std::string detail) {
          std::string label = ReadAuxReleaseLabel();
          if (label.empty()) {
            label = "Aux " + std::string(version_info::GetVersionNumber());
          }
          base::DictValue value;
          value.Set("version", ReadAuxProductVersion());
          value.Set("status", status);
          value.Set("message", status == "disabled" ? label + " · local build"
                               : detail.empty()     ? label
                                                    : label + ". " + detail);
          self->Respond(self->WithArguments(std::move(value)));
        },
        base::RetainedRef(this)));
    return did_respond() ? AlreadyResponded() : RespondLater();
#else
    base::DictValue value;
    const std::string version(version_info::GetVersionNumber());
    value.Set("version", version);
    value.Set("status", "disabled");
    value.Set("message", "Aux " + version + " · local build");
    return RespondNow(WithArguments(std::move(value)));
#endif
  }
  // The calendars web app previews read. Settings sees each one's host and
  // name, never its address: that carries the calendar's private key.
  if (method == "getAppPreviewCalendars") {
    base::ListValue calendars;
    for (const auto& calendar : aux::AuxAppPreviewSource::Calendars(*prefs)) {
      calendars.Append(base::DictValue()
                           .Set("id", calendar.id)
                           .Set("host", calendar.host)
                           .Set("name", calendar.name));
    }
    return RespondNow(WithArguments(std::move(calendars)));
  }
  if (method == "addAppPreviewCalendar") {
    if (args().size() != 1 || !args()[0].is_string())
      return RespondNow(Error("A calendar address is required"));
    const auto id = aux::AuxAppPreviewSource::AddCalendar(*prefs, args()[0].GetString());
    return RespondNow(id ? WithArguments(*id) : Error("Not a calendar address"));
  }
  if (method == "removeAppPreviewCalendar") {
    if (args().size() != 1 || !args()[0].is_string())
      return RespondNow(Error("A calendar id is required"));
    aux::AuxAppPreviewSource::RemoveCalendar(*prefs, args()[0].GetString());
    return RespondNow(NoArguments());
  }
  // macOS Calendar for previews: its permission, and its calendars by name
  // and account with whether each is on. Never an event.
  if (method == "getAppPreviewMacCalendars" || method == "requestAppPreviewCalendarAccess") {
    if (!args().empty()) return RespondNow(Error("This method takes no arguments"));
    auto answer = base::BindOnce(
        [](AuxBrowserPreferencesFunction* self, aux::AuxMacCalendar::Access access) {
          aux::AuxMacCalendar::Get().ListCalendars(base::BindOnce(
              [](AuxBrowserPreferencesFunction* self, aux::AuxMacCalendar::Access access,
                 std::vector<aux::AuxMacCalendar::Calendar> calendars) {
                // The calling profile's choice: each isolated Space has its
                // own.
                Profile* profile = self->profile();
                if (!profile) {
                  self->Respond(self->Error("The profile is closing"));
                  return;
                }
                const auto off = aux::AuxAppPreviewSource::MacCalendarsOff(*profile->GetPrefs());
                base::ListValue list;
                for (auto& calendar : calendars) {
                  const bool on = !off.contains(calendar.id);
                  list.Append(base::DictValue()
                                  .Set("id", std::move(calendar.id))
                                  .Set("title", std::move(calendar.title))
                                  .Set("account", std::move(calendar.account))
                                  .Set("color", std::move(calendar.color))
                                  .Set("on", on));
                }
                self->Respond(self->WithArguments(
                    base::DictValue()
                        .Set("access", aux::AuxMacCalendar::AccessName(access))
                        .Set("calendars", std::move(list))));
              },
              base::RetainedRef(self), access));
        },
        base::RetainedRef(this));
    if (method == "requestAppPreviewCalendarAccess")
      aux::AuxMacCalendar::Get().RequestAccess(std::move(answer));
    else
      aux::AuxMacCalendar::Get().CheckAccess(std::move(answer));
    return did_respond() ? AlreadyResponded() : RespondLater();
  }
  if (method == "setAppPreviewMacCalendarOn") {
    if (args().size() != 2 || !args()[0].is_string() || !args()[1].is_bool())
      return RespondNow(Error("A calendar id and a flag are required"));
    aux::AuxAppPreviewSource::SetMacCalendarOn(*prefs, args()[0].GetString(),
                                               args()[1].GetBool());
    return RespondNow(NoArguments());
  }
  if (method == "openAppPreviewCalendarPrivacy") {
    if (!args().empty()) return RespondNow(Error("This method takes no arguments"));
    aux::AuxMacCalendar::OpenPrivacySettings();
    return RespondNow(NoArguments());
  }
  if (method == "moveSpaceSignIns") {
    if (args().size() != 1 || !args()[0].is_dict()) {
      return RespondNow(Error("A Space sign-in move request is required"));
    }
    const auto& request = args()[0].GetDict();
    const auto* space_id = request.FindString("spaceId");
    if (!space_id || space_id->empty()) {
      return RespondNow(Error("spaceId is required"));
    }
    const auto directory = aux::organization::ReadSpaceDirectory();
    const auto at = std::ranges::find(directory, *space_id,
                                      &aux::organization::DirectorySpace::id);
    if (at == directory.end()) {
      return RespondNow(Error("Space not found"));
    }
    std::string target_group;
    if (const base::Value* raw_target = request.Find("targetGroupKey");
        raw_target && !raw_target->is_none()) {
      if (!raw_target->is_string() || raw_target->GetString().empty()) {
        return RespondNow(Error("targetGroupKey must be a non-empty string"));
      }
      const std::string& key = raw_target->GetString();
      if (key == "default") {
        target_group = aux::organization::kDefaultGroup;
      } else {
        const auto* local_state =
            g_browser_process ? g_browser_process->local_state() : nullptr;
        if (const auto* mapped =
                local_state
                    ? local_state->GetDict("aux.organization_sync.groups").FindString(key)
                    : nullptr;
            mapped && !mapped->empty()) {
          target_group = *mapped;
        } else if (std::ranges::any_of(directory, [&](const auto& s) {
                     return s.group == key;
                   })) {
          target_group = key;
        }
      }
      if (target_group.empty()) {
        return RespondNow(Error("Target Space group not found"));
      }
      if (target_group == at->group) {
        return RespondNow(Error("Space is already in that sign-in group"));
      }
    } else if (aux::organization::GroupPeers(directory, *at).empty()) {
      return RespondNow(Error("This Space already has separate sign-ins"));
    }
    auto* contents = GetSenderWebContents();
    auto* tab = contents ? tabs::TabInterface::MaybeGetFromContents(contents) : nullptr;
    BrowserWindowInterface* browser = tab ? tab->GetBrowserWindowInterface() : nullptr;
    if (browser && browser->GetType() != BrowserWindowInterface::TYPE_NORMAL) {
      browser = nullptr;
    }
    if (!browser) {
      ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
          [&](BrowserWindowInterface* each) {
            if (each->GetProfile() != profile() ||
                each->GetType() != BrowserWindowInterface::TYPE_NORMAL) {
              return true;
            }
            browser = each;
            return false;
          });
    }
    if (!browser) {
      ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
          [&](BrowserWindowInterface* each) {
            if (each->GetType() != BrowserWindowInterface::TYPE_NORMAL) return true;
            browser = each;
            return false;
          });
    }
    if (!browser) {
      return RespondNow(Error("Open Aux in a browser window to change Space sign-ins"));
    }
    aux::MoveAuxSpaceSignIns(
        *browser, at->group, at->id, target_group,
        base::BindOnce(
            [](AuxBrowserPreferencesFunction* self, aux::MoveSpaceSignInsResult result) {
              if (!self->browser_context()) return;
              if (!result.error.empty()) {
                self->Respond(self->Error(result.error));
                return;
              }
              base::DictValue out;
              out.Set("moved", result.moved);
              if (result.moved && !result.new_space_id.empty()) {
                out.Set("newSpaceId", result.new_space_id);
              }
              self->Respond(self->WithArguments(std::move(out)));
            },
            base::RetainedRef(this)));
    return did_respond() ? AlreadyResponded() : RespondLater();
  }
  const bool setter = base::StartsWith(method, "set");
  const bool requires_value = setter && method != "setAsDefaultBrowser";
  if (requires_value && args().size() != 1) {
    return RespondNow(Error("Exactly one setting value is required"));
  }
  if (!requires_value && !args().empty()) {
    return RespondNow(Error("This method takes no arguments"));
  }
  struct BooleanPref {
    std::string_view getter, setter;
    const char* key;
  };
  for (const auto& item : std::initializer_list<BooleanPref>{
           {"getTabSwitcherSortByRecentlyUsed",
            "setTabSwitcherSortByRecentlyUsed", kMru},
           {"getVerticalTabsBookmarksSectionEnabled",
            "setVerticalTabsBookmarksSectionEnabled",
            "aux.vertical_tabs.bookmarks_section_enabled"},
           {"getVerticalTabsSpacesAtBottom", "setVerticalTabsSpacesAtBottom",
            "aux.vertical_tabs.spaces_at_bottom"},
           // Settings › Experiments (aux_experiments.h).
           {"getExperimentGhostTabs", "setExperimentGhostTabs",
            aux::experiments::kGhostTabsPref},
           {"getExperimentLiveFolders", "setExperimentLiveFolders",
            aux::experiments::kLiveFoldersPref},
           {"getExperimentSinceLastVisit", "setExperimentSinceLastVisit",
            aux::experiments::kSinceLastVisitPref},
           {"getExperimentPopOutSmartCopy", "setExperimentPopOutSmartCopy",
            aux::experiments::kPopOutSmartCopyPref},
           // Captions run on Apple's on-device speech (speech::UsesPlatformLiveCaption).
           {"getLiveCaptionEnabled", "setLiveCaptionEnabled",
            prefs::kLiveCaptionEnabled}}) {
    if (method == item.getter) {
      return RespondNow(WithArguments(prefs->GetBoolean(item.key)));
    }
    if (method == item.setter) {
      if (!args()[0].is_bool()) {
        return RespondNow(Error("Boolean value required"));
      }
      aux::shared_browser_settings::MirrorPreference(profile(), item.key, args()[0]);
      return RespondNow(NoArguments());
    }
  }
  // Web app previews: the calling profile's own switch, so each isolated
  // Space has its own and every shared Space shares the main profile's.
  if (method == "getAppPreviewsEnabled")
    return RespondNow(WithArguments(prefs->GetBoolean(aux::app_preview::kEnabledPref)));
  if (method == "setAppPreviewsEnabled") {
    if (!args()[0].is_bool())
      return RespondNow(Error("Boolean value required"));
    if (!prefs->IsManagedPreference(aux::app_preview::kEnabledPref))
      prefs->SetBoolean(aux::app_preview::kEnabledPref, args()[0].GetBool());
    return RespondNow(NoArguments());
  }
  if (method == "getWindowStyle") {
    return RespondNow(WithArguments(aux_theme::WindowStyleName(aux_theme::GetWindowStyle())));
  }
  if (method == "setWindowStyle") {
    const auto style = args()[0].is_string()
                           ? aux_theme::ParseWindowStyle(args()[0].GetString())
                           : std::nullopt;
    if (!style) {
      return RespondNow(Error("Unrecognized window style"));
    }
    aux_theme::SetWindowStyle(*style);
    aux_theme::NotifyProfileThemeChanged(Profile::FromBrowserContext(browser_context()));
    return RespondNow(NoArguments());
  }
  if (method == "getDarkPages") {
    return RespondNow(WithArguments(static_cast<int>(aux::dark_pages::GetMode(profile()))));
  }
  if (method == "setDarkPages") {
    // Open tabs follow at once: each one watches this pref (aux_dark_pages.cc).
    if (!args()[0].is_int() || args()[0].GetInt() < 0 || args()[0].GetInt() > 2) {
      return RespondNow(Error("Choose off, on while Aux is dark, or always"));
    }
    aux::shared_browser_settings::MirrorPreference(profile(), aux::dark_pages::kPref, args()[0]);
    return RespondNow(NoArguments());
  }
  if (method == "getAppIcon") {
    return RespondNow(WithArguments(g_browser_process->local_state()->GetInteger(aux_theme::kAppIconPref)));
  }
  if (method == "setAppIcon") {
    if (!args()[0].is_int() || args()[0].GetInt() < 0 ||
        args()[0].GetInt() >= aux::AuxAppIconCount()) {
      return RespondNow(Error("Choose a listed icon"));
    }
    g_browser_process->local_state()->SetInteger(aux_theme::kAppIconPref, args()[0].GetInt());
    aux::ApplyAuxAppIcon();
    return RespondNow(NoArguments());
  }
  // Screenshots: how every capture is framed, for every Space (Local State).
  if (method == "getScreenshotStyle") {
    return RespondNow(WithArguments(aux::capture_style::ToDict(
        aux::capture_style::Read(*g_browser_process->local_state()))));
  }
  if (method == "setScreenshotStyle") {
    if (!args()[0].is_dict())
      return RespondNow(Error("A screenshot style is required"));
    PrefService& local_state = *g_browser_process->local_state();
    auto style = aux::capture_style::Apply(aux::capture_style::Read(local_state),
                                           args()[0].GetDict());
    if (!style.has_value()) return RespondNow(Error(style.error()));
    aux::capture_style::Write(*style, local_state);
    return RespondNow(WithArguments(aux::capture_style::ToDict(*style)));
  }
  // Transparency is false (Tinted), true (Liquid Glass) or "frosted" (one
  // heavily blurred neutral material): the third came after the first two,
  // so the same pair of calls carries it.
  if (method == "getWindowBackgroundVibrancyEnabled") {
    const bool enabled = ReadAuxWindowVibrancyEnabled();
    if (enabled && ReadAuxWindowFrosted())
      return RespondNow(WithArguments("frosted"));
    return RespondNow(WithArguments(enabled));
  }
  if (method == "setWindowBackgroundVibrancyEnabled") {
    const bool frosted = args()[0].is_string() && args()[0].GetString() == "frosted";
    if (!args()[0].is_bool() && !frosted) {
      return RespondNow(Error("true, false or \"frosted\" required"));
    }
    const bool enabled = frosted || args()[0].GetBool();
    if (!WriteAuxWindowVibrancyEnabled(enabled, frosted)) {
      return RespondNow(Error("Could not synchronize window vibrancy preference"));
    }
    aux_theme::NoteWindowMaterial(enabled, frosted);
    aux_theme::NotifyProfileThemeChanged(Profile::FromBrowserContext(browser_context()));
    return RespondNow(NoArguments());
  }
  // Frosted's blur, in points from 0 to `max`: how far a frosted window blurs
  // what is behind it (Appearance › Transparency › Blur).
  if (method == "getWindowBackgroundBlur") {
    return RespondNow(WithArguments(base::DictValue()
        .Set("value", ReadAuxWindowBlur()).Set("max", AuxWindowBlurMax())));
  }
  if (method == "setWindowBackgroundBlur") {
    if (!args()[0].is_int() || args()[0].GetInt() < 0 || args()[0].GetInt() > AuxWindowBlurMax())
      return RespondNow(Error("Choose an amount between none and the most"));
    if (!WriteAuxWindowBlur(args()[0].GetInt()))
      return RespondNow(Error("The blur amount couldn't be saved"));
    return RespondNow(NoArguments());
  }
  if (method == "getFrostedSidebarOpacity") {
    return RespondNow(WithArguments(aux_theme::GetFrostedSidebarOpacity()));
  }
  if (method == "setFrostedSidebarOpacity") {
    if (!args()[0].is_int() || args()[0].GetInt() < 0 ||
        args()[0].GetInt() > aux_theme::kMaxFrostedSidebarOpacity) {
      return RespondNow(Error("Choose a sidebar opacity from 0 to 100"));
    }
    const int opacity = args()[0].GetInt();
    if (opacity != aux_theme::GetFrostedSidebarOpacity()) {
      g_browser_process->local_state()->SetInteger(
          aux_theme::kFrostedSidebarOpacityPref, opacity);
      ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
          [](BrowserWindowInterface* browser) {
            if (auto* view = BrowserView::GetBrowserViewForBrowser(browser)) {
              view->InvalidateLayout();
              // The gutter and a panel's surround paint the same surface.
              if (view->GetWidget()) {
                ThemedBackground::RepaintAuxWindowSurface(*view->GetWidget());
              }
            }
            return true;
          });
    }
    return RespondNow(NoArguments());
  }
  // The profile theme without the picker, for setup's Make it yours: what is
  // chosen and what can be, then a built-in color and/or a mode to save.
  if (method == "getProfileTheme") {
    auto choice = aux::AuxProfileThemeChoice(profile());
    const std::string space = ThemeSpaceFor(GetSenderWebContents());
    choice.Set("spaceHasTheme", !space.empty() && aux_theme::HasSpaceTheme(profile(), space));
    return RespondNow(WithArguments(std::move(choice)));
  }
  if (method == "setProfileTheme") {
    const auto* request = args()[0].GetIfDict();
    const auto preset = request ? request->FindInt("preset") : std::nullopt;
    const auto* scheme = request ? request->FindString("scheme") : nullptr;
    if (!request || request->size() != (preset ? 1u : 0u) + (scheme ? 1u : 0u) || request->empty() ||
        !aux::ChooseAuxProfileTheme(profile(), preset, scheme))
      return RespondNow(Error("Choose a listed color or mode"));
    return RespondNow(WithArguments(aux::AuxProfileThemeChoice(profile())));
  }
  if (method == "getHorizontalTabShrinkEnabled" ||
      method == "setHorizontalTabShrinkEnabled") {
    auto* local_state = g_browser_process->local_state();
    if (!setter) {
      return RespondNow(WithArguments(
          tabs::GetAuxHorizontalTabShrinkEnabled(local_state, prefs)));
    }
    if (!args()[0].is_bool()) {
      return RespondNow(Error("Boolean value required"));
    }
    const bool enabled = args()[0].GetBool();
    if (local_state) {
      local_state->SetBoolean(tabs::kAuxHorizontalTabShrinkEnabled, enabled);
    }
    prefs->SetBoolean(kShrink, enabled);
    if (auto* manager = g_browser_process->profile_manager()) {
      for (Profile* loaded_profile : manager->GetLoadedProfiles()) {
        loaded_profile->GetPrefs()->SetBoolean(kShrink, enabled);
      }
    }
    return RespondNow(NoArguments());
  }
  if (method == "getBrowserColorScheme") {
    // A Space with its own theme can carry its own mode; the window shows that,
    // so the control shows it too.
    const std::string space = ThemeSpaceFor(GetSenderWebContents());
    if (aux_theme::HasSpaceTheme(profile(), space)) {
      const auto tokens = aux_theme::GetTokens(profile(), space);
      if (const auto* scheme = tokens.FindString("scheme")) {
        return RespondNow(WithArguments(*scheme));
      }
    }
    const auto scheme =
        ThemeServiceFactory::GetForProfile(profile())->GetBrowserColorScheme();
    return RespondNow(WithArguments(
        scheme == ThemeService::BrowserColorScheme::kLight  ? "light"
        : scheme == ThemeService::BrowserColorScheme::kDark ? "dark"
                                                            : "system"));
  }
  if (method == "setBrowserColorScheme") {
    if (!args()[0].is_string()) {
      return RespondNow(Error("Appearance value required"));
    }
    const auto& scheme = args()[0].GetString();
    if (scheme != "light" && scheme != "dark" && scheme != "system") {
      return RespondNow(Error("Unknown appearance"));
    }
    aux::shared_browser_settings::SetBrowserColorScheme(profile(), scheme);
    // And the Space's own mode, where it has one, or the window wouldn't change.
    const std::string space = ThemeSpaceFor(GetSenderWebContents());
    if (aux_theme::HasSpaceTheme(profile(), space)) {
      auto tokens = aux_theme::GetTokens(profile(), space);
      if (tokens.contains("scheme")) {
        tokens.Set("scheme", scheme);
        aux_theme::SaveTokens(profile(), space, std::move(tokens));
      }
    }
    return RespondNow(NoArguments());
  }
  if (method == "getTabStyle") {
    return RespondNow(WithArguments(
        prefs->GetBoolean(prefs::kVerticalTabsEnabled) ? "vertical"
                                                       : "horizontal"));
  }
  if (method == "setTabStyle") {
    if (!args()[0].is_string() || (args()[0].GetString() != "vertical" &&
                                   args()[0].GetString() != "horizontal")) {
      return RespondNow(Error("Tab style must be vertical or horizontal"));
    }
    if (prefs->IsManagedPreference(prefs::kVerticalTabsEnabled)) {
      return RespondNow(Error("Setting is managed"));
    }
    aux::shared_browser_settings::SetTabStyle(
        profile(), args()[0].GetString() == "vertical");
    return RespondNow(NoArguments());
  }
  if (method == "getVerticalTabInsertionPosition") {
    auto* local_state = g_browser_process->local_state();
    return RespondNow(WithArguments(
        local_state && local_state->GetString(
                           tabs::kAuxVerticalTabInsertionPosition) == "bottom"
            ? "bottom" : "top"));
  }
  if (method == "setVerticalTabInsertionPosition") {
    if (!args()[0].is_string() ||
        (args()[0].GetString() != "top" && args()[0].GetString() != "bottom")) {
      return RespondNow(Error("Insertion position must be top or bottom"));
    }
    auto* local_state = g_browser_process->local_state();
    if (!local_state) {
      return RespondNow(Error("Browser local state unavailable"));
    }
    local_state->SetString(tabs::kAuxVerticalTabInsertionPosition,
                           args()[0].GetString());
    return RespondNow(NoArguments());
  }
  if (method == "getDefaultZoom") {
    return RespondNow(
        WithArguments(profile()->GetZoomLevelPrefs()->GetDefaultZoomFactor()));
  }
  if (method == "setDefaultZoom") {
    if (!args()[0].is_double() && !args()[0].is_int()) {
      return RespondNow(Error("Zoom must be numeric"));
    }
    const double factor = args()[0].GetDouble();
    if (!std::isfinite(factor) || factor < 0.25 || factor > 5) {
      return RespondNow(Error("Zoom factor must be between 0.25 and 5"));
    }
    aux::shared_browser_settings::SetDefaultZoom(profile(), factor);
    return RespondNow(NoArguments());
  }
  if (method == "getKeepTasksRunningState") {
    auto* local_state = g_browser_process->local_state();
    const bool can_set = local_state && local_state->IsUserModifiablePreference(
                                             prefs::kBackgroundModeEnabled);
    base::DictValue value;
    value.Set("supported", local_state != nullptr);
    value.Set("enabled", local_state && local_state->GetBoolean(
                                            prefs::kBackgroundModeEnabled));
    value.Set("canSet", can_set);
    value.Set("policyDisabled", local_state && !can_set);
    return RespondNow(WithArguments(std::move(value)));
  }
  if (method == "setKeepTasksRunningEnabled") {
    if (!args()[0].is_bool()) {
      return RespondNow(Error("Boolean value required"));
    }
    auto* local_state = g_browser_process->local_state();
    if (!local_state) {
      return RespondNow(Error("Browser local state unavailable"));
    }
    if (!local_state->IsUserModifiablePreference(prefs::kBackgroundModeEnabled)) {
      return RespondNow(Error("Keep tasks running setting is disabled by policy"));
    }
    local_state->SetBoolean(prefs::kBackgroundModeEnabled, args()[0].GetBool());
    return RespondNow(NoArguments());
  }
  // One record for the browser: a new isolated data group doesn't start over.
#if BUILDFLAG(IS_MAC)
  if (method == "openSetupWindow") {
    aux::ShowSetupWindow(*profile());
    return RespondNow(NoArguments());
  }
  if (method == "finishSetupWindow") {
    auto* contents = GetSenderWebContents();
    return RespondNow(contents && aux::FinishSetupWindow(*contents)
        ? NoArguments() : Error("Only the setup window can finish setup"));
  }
#endif
  if (method == "getOnboardingCompleted") {
    auto* local_state = g_browser_process->local_state();
    return RespondNow(WithArguments(
        local_state && local_state->GetBoolean("aux.onboarding_completed")));
  }
  if (method == "setOnboardingCompleted") {
    if (args().size() != 1 || !args()[0].is_bool()) {
      return RespondNow(Error("Boolean value required"));
    }
    auto* local_state = g_browser_process->local_state();
    if (!local_state) {
      return RespondNow(Error("Browser local state unavailable"));
    }
    local_state->SetBoolean("aux.onboarding_completed", args()[0].GetBool());
    return RespondNow(NoArguments());
  }
  if (method == "getConfirmToQuitEnabled") {
    auto* local_state = g_browser_process->local_state();
    return RespondNow(WithArguments(
        local_state && local_state->GetBoolean(prefs::kConfirmToQuitEnabled)));
  }
  if (method == "setConfirmToQuitEnabled") {
    if (!args()[0].is_bool()) {
      return RespondNow(Error("Boolean value required"));
    }
    auto* local_state = g_browser_process->local_state();
    if (!local_state) {
      return RespondNow(Error("Browser local state unavailable"));
    }
    local_state->SetBoolean(prefs::kConfirmToQuitEnabled, args()[0].GetBool());
    return RespondNow(NoArguments());
  }
  // Local State's aux.menu_bar.shown (aux::kMenuBarItemPref,
  // aux_menu_bar.h): Aux's item in the Mac menu bar. Each window's chats
  // controller watches it, and the item's own Hide entry clears it.
  if (method == "getMenuBarItemShown") {
    auto* local_state = g_browser_process->local_state();
    return RespondNow(WithArguments(
        local_state && local_state->GetBoolean("aux.menu_bar.shown")));
  }
  if (method == "setMenuBarItemShown") {
    if (args().size() != 1 || !args()[0].is_bool()) {
      return RespondNow(Error("Boolean value required"));
    }
    auto* local_state = g_browser_process->local_state();
    if (!local_state) {
      return RespondNow(Error("Browser local state unavailable"));
    }
    local_state->SetBoolean("aux.menu_bar.shown", args()[0].GetBool());
    return RespondNow(NoArguments());
  }
  if (method == "getDownloadSettings") {
    return RespondNow(WithArguments(base::DictValue()
        .Set("folder", prefs->GetFilePath(prefs::kDownloadDefaultDirectory).AsUTF8Unsafe())
        .Set("ask", prefs->GetBoolean(prefs::kPromptForDownload))
        .Set("canChangeFolder", prefs->IsUserModifiablePreference(prefs::kDownloadDefaultDirectory))
        .Set("canChangeAsk", prefs->IsUserModifiablePreference(prefs::kPromptForDownload))));
  }
  if (method == "setDownloadSettings") {
    const auto* change = args()[0].GetIfDict();
    if (!change || change->size() != 1)
      return RespondNow(Error("Choose one download setting"));
    if (const auto* folder = change->FindString("folder")) {
      const auto path = base::FilePath::FromUTF8Unsafe(*folder);
      if (!path.IsAbsolute() || path.ReferencesParent())
        return RespondNow(Error("Choose an absolute folder"));
      if (!prefs->IsUserModifiablePreference(prefs::kDownloadDefaultDirectory))
        return RespondNow(Error("Download folder is managed"));
      prefs->SetFilePath(prefs::kDownloadDefaultDirectory, path);
      if (prefs->IsUserModifiablePreference(prefs::kSaveFileDefaultDirectory))
        prefs->SetFilePath(prefs::kSaveFileDefaultDirectory, path);
    } else if (const auto ask = change->FindBool("ask")) {
      if (!prefs->IsUserModifiablePreference(prefs::kPromptForDownload))
        return RespondNow(Error("Download prompts are managed"));
      prefs->SetBoolean(prefs::kPromptForDownload, *ask);
    } else {
      return RespondNow(Error("Unknown download setting"));
    }
    return RespondNow(NoArguments());
  }
  if (method == "getAutoPipEnabled") {
    auto* map = HostContentSettingsMapFactory::GetForProfile(profile());
    return RespondNow(
        WithArguments(map->GetDefaultContentSetting(
                          ContentSettingsType::AUTO_PICTURE_IN_PICTURE,
                          nullptr) != CONTENT_SETTING_BLOCK));
  }
  if (method == "setAutoPipEnabled") {
    if (!args()[0].is_bool()) {
      return RespondNow(Error("Boolean value required"));
    }
    aux::shared_browser_settings::SetAutoPip(profile(), args()[0].GetBool());
    return RespondNow(NoArguments());
  }
  if (method == "getBrowserVersion") {
#if BUILDFLAG(IS_MAC)
    if (auto version = ReadAuxProductVersion(); !version.empty())
      return RespondNow(WithArguments(std::move(version)));
#endif
    return RespondNow(
        WithArguments(std::string(version_info::GetVersionNumber())));
  }
  if (method == "retryDaemon") {
    aux::BrowserPlatform::Get().RetryDaemon();
    return RespondNow(NoArguments());
  }
  if (method == "getSyncStatus") {
    auto restore = aux::FirstRestoreStatus(profile());
    const auto* status = restore.FindString("status");
    const bool available = status && *status != "none";
    base::DictValue value;
    value.Set("mode", available ? "cloud" : "local");
    value.Set("available", available);
    value.Set("firstRestore", std::move(restore));
    return RespondNow(WithArguments(std::move(value)));
  }
  if (method == "setFirstRestoreStatus") {
    if (profile()->IsOffTheRecord() || args().size() != 1 || !args()[0].is_dict())
      return RespondNow(Error("Regular profile restore status required"));
    const auto& value = args()[0].GetDict();
    const auto active = value.FindBool("active");
    const auto* status = value.FindString("status");
    const auto* error = value.FindString("error");
    for (const auto item : value) {
      if (item.first != "active" && item.first != "status" && item.first != "error")
        return RespondNow(Error("Unknown restore status field"));
    }
    if (!active || !status || (value.contains("error") && !error) ||
        (error && error->size() > 512) ||
        (*status != "none" && *status != "syncing" && *status != "pending" &&
         *status != "paused" && *status != "error" && *status != "complete") ||
        *active != (*status == "syncing" || *status == "pending" || *status == "error"))
      return RespondNow(Error("Invalid first restore status"));
    aux::SetFirstRestoreStatus(profile(), value.Clone());
    return RespondNow(NoArguments());
  }
  if (method == "getDefaultBrowserState" || method == "setAsDefaultBrowser") {
    auto worker =
        base::MakeRefCounted<shell_integration::DefaultBrowserWorker>();
    if (setter) {
      const auto* policy = g_browser_process->local_state()->FindPreference(
          prefs::kDefaultBrowserSettingEnabled);
      if ((policy && policy->IsManaged() && !policy->GetValue()->GetBool()) ||
          !shell_integration::CanSetAsDefaultBrowser()) {
        return RespondNow(Error("Setting the default browser is unavailable or managed"));
      }
      worker->StartSetAsDefault(
          base::BindOnce(&AuxBrowserPreferencesFunction::DidDefaultBrowser,
                         base::RetainedRef(this)));
    } else {
      worker->StartCheckIsDefault(
          base::BindOnce(&AuxBrowserPreferencesFunction::DidDefaultBrowser,
                         base::RetainedRef(this)));
    }
    return RespondLater();
  }
  // macOS's permission for Aux to notify and badge its Dock icon (PROD-3): read it, or ask once.
  if (method == "getSystemNotificationStatus" || method == "requestSystemNotifications") {
    if (!args().empty()) return RespondNow(Error("This method takes no arguments"));
    AuxSystemNotifications(method == "requestSystemNotifications",
                           base::BindOnce([](AuxBrowserPreferencesFunction* self, std::string status) {
                             self->Respond(self->WithArguments(std::move(status)));
                           }, base::RetainedRef(this)));
    return did_respond() ? AlreadyResponded() : RespondLater();
  }
  if (method == "getDockState" || method == "addToDock") {
    base::ThreadPool::PostTaskAndReplyWithResult(
        FROM_HERE, {base::MayBlock()},
        base::BindOnce(method == "addToDock" ? &AddAuxToDock
                                             : &ReadAuxDockState),
        base::BindOnce(&AuxBrowserPreferencesFunction::DidDock,
                       base::RetainedRef(this)));
    return RespondLater();
  }
  if (method == "getLanguageSettings") {
    language::LanguagePrefs languages(prefs);
    std::vector<std::string> codes;
    for (const auto& tag : languages.GetAcceptLanguagesList()) {
      codes.emplace_back(tag.tag_string());
    }
    base::ListValue list;
    for (const auto& code : codes) {
      list.Append(code);
    }
    base::DictValue value;
    value.Set("preferredLanguages", std::move(list));
    value.Set("spellCheckEnabled",
              prefs->GetBoolean(spellcheck::prefs::kSpellCheckEnable));
    std::vector<std::string> supported;
    spellcheck_platform::GetAvailableLanguages(&supported);
    const bool spellcheck_supported = spellcheck_platform::SpellCheckerAvailable() &&
        std::ranges::any_of(codes, [&](const std::string& code) {
          return std::ranges::any_of(supported, [&](const std::string& language) {
            return base::EqualsCaseInsensitiveASCII(code, language);
          });
        });
    value.Set("spellCheckSupported", spellcheck_supported);
    return RespondNow(WithArguments(std::move(value)));
  }
  if (method == "getSupportedLanguages") {
    base::ListValue list;
    for (const auto& code : l10n_util::GetAcceptLanguagesForLocale(
             g_browser_process->GetApplicationLocale())) {
      base::DictValue value;
      value.Set("code", code);
      value.Set("displayName",
                base::UTF16ToUTF8(l10n_util::GetDisplayNameForLocale(
                    code, g_browser_process->GetApplicationLocale(), true)));
      value.Set("nativeDisplayName",
                base::UTF16ToUTF8(l10n_util::GetDisplayNameForLocale(
                    code, code, true)));
      list.Append(std::move(value));
    }
    base::DictValue result;
    result.Set("languages", std::move(list));
    return RespondNow(WithArguments(std::move(result)));
  }
  if (method == "setPreferredLanguages") {
    if (!args()[0].is_list() || args()[0].GetList().empty() ||
        args()[0].GetList().size() > 100) {
      return RespondNow(Error("A bounded nonempty language list is required"));
    }
    std::vector<std::string> codes;
    for (const auto& value : args()[0].GetList()) {
      if (!value.is_string() || value.GetString().empty() ||
          value.GetString().size() > 35 ||
          !std::ranges::all_of(value.GetString(), [](char c) {
            return base::IsAsciiAlpha(c) || base::IsAsciiDigit(c) || c == '-';
          })) {
        return RespondNow(Error("Invalid language code"));
      }
      if (std::ranges::find(codes, value.GetString()) == codes.end()) {
        codes.push_back(value.GetString());
      }
    }
    aux::shared_browser_settings::SetPreferredLanguages(profile(), codes);
    return RespondNow(NoArguments());
  }
  if (method == "setSpellCheckEnabled") {
    if (!args()[0].is_bool()) {
      return RespondNow(Error("Boolean value required"));
    }
    if (prefs->IsManagedPreference(spellcheck::prefs::kSpellCheckEnable)) {
      return RespondNow(Error("Setting is managed"));
    }
    aux::shared_browser_settings::MirrorPreference(profile(), spellcheck::prefs::kSpellCheckEnable, args()[0]);
    return RespondNow(NoArguments());
  }
  if (method == "getSearchEngines") {
    auto* service = TemplateURLServiceFactory::GetForProfile(profile());
    service->Load();
    if (service->loaded()) {
      return RespondNow(WithArguments(SearchEngines(profile())));
    }
    // Load() is asynchronous when backed by KeywordWebDataService. Returning
    // the pre-load vector would disable the chooser with empty data.
    search_engines_pending_ = true;
    search_engines_loaded_subscription_ = service->RegisterOnLoadedCallback(
        base::BindOnce(&AuxBrowserPreferencesFunction::DidLoadSearchEngines,
                       base::RetainedRef(this)));
    return RespondLater();
  }
  if (method == "setDefaultSearchEngine") {
    if (!args()[0].is_string()) {
      return RespondNow(Error("Engine identity required"));
    }
    auto* service = TemplateURLServiceFactory::GetForProfile(profile());
    if (!service->loaded()) {
      return RespondNow(Error("Search engines are still loading"));
    }
    const std::string& id = args()[0].GetString();
    TemplateURL* selected = nullptr;
    if (id == kKagiOption && service->CanDefaultSearchProviderBeModifiedByUser()) {
      if (auto kagi = KagiSearchEngine()) {
        selected = FindKagi(*service, *kagi);
        if (!selected) {
          // Keep this explicit selection as a user-owned keyword across updates
          // to the regional list. Existing custom keywords belong to their owners.
          kagi->prepopulate_id = 0;
          kagi->GenerateSyncGUID();
          kagi->safe_for_autoreplace = false;
          selected = aux::shared_browser_settings::AddSearchEngineWithAvailableKeyword(
              service, std::move(*kagi));
        }
      }
    } else {
      for (const auto& engine : service->GetTemplateURLs()) {
        if (base::NumberToString(engine->id().value()) == id) {
          selected = engine;
          break;
        }
      }
    }
    if (!selected) {
      return RespondNow(Error("Search engine no longer exists"));
    }
    if (!selected->SupportsReplacement(service->search_terms_data())) {
      return RespondNow(Error("Engine does not support search"));
    }
    service->SetUserSelectedDefaultSearchProvider(selected);
    aux::shared_browser_settings::SetDefaultSearchEngine(profile(), selected->data());
    return RespondNow(NoArguments());
  }
  return RespondNow(Error("Unsupported Aux preference method"));
}
void AuxBrowserPreferencesFunction::DidLoadSearchEngines() {
  search_engines_pending_ = false;
  search_engines_loaded_subscription_ = {};
  Respond(WithArguments(SearchEngines(profile())));
}
void AuxBrowserPreferencesFunction::OnBrowserContextShutdown() {
  if (!search_engines_pending_) {
    return;
  }
  // ExtensionFunction::Shutdown retains this instance through this cleanup.
  // Remove the callback before its profile/service can disappear; never take
  // a snapshot or report success for a retired profile.
  search_engines_pending_ = false;
  search_engines_loaded_subscription_ = {};
  Respond(Error("Profile closed before search engines finished loading"));
}
void AuxBrowserPreferencesFunction::DidDefaultBrowser(
    shell_integration::DefaultWebClientState state) {
  base::DictValue value;
  value.Set("isDefault", state == shell_integration::IS_DEFAULT);
  value.Set("known", state != shell_integration::UNKNOWN_DEFAULT);
  const auto* policy = g_browser_process->local_state()->FindPreference(
      prefs::kDefaultBrowserSettingEnabled);
  const bool policy_disabled = policy && policy->IsManaged() &&
      !policy->GetValue()->GetBool();
  value.Set("policyDisabled", policy_disabled);
  value.Set("canSet", !policy_disabled && shell_integration::CanSetAsDefaultBrowser());
  Respond(WithArguments(std::move(value)));
}
void AuxBrowserPreferencesFunction::DidDock(base::DictValue state) {
  Respond(WithArguments(std::move(state)));
}
}  // namespace extensions
