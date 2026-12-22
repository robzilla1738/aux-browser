// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/aux_feature_commands.h"
#include "chrome/browser/ui/aux_keyboard_shortcuts.h"

#include "chrome/browser/ui/views/frame/aux_space_glyph.h"
#include "chrome/browser/ui/views/frame/aux_developer_bar.h"
#include <algorithm>
#include "base/system/sys_info.h"
#include "base/strings/escape.h"
#include "chrome/browser/platform_util.h"
#include "components/version_info/version_info.h"
#include <limits>
#include <map>
#include "base/strings/string_number_conversions.h"
#include <optional>
#include <utility>
#include "base/functional/bind.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/task/sequenced_task_runner.h"
#include "base/functional/callback_helpers.h"
#include "base/strings/utf_string_conversions.h"
#include "base/uuid.h"
#include "chrome/app/chrome_command_ids.h"
#include "chrome/grit/generated_resources.h"
#include "ui/base/l10n/l10n_util.h"
#include "chrome/browser/aux/aux_audio_brain.h"
#include "chrome/browser/aux/aux_dark_pages.h"
#include "chrome/browser/aux/aux_experiments.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "chrome/browser/extensions/api/aux_adblock/filter_service.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/aux_feature_lifecycle.h"
#include "chrome/browser/ui/aux_developer_commands.h"
#include "chrome/browser/ui/aux_media_commands.h"
#include "chrome/browser/ui/aux_preview/aux_ghost.h"
#include "chrome/browser/ui/aux_preview/aux_preview_controller.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/vertical_tab_strip_state_controller.h"
#include "chrome/browser/ui/toasts/api/toast_id.h"
#include "chrome/browser/ui/toasts/toast_controller.h"
#include "chrome/browser/ui/toasts/toast_service.h"
#include "chrome/browser/ui/views/frame/aux_capture.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "chrome/browser/ui/views/frame/aux_organization_ui_commands.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_body.h"
#include "chrome/browser/ui/views/frame/aux_space_menu.h"
#include "chrome/browser/ui/views/frame/aux_strip_organization.h"
#include "chrome/browser/ui/views/frame/aux_emoji_picker.h"
#include "chrome/browser/ui/views/frame/aux_live_folders.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_toast.h"
#include "chrome/browser/ui/views/frame/aux_split_commands.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h"
#include "chrome/browser/ui/views/frame/aux_vertical_sidebar_profile_button.h"
#include "components/constrained_window/constrained_window_views.h"
#include "components/prefs/pref_service.h"
#include "components/tabs/public/tab_interface.h"
#include "components/url_formatter/url_formatter.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/reload_type.h"
#include "content/public/browser/render_frame_host.h"
#include "ui/views/controls/webview/webview.h"
#include "ui/base/models/dialog_model.h"
#include "ui/views/widget/widget.h"
#include "content/public/browser/web_contents.h"
#if BUILDFLAG(IS_MAC)
namespace extensions {
std::string ReadAuxProductVersion();
}
#endif
namespace aux {
namespace {
namespace org = organization;
org::OrganizationService* Model(BrowserWindowInterface& browser) {
  auto* owner = org::OrganizationProfileServiceFactory::GetForProfileIfExists(browser.GetProfile());
  auto* model = owner ? owner->model() : nullptr;
  // A save in flight doesn't stop a command: what it reads is the saved
  // state, and its own write waits for that save (RunOrganizationCommands).
  return model && !model->blocked() ? model : nullptr;
}
void Error(base::WeakPtr<BrowserWindowInterface> browser, std::u16string reason) {
  if (!browser || reason.empty()) return;
  auto* view = BrowserView::GetBrowserViewForBrowser(browser.get());
  if (!view || !view->GetWidget()) return;
  auto dialog = ui::DialogModel::Builder().SetTitle(l10n_util::GetStringUTF16(IDS_AUX_ACTION_FAILED_TITLE))
      .AddParagraph(ui::DialogModelLabel(std::move(reason))).AddOkButton(base::DoNothing()).Build();
  constrained_window::ShowBrowserModal(std::move(dialog), view->GetWidget()->GetNativeWindow());
}
bool TogglePref(BrowserWindowInterface& browser, const char* name) {
  auto* prefs = browser.GetProfile()->GetPrefs();
  const auto* pref = prefs->FindPreference(name);
  if (!pref || !pref->IsUserModifiable()) return false;
  prefs->SetBoolean(name, !prefs->GetBoolean(name));
  return true;
}
// The sidebar's body while it shows the Space's list, for folders made in place.
AuxSidebarBody* SidebarBody(BrowserWindowInterface& browser) {
  auto* view = BrowserView::GetBrowserViewForBrowser(&browser);
  auto* region = view ? view->vertical_tab_strip_region_view() : nullptr;
  auto* body = region && region->GetVisible() ? region->GetAuxSidebarBody() : nullptr;
  return body && body->ShowsSpaceContent() ? body : nullptr;
}
// Create and name a folder in the active Space. Use the bookmark dialog when the sidebar is hidden.
bool NewAuxFolder(BrowserWindowInterface& browser, bool with_selected_tab) {
  auto* contents = with_selected_tab ? browser.GetTabStripModel()->GetActiveWebContents() : nullptr;
  const GURL url = contents ? contents->GetLastCommittedURL() : GURL();
  const std::u16string title = contents ? contents->GetTitle() : std::u16string();
  if (auto* body = SidebarBody(browser)) {
    body->NewFolder(url, title);
    return true;
  }
  // The same folder wherever the sidebar is unavailable: one of the Space's
  // bookmarks, which the strip shows as a tab group (aux_strip_organization.h),
  // the tab in front joining it when asked. A collapsed sidebar, Minimal UI and
  // the Library are presentation states, not a reason to make a legacy Tabs
  // folder.
  return NewSpaceBookmarkFolder(
      browser, with_selected_tab ? browser.GetTabStripModel()->GetActiveTab() : nullptr);
}
// Every Space in every data group, in the footer's order.
std::vector<org::DirectorySpace> OrderedSpaces(BrowserWindowInterface&) {
  return org::ReadSpaceDirectory();
}
// Where this window is in that list, if it's there.
std::optional<size_t> CurrentSpaceIndex(BrowserWindowInterface& browser) {
  auto* controller = AuxOrganizationWindowController::FromBrowser(&browser);
  if (!controller) return std::nullopt;
  const auto group = org::GroupOf(browser.GetProfile()->GetOriginalProfile()->GetPath());
  const auto spaces = OrderedSpaces(browser);
  for (size_t i = 0; i < spaces.size(); ++i)
    if (spaces[i].group == group && spaces[i].id == controller->ActiveSpaceId()) return i;
  return std::nullopt;
}
// The active tab's page and its paused-site key, when ad blocking can apply.
struct ActiveSite {
  raw_ptr<content::WebContents> contents = nullptr;
  std::string site;
};
ActiveSite GetActiveSite(BrowserWindowInterface& browser) {
  auto* strip = browser.GetTabStripModel();
  auto* contents = strip ? strip->GetActiveWebContents() : nullptr;
  if (!contents) return {};
  const auto site = aux_adblock::FilterService::SiteOf(
      contents->GetPrimaryMainFrame()->GetLastCommittedURL());
  return site.empty() ? ActiveSite() : ActiveSite{contents, site};
}
// Shows `message`, which nothing takes back, for a few seconds: in the
// sidebar's own toast, or Chromium's toast `id` with tabs across the top or the
// sidebar out of sight.
void ShowPassingNote(BrowserWindowInterface& browser, const std::u16string& message,
                     ToastId id) {
  auto* view = BrowserView::GetBrowserViewForBrowser(&browser);
  const auto* layout = tabs::VerticalTabStripStateController::From(&browser);
  auto* region = view && layout && layout->ShouldDisplayVerticalTabs()
                     ? view->vertical_tab_strip_region_view()
                     : nullptr;
  if (auto* toast = region ? region->aux_toast() : nullptr; toast && toast->CanShow()) {
    toast->ShowPassing(message);
    return;
  }
  auto* service = ToastService::From(&browser);
  auto* controller = service ? service->toast_controller() : nullptr;
  if (!controller) return;
  ToastParams params(id);
  params.body_string_override = message;
  controller->MaybeShowToast(std::move(params));
}
// Says what the shield just did, as the site panel closes and the page reloads
// with nothing else to tell blocking stopped from blocking back.
void NoteSiteBlocking(BrowserWindowInterface& browser, const std::string& site, bool paused) {
  ShowPassingNote(browser,
                  l10n_util::GetStringFUTF16(
                      paused ? IDS_AUX_SITE_BLOCKING_PAUSED : IDS_AUX_SITE_BLOCKING_RESUMED,
                      url_formatter::IDNToUnicode(site)),
                  ToastId::kAuxSiteBlocking);
}
// A Space's menu title and macOS symbol: a glyph icon is the item's image, an
// emoji leads its name.
std::pair<std::u16string, std::string> MenuLabel(const std::string& icon, std::u16string label) {
  if (const SpaceGlyph* glyph = SpaceGlyphOf(icon)) return {std::move(label), glyph->symbol};
  if (IsAuxPlaceholderSpaceIcon(icon)) return {std::move(label), std::string()};
  return {base::UTF8ToUTF16(icon) + u"  " + label, std::string()};
}
// The window whose selected tab Tab › Move to Space moves, when it can.
AuxOrganizationWindowController* MoveSource(BrowserWindowInterface* browser) {
  if (!browser || browser->GetType() != BrowserWindowInterface::TYPE_NORMAL ||
      !IsAuxLocalProfileAdmitted(browser->GetProfile()) || !Model(*browser)) return nullptr;
  auto* controller = AuxOrganizationWindowController::FromBrowser(browser);
  return controller && controller->ready() && !controller->SelectedLogicalTabId().empty()
      ? controller : nullptr;
}
bool CycleSpace(BrowserWindowInterface& browser, int direction) {
  const auto spaces = OrderedSpaces(browser);
  const auto current = CurrentSpaceIndex(browser);
  if (spaces.size() < 2 || !current) return false;
  const size_t count = spaces.size();
  const auto& next = spaces[(*current + (direction > 0 ? 1 : count - 1)) % count];
  OpenSpace(browser, next.group, next.id);
  return true;
}
}  // namespace
std::vector<std::u16string> DisambiguateSpaceMenuNames(
    const std::vector<std::string>& names) {
  std::map<std::string, int> counts;
  for (const auto& name : names) {
    ++counts[name];
  }

  // Reserve the actual names too, since a person can name a Space “Work (1)”.
  std::map<std::string, int> ordinals;
  std::vector<std::u16string> labels;
  labels.reserve(names.size());
  for (const auto& name : names) {
    std::string label = name;
    if (counts[name] > 1) {
      int& ordinal = ordinals[name];
      do {
        label = name + " (" + base::NumberToString(++ordinal) + ")";
      } while (counts.contains(label));
    }
    labels.push_back(base::UTF8ToUTF16(label));
  }
  return labels;
}

std::vector<AuxSpaceMenuEntry> GetAuxSpaceMenuEntries(BrowserWindowInterface* browser) {
  std::vector<AuxSpaceMenuEntry> entries;
  auto* controller = browser ? AuxOrganizationWindowController::FromBrowser(browser) : nullptr;
  if (!controller || !controller->ready()) return entries;
  const auto current = CurrentSpaceIndex(*browser);
  const auto spaces = OrderedSpaces(*browser);
  std::vector<std::string> names;
  names.reserve(spaces.size());
  for (const auto& space : spaces) {
    names.push_back(space.name);
  }
  auto labels = DisambiguateSpaceMenuNames(names);
  for (size_t i = 0; i < spaces.size(); ++i) {
    auto [name, symbol] = MenuLabel(spaces[i].icon, std::move(labels[i]));
    entries.push_back({std::move(name), std::move(symbol), current == i});
  }
  return entries;
}
std::vector<AuxMoveToSpaceEntry> GetAuxMoveToSpaceEntries(BrowserWindowInterface* browser) {
  std::vector<AuxMoveToSpaceEntry> entries;
  auto* controller = MoveSource(browser);
  if (!controller) return entries;
  for (auto& target : GetSpaceMoveTargets(*browser, controller->SelectedLogicalTabId())) {
    auto [name, symbol] = MenuLabel(target.space.icon, std::move(target.label));
    entries.push_back({std::move(name), std::move(symbol), std::move(target.space.group),
                       std::move(target.space.id)});
  }
  return entries;
}
bool MoveAuxSelectedTabToSpace(BrowserWindowInterface* browser,
                               const std::string& group,
                               const std::string& id) {
  auto* controller = MoveSource(browser);
  if (!controller) return false;
  const std::string tab = controller->SelectedLogicalTabId();
  for (auto& target : GetSpaceMoveTargets(*browser, tab)) {
    if (target.space.group != group || target.space.id != id) continue;
    MoveOrganizationEntriesToSpace(browser->GetWeakPtr(), {tab}, std::move(target.space));
    return true;
  }
  return false;
}
// IDC_AUX_SHOW_CHATS sits inside the range but is a browser command.
void NoteOpenedInBackground(BrowserWindowInterface& browser) {
  // A background link belongs to the originating page, even with the
  // sidebar open. Leave its undo toast in place.
  auto* service = ToastService::From(&browser);
  if (auto* controller = service ? service->toast_controller() : nullptr)
    controller->MaybeShowToast(ToastParams(ToastId::kAuxOpenedInBackground));
}

bool IsAuxFeatureCommand(int command) {
  return (command >= kAuxFeatureCommandFirst && command <= kAuxToggleSiteAdblock && command != IDC_AUX_SHOW_CHATS) ||
         command == kAuxPopOutElement || command == kAuxSplitWithGhost ||
         command == kAuxToggleAudioBrain || command == kAuxAskAudioBrain ||
         command == kAuxMarkAudioBrainMoment ||
         IsAuxDeveloperAction(command);
}
bool IsAuxSiteAdblockPaused(BrowserWindowInterface* browser) {
  if (!browser) return false;
  const auto active = GetActiveSite(*browser);
  return active.contents && aux_adblock::FilterService::Get(browser->GetProfile())->Paused(
      active.contents->GetPrimaryMainFrame()->GetLastCommittedURL());
}
namespace {
// Every menu item asks whether it is enabled on each key press, and admission
// reads the profile's folders on disk. One pass over the menus, within one task,
// shares an answer. Running a command always asks again.
bool ProfileAdmittedForMenus(Profile* profile) {
  if (!profile) return false;
  struct Answer {
    base::WeakPtr<Profile> profile;
    bool admitted = false;
  };
  static base::NoDestructor<std::optional<Answer>> answer;
  if (!*answer || (*answer)->profile.get() != profile) {
    if (!*answer) {
      base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
          FROM_HERE, base::BindOnce([] { answer->reset(); }));
    }
    *answer = Answer{profile->GetWeakPtr(), IsAuxLocalProfileAdmitted(profile)};
  }
  return (*answer)->admitted;
}

bool CommandEnabled(BrowserWindowInterface* browser, int command, bool (*admitted)(Profile*)) {
  const bool audio_brain_command =
      command == kAuxToggleAudioBrain || command == kAuxAskAudioBrain ||
      command == kAuxMarkAudioBrainMoment;
  if (!IsAuxFeatureCommand(command) || !browser ||
      !admitted(browser->GetProfile())) return false;
  if (browser->GetType() != BrowserWindowInterface::TYPE_NORMAL &&
      !(audio_brain_command && preview::GetKind(browser).has_value())) {
    return false;
  }
  auto* strip = browser->GetTabStripModel();
  if (!strip || strip->closing_all()) return false;
  auto* active = strip->GetActiveTab();
  auto* pane = active ? active->GetContents() : nullptr;
  auto* controller = AuxOrganizationWindowController::FromBrowser(browser);
  auto* model = Model(*browser);
  if (command == kAuxToggleMinimalUi || command == kAuxToggleSidebarNavigation) {
    const auto* pref = browser->GetProfile()->GetPrefs()->FindPreference(
        command == kAuxToggleMinimalUi ? "aux.minimal_ui_enabled" : "aux.sidebar_navigation_enabled");
    return pref && pref->IsUserModifiable();
  }
  if (command >= kAuxNewSpace && command <= kAuxUnloadTab) {
    if (!model || !controller || !controller->ready()) return false;
    // Every Space walks, isolated ones too, as the swipe and the footer do.
    if (command == kAuxNextSpace || command == kAuxPreviousSpace) return OrderedSpaces(*browser).size() > 1;
    if (command == kAuxNewSpace || command == kAuxNewFolder) return BrowserView::GetBrowserViewForBrowser(browser) != nullptr;
    const auto id = controller->SelectedLogicalTabId();
    const auto found = model->snapshot().entries.find(id);
    if (found == model->snapshot().entries.end() || found->second.archived ||
        found->second.kind != org::EntryKind::kTab) return false;
    // Retention protects against archive, not explicit unpin or unload.
    // Metadata moves never close or navigate a page. Unload performs its
    // actual beforeunload/actor/split/download checks in the controller.
    if (command == kAuxPinCurrentTab) return true;
    if (command == kAuxKeepTabInSpace) return !org::IsPin(found->second);
    if (command == kAuxUnloadTab) return true;
    return !controller->IsLogicalEntryProtected(id);
  }
  if (command >= kAuxNextPane && command <= kAuxRemoveSplit) {
    if (!active) return false;
    if (active->GetSplit()) return true;
    if (command != kAuxSplitPaneSideBySide && command != kAuxSplitPaneStacked) return false;
    return CanSplitActiveTab(*browser);
  }
  if (command == kAuxSplitWithGhost) {
    return preview::CanSplitWithGhost(browser, active);
  }
  if (command == kAuxQuickWindow) return preview::CanOpenQuick(browser);
  if (command == kAuxDevFramed || command == kAuxDevVisible ||
      command == kAuxDevFull)
    return CanStartAuxCapture(browser);
  if (IsAuxDeveloperAction(command))
    return pane && pane->GetLastCommittedURL().SchemeIsHTTPOrHTTPS();
  if (command == kAuxTakeScreenshot) return CanStartAuxCapture(browser);
  if (command == kAuxPopOutElement)
    return CanStartAuxCapture(browser) &&
           experiments::IsOn(browser->GetProfile(), experiments::Experiment::kPopOutSmartCopy);
  if (command == kAuxPictureInPicture) return pane && GetAuxVideoPictureInPictureState(pane).FindBool("available").value_or(false);
  if (command == kAuxToggleDeveloperMode) return GetAuxDeveloperSettings(browser->GetProfile()).FindBool("canChange").value_or(false);
  if (command == kAuxEditSpaceTheme) return controller && controller->ready() && !controller->ActiveSpaceId().empty();
  if (command == kAuxNewLiveFolder)
    return BrowserView::GetBrowserViewForBrowser(browser) != nullptr &&
           experiments::IsOn(browser->GetProfile(), experiments::Experiment::kLiveFolders);
  if (command >= kAuxSwitchToSpaceFirst && command <= kAuxSwitchToSpaceLast) {
    if (!controller || !controller->ready()) return false;
    const auto spaces = OrderedSpaces(*browser);
    if (const auto target = GetSpaceShortcutTarget(browser->GetProfile(), command))
      return std::ranges::any_of(spaces, [&](const auto& space) {
        return space.group == target->group && space.id == target->id;
      });
    return spaces.size() > static_cast<size_t>(command - kAuxSwitchToSpaceFirst);
  }
  if (command == kAuxToggleSiteAdblock) {
    auto* service = aux_adblock::FilterService::Get(browser->GetProfile());
    return service->loaded() && service->enabled() && GetActiveSite(*browser).contents != nullptr;
  }
  if (command == kAuxToggleSiteDarkPage) return dark_pages::CanToggle(pane);
  if (command == kAuxToggleAudioBrain || command == kAuxAskAudioBrain ||
      command == kAuxMarkAudioBrainMoment) {
    return pane != nullptr && !browser->GetProfile()->IsOffTheRecord();
  }
  return command == kAuxShowKeyboardShortcuts || command == kAuxSendBetaFeedback;
}
}  // namespace

