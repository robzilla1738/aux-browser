// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_preferences/aux_audio_brain_api.h"

#include <optional>
#include <string>
#include <utility>

#include "base/values.h"
#include "chrome/browser/aux/aux_audio_brain.h"
#include "chrome/browser/extensions/extension_tab_util.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/aux_feature_lifecycle.h"
#include "chrome/browser/ui/aux_preview/aux_preview_controller.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/global_browser_collection.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/web_contents.h"
#include "extensions/browser/extension_util.h"
#include "extensions/common/extension.h"

namespace extensions {
namespace {

constexpr char kUntrustedError[] =
    "The agent extension in an admitted non-incognito profile is required";

bool IsAllowedCaller(const Extension* extension, Profile* profile) {
  return util::IsTrustedAuxAgentExtension(extension) && profile &&
         !profile->IsOffTheRecord() && IsAuxLocalProfileAdmitted(profile);
}

const base::DictValue* OptionalDictArg(const base::ListValue& args) {
  if (args.empty() || args[0].is_none()) {
    return nullptr;
  }
  return args[0].GetIfDict();
}

content::WebContents* ResolveTargetTab(Profile* profile,
                                       const base::DictValue* options) {
  if (!profile || profile->IsOffTheRecord()) {
    return nullptr;
  }
  if (options) {
    if (const std::optional<int> tab_id = options->FindInt("tabId")) {
      content::WebContents* contents = nullptr;
      if (!ExtensionTabUtil::GetTabById(*tab_id, profile,
                                        /*include_incognito=*/false,
                                        &contents) ||
          !contents || aux::ghost::IsGhost(contents)) {
        return nullptr;
      }
      return contents;
    }
  }
  auto* collection = GlobalBrowserCollection::GetInstance();
  if (!collection) {
    return nullptr;
  }
  auto pick_active = [](BrowserWindowInterface* browser) -> content::WebContents* {
    if (!browser || (browser->GetType() != BrowserWindowInterface::TYPE_NORMAL &&
                     !aux::preview::GetKind(browser).has_value())) {
      return nullptr;
    }
    auto* strip = browser->GetTabStripModel();
    auto* contents = strip ? strip->GetActiveWebContents() : nullptr;
    return (contents && !aux::ghost::IsGhost(contents)) ? contents : nullptr;
  };
  if (auto* active = collection->GetActiveBrowser();
      active && active->GetProfile() == profile) {
    if (auto* contents = pick_active(active)) {
      return contents;
    }
  }
  content::WebContents* found = nullptr;
  collection->ForEach([&](BrowserWindowInterface* browser) {
    if (browser && browser->GetProfile() == profile) {
      if (auto* contents = pick_active(browser)) {
        found = contents;
        return false;
      }
    }
    return true;
  });
  return found;
}

}  // namespace

ExtensionFunction::ResponseAction
AuxBrowserPreferencesStartAudioBrainFunction::RunAux() {
  if (!IsAllowedCaller(extension(), profile())) {
    return RespondNow(Error(kUntrustedError));
  }
  const base::DictValue* options = OptionalDictArg(args());
  content::WebContents* contents = ResolveTargetTab(profile(), options);
  if (!contents) {
    return RespondNow(Error("No eligible tab found for Audio Brain."));
  }
  aux::audio_brain::StartOptions start;
  if (options) {
    start.include_mic = options->FindBool("includeMic").value_or(false);
    start.open_panel = options->FindBool("openPanel").value_or(true);
    if (const auto* lang = options->FindString("language")) {
      start.language = *lang;
    }
    if (const auto* stt_mode = options->FindString("sttMode")) {
      start.stt_mode = aux::audio_brain::ParseSttMode(*stt_mode);
    }
  }
  return RespondNow(
      WithArguments(aux::audio_brain::StartSession(contents, start)));
}

ExtensionFunction::ResponseAction
AuxBrowserPreferencesStopAudioBrainFunction::RunAux() {
  if (!IsAllowedCaller(extension(), profile())) {
    return RespondNow(Error(kUntrustedError));
  }
  const base::DictValue* options = OptionalDictArg(args());
  content::WebContents* contents = ResolveTargetTab(profile(), options);
  if (!contents) {
    return RespondNow(Error("No eligible tab found for Audio Brain."));
  }
  return RespondNow(WithArguments(aux::audio_brain::StopSession(contents)));
}

ExtensionFunction::ResponseAction
AuxBrowserPreferencesPauseAudioBrainFunction::RunAux() {
  if (!IsAllowedCaller(extension(), profile())) {
    return RespondNow(Error(kUntrustedError));
  }
  const base::DictValue* options = OptionalDictArg(args());
  content::WebContents* contents = ResolveTargetTab(profile(), options);
  if (!contents) {
    return RespondNow(Error("No eligible tab found for Audio Brain."));
  }
  return RespondNow(WithArguments(aux::audio_brain::PauseSession(contents)));
}

ExtensionFunction::ResponseAction
AuxBrowserPreferencesResumeAudioBrainFunction::RunAux() {
  if (!IsAllowedCaller(extension(), profile())) {
    return RespondNow(Error(kUntrustedError));
  }
  const base::DictValue* options = OptionalDictArg(args());
  content::WebContents* contents = ResolveTargetTab(profile(), options);
  if (!contents) {
    return RespondNow(Error("No eligible tab found for Audio Brain."));
  }
  return RespondNow(WithArguments(aux::audio_brain::ResumeSession(contents)));
}

ExtensionFunction::ResponseAction
AuxBrowserPreferencesSetAudioBrainMicFunction::RunAux() {
  if (!IsAllowedCaller(extension(), profile())) {
    return RespondNow(Error(kUntrustedError));
  }
  const base::DictValue* options = OptionalDictArg(args());
  if (!options || !options->FindBool("enabled").has_value()) {
    return RespondNow(Error("An options object with boolean enabled is required."));
  }
  content::WebContents* contents = ResolveTargetTab(profile(), options);
  if (!contents) {
    return RespondNow(Error("No eligible tab found for Audio Brain."));
  }
  return RespondNow(WithArguments(aux::audio_brain::SetSessionMic(
      contents, *options->FindBool("enabled"))));
}

ExtensionFunction::ResponseAction
AuxBrowserPreferencesGetAudioBrainStatusFunction::RunAux() {
  if (!IsAllowedCaller(extension(), profile())) {
    return RespondNow(Error(kUntrustedError));
  }
  const base::DictValue* options = OptionalDictArg(args());
  std::optional<int> tab_id =
      options ? options->FindInt("tabId") : std::nullopt;
  return RespondNow(
      WithArguments(aux::audio_brain::GetStatus(profile(), tab_id)));
}

ExtensionFunction::ResponseAction
AuxBrowserPreferencesGetAudioBrainMeetingHintFunction::RunAux() {
  if (!IsAllowedCaller(extension(), profile())) {
    return RespondNow(Error(kUntrustedError));
  }
  const base::DictValue* options = OptionalDictArg(args());
  content::WebContents* contents = ResolveTargetTab(profile(), options);
  return RespondNow(WithArguments(aux::audio_brain::GetMeetingHint(contents)));
}

ExtensionFunction::ResponseAction
AuxBrowserPreferencesDismissAudioBrainNudgeFunction::RunAux() {
  if (!IsAllowedCaller(extension(), profile())) {
    return RespondNow(Error(kUntrustedError));
  }
  const base::DictValue* options = OptionalDictArg(args());
  content::WebContents* contents = ResolveTargetTab(profile(), options);
  const bool suppress_site =
      options && options->FindBool("suppressSite").value_or(false);
  if (contents) {
    aux::audio_brain::DismissNudge(contents, suppress_site);
  }
  return RespondNow(WithArguments(base::DictValue().Set("success", true)));
}

ExtensionFunction::ResponseAction
AuxBrowserPreferencesSyncAudioBrainUiStateFunction::RunAux() {
  if (!IsAllowedCaller(extension(), profile())) {
    return RespondNow(Error(kUntrustedError));
  }
  const base::DictValue* state = OptionalDictArg(args());
  if (!state || !state->FindInt("tabId").has_value() ||
      !state->FindString("status")) {
    return RespondNow(Error("tabId and status are required."));
  }
  content::WebContents* contents = ResolveTargetTab(profile(), state);
  if (!contents) {
    return RespondNow(WithArguments(base::DictValue().Set("success", false)));
  }
  std::optional<int64_t> elapsed_ms;
  if (const auto elapsed = state->FindDouble("elapsedMs")) {
    elapsed_ms = static_cast<int64_t>(*elapsed);
  }
  std::optional<std::string> title;
  if (const auto* t = state->FindString("title")) {
    title = *t;
  }
  aux::audio_brain::SyncUiState(
      contents,
      aux::audio_brain::ParseSessionStatus(*state->FindString("status")),
      elapsed_ms, state->FindBool("micEnabled"),
      state->FindInt("segmentCount"), std::move(title));
  return RespondNow(WithArguments(base::DictValue().Set("success", true)));
}

}  // namespace extensions