bool IsAuxFeatureCommandEnabled(BrowserWindowInterface* browser, int command) {
  return CommandEnabled(browser, command, &ProfileAdmittedForMenus);
}
bool CreateAuxFolderWithSelectedTab(BrowserWindowInterface* browser) {
  return browser && AuxOrganizationWindowController::FromBrowser(browser) &&
         NewAuxFolder(*browser, true);
}
bool ExecuteAuxFeatureCommand(BrowserWindowInterface* browser, int command) {
  if (!CommandEnabled(browser, command, &IsAuxLocalProfileAdmitted)) return false;
  auto* strip = browser->GetTabStripModel();
  auto* controller = AuxOrganizationWindowController::FromBrowser(browser);
  const auto weak = browser->GetWeakPtr();
  if (command == kAuxToggleSidebarNavigation) return TogglePref(*browser, "aux.sidebar_navigation_enabled");
  if (command == kAuxToggleMinimalUi) {
    if (!TogglePref(*browser, "aux.minimal_ui_enabled")) return false;
    // Minimal is one switch for the whole frame: the sidebar hides with it
    // (hover the edge to reveal) and comes back when it ends.
    if (auto* vertical = tabs::VerticalTabStripStateController::From(browser))
      vertical->RequestCollapse(browser->GetProfile()->GetPrefs()->GetBoolean("aux.minimal_ui_enabled"));
    return true;
  }
  // New Space opens the same sidebar panel as the footer's +.
  if (command == kAuxNewSpace) { ShowAuxSpaceCreation(*browser); return true; }
  if (command == kAuxNewFolder) return NewAuxFolder(*browser, false);
  if (command == kAuxNextSpace || command == kAuxPreviousSpace) return CycleSpace(*browser, command == kAuxNextSpace ? 1 : -1);
  if (command >= kAuxPinCurrentTab && command <= kAuxUnloadTab) {
    const auto id = controller->SelectedLogicalTabId();
    if (command == kAuxCloseTabEverywhere || command == kAuxUnloadTab) {
      auto done = base::BindOnce([](base::WeakPtr<BrowserWindowInterface> browser, bool ok) {
        if (!ok) Error(browser, l10n_util::GetStringUTF16(IDS_AUX_TAB_BUSY_TRY_AGAIN));
      }, weak);
      if (command == kAuxCloseTabEverywhere) controller->ArchiveLogicalEntry(id, std::move(done));
      else controller->UnloadLogicalTab(id, std::move(done));
      return true;
    }
    auto* model = Model(*browser);
    if (!model) return false;
    const auto found = model->snapshot().entries.find(id);
    if (found == model->snapshot().entries.end()) return false;
    org::Command operation; operation.id = id;
    if (command == kAuxKeepTabInSpace) { operation.action = org::Action::kSetKeepInSpace; operation.value = !found->second.keep_in_space; }
    else { operation.action = org::Action::kMoveEntry;
      operation.space_id = org::IsPin(found->second) ? controller->ActiveSpaceId()
                                                     : org::PinScope(controller->ActiveSpaceId());
      operation.index = std::numeric_limits<uint64_t>::max(); }
    // Waits out a save already in flight instead of doing nothing.
    std::vector<org::Command> operations;
    operations.push_back(std::move(operation));
    RunOrganizationCommands(weak, std::move(operations), base::BindOnce(
        [](base::WeakPtr<BrowserWindowInterface> browser, org::CommitResult result) {
          if (result.error != org::Error::kNone)
            Error(browser, OrganizationErrorMessage(result.error));
        }, weak));
    return true;
  }
  if (command == kAuxNextPane || command == kAuxPreviousPane) return CycleNativeSplitPane(*browser, command == kAuxNextPane ? 1 : -1);
  if (command == kAuxSplitPaneSideBySide || command == kAuxSplitPaneStacked) {
    const auto axis = command == kAuxSplitPaneSideBySide ? split_tabs::SplitPaneTree::Axis::kHorizontal : split_tabs::SplitPaneTree::Axis::kVertical;
    if (strip->GetActiveTab()->GetSplit()) return SetNativeSplitOrientation(*browser, axis);
    return SplitActiveTab(*browser, axis);
  }
  if (command == kAuxRemoveSplit) { strip->RemoveSplit(*strip->GetActiveTab()->GetSplit()); return true; }
  if (command == kAuxSplitWithGhost) {
    return preview::OpenSplitWithGhost(browser, strip->GetActiveTab(), GURL(), nullptr) != nullptr;
  }
  if (command == kAuxQuickWindow) return preview::OpenQuick(browser, GURL()).browser != nullptr;
  if (IsAuxDeveloperAction(command)) {
    RunDeveloperAction(*strip->GetActiveWebContents(), command);
    return true;
  }
  if (command == kAuxTakeScreenshot) return ToggleAuxCapture(browser);
  if (command == kAuxPopOutElement) return ToggleAuxPopOut(browser);
  if (command == kAuxPictureInPicture) return ToggleAuxVideoPictureInPicture(strip->GetActiveWebContents()).FindBool("success").value_or(false);
  if (command == kAuxToggleDeveloperMode) {
    const auto state = GetAuxDeveloperSettings(browser->GetProfile());
    return SetAuxDeveloperMode(browser->GetProfile(), !state.FindBool("developerMode").value_or(false)).FindBool("success").value_or(false);
  }
  if (command >= kAuxSwitchToSpaceFirst && command <= kAuxSwitchToSpaceLast) {
    const auto spaces = OrderedSpaces(*browser);
    if (const auto target = GetSpaceShortcutTarget(browser->GetProfile(), command)) {
      if (!std::ranges::any_of(spaces, [&](const auto& space) {
            return space.group == target->group && space.id == target->id;
          })) return false;
      OpenSpace(*browser, target->group, target->id);
      return true;
    }
    const size_t index = static_cast<size_t>(command - kAuxSwitchToSpaceFirst);
    if (index >= spaces.size()) return false;
    OpenSpace(*browser, spaces[index].group, spaces[index].id);
    return true;
  }
  if (command == kAuxToggleSiteAdblock) {
    const auto active = GetActiveSite(*browser);
    auto* service = aux_adblock::FilterService::Get(browser->GetProfile());
    service->SetPaused(active.site, !IsAuxSiteAdblockPaused(browser));
    // Blocked requests and hidden elements only come back on a fresh load.
    active.contents->GetController().Reload(content::ReloadType::NORMAL, true);
    NoteSiteBlocking(*browser, active.site, IsAuxSiteAdblockPaused(browser));
    return true;
  }
  if (command == kAuxToggleSiteDarkPage) {
    dark_pages::Toggle(*strip->GetActiveWebContents());
    return true;
  }
  if (command == kAuxToggleAudioBrain) {
    audio_brain::DispatchUiAction(strip->GetActiveWebContents(), "toggle");
    return true;
  }
  if (command == kAuxAskAudioBrain) {
    audio_brain::DispatchUiAction(strip->GetActiveWebContents(), "ask-aux");
    return true;
  }
  if (command == kAuxMarkAudioBrainMoment) {
    audio_brain::DispatchUiAction(strip->GetActiveWebContents(), "mark-moment");
    return true;
  }
  if (command == kAuxSendBetaFeedback) {
    std::string version(version_info::GetVersionNumber());
#if BUILDFLAG(IS_MAC)
    if (auto product = extensions::ReadAuxProductVersion(); !product.empty())
      version = std::move(product);
#endif
    const std::string body = "Aux version: " + version +
        "\nmacOS: " + base::SysInfo::OperatingSystemVersion() +
        "\n\nWhat happened?\n\nWhat did you expect?\n";
    platform_util::OpenExternal(GURL(
        "mailto:hello@withaux.com?subject=Aux%20beta%20feedback&body=" +
        base::EscapeQueryParamValue(body, false)));
    return true;
  }
  if (command == kAuxShowKeyboardShortcuts) {
    OpenAccountRoute(*browser, "/settings/appearance");
    return true;
  }
  if (command == kAuxNewLiveFolder) {
    // Settings' New dialog, for this Space, with the page in front as its
    // address when it is a web page: the dialog finds the page's feed.
    const auto* active = strip->GetActiveWebContents();
    OpenAccountRoute(*browser, AuxLiveFolders::NewRoute(
                                   controller ? controller->ActiveSpaceId() : std::string(),
                                   active ? active->GetLastCommittedURL() : GURL()));
    return true;
  }
  if (command == kAuxEditSpaceTheme) {
    // Edit the active Space with the built-in theme picker.
    auto* view = BrowserView::GetBrowserViewForBrowser(browser);
    auto* window = AuxOrganizationWindowController::FromBrowser(browser);
    if (!view || !window || window->ActiveSpaceId().empty()) return false;
    // The sidebar's footer button while the sidebar shows; with tabs across the
    // top the sidebar is still built but hidden, and a picker anchored to it
    // has nowhere to open.
    views::View* anchor = view->ShouldDrawVerticalTabStrip() && view->vertical_tab_strip_region_view()
        ? view->vertical_tab_strip_region_view()->GetAuxSidebarProfileButton() : nullptr;
    EditAuxSpaceTheme(*browser, anchor ? *anchor : *view->GetActiveContentsWebView(), window->ActiveSpaceId());
    return true;
  }
  return false;
}
}  // namespace aux
