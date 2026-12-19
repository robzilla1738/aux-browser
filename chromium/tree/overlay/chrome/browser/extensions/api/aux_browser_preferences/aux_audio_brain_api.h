// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// Silent Audio Brain extension API for the trusted Aux agent extension.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_PREFERENCES_AUX_AUDIO_BRAIN_API_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_PREFERENCES_AUX_AUDIO_BRAIN_API_H_

#include "chrome/browser/extensions/api/aux_common/aux_api.h"

namespace extensions {

class AuxBrowserPreferencesStartAudioBrainFunction final : public AuxFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.startAudioBrain",
                             AUXBROWSERPREFERENCES_STARTAUDIOBRAIN)

 protected:
  ~AuxBrowserPreferencesStartAudioBrainFunction() override = default;
  ResponseAction RunAux() override;
};

class AuxBrowserPreferencesStopAudioBrainFunction final : public AuxFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.stopAudioBrain",
                             AUXBROWSERPREFERENCES_STOPAUDIOBRAIN)

 protected:
  ~AuxBrowserPreferencesStopAudioBrainFunction() override = default;
  ResponseAction RunAux() override;
};

class AuxBrowserPreferencesPauseAudioBrainFunction final : public AuxFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.pauseAudioBrain",
                             AUXBROWSERPREFERENCES_PAUSEAUDIOBRAIN)

 protected:
  ~AuxBrowserPreferencesPauseAudioBrainFunction() override = default;
  ResponseAction RunAux() override;
};

class AuxBrowserPreferencesResumeAudioBrainFunction final : public AuxFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.resumeAudioBrain",
                             AUXBROWSERPREFERENCES_RESUMEAUDIOBRAIN)

 protected:
  ~AuxBrowserPreferencesResumeAudioBrainFunction() override = default;
  ResponseAction RunAux() override;
};

class AuxBrowserPreferencesSetAudioBrainMicFunction final : public AuxFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setAudioBrainMic",
                             AUXBROWSERPREFERENCES_SETAUDIOBRAINMIC)

 protected:
  ~AuxBrowserPreferencesSetAudioBrainMicFunction() override = default;
  ResponseAction RunAux() override;
};

class AuxBrowserPreferencesGetAudioBrainStatusFunction final
    : public AuxFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getAudioBrainStatus",
                             AUXBROWSERPREFERENCES_GETAUDIOBRAINSTATUS)

 protected:
  ~AuxBrowserPreferencesGetAudioBrainStatusFunction() override = default;
  ResponseAction RunAux() override;
};

class AuxBrowserPreferencesGetAudioBrainMeetingHintFunction final
    : public AuxFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getAudioBrainMeetingHint",
                             AUXBROWSERPREFERENCES_GETAUDIOBRAINMEETINGHINT)

 protected:
  ~AuxBrowserPreferencesGetAudioBrainMeetingHintFunction() override = default;
  ResponseAction RunAux() override;
};

class AuxBrowserPreferencesDismissAudioBrainNudgeFunction final
    : public AuxFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.dismissAudioBrainNudge",
                             AUXBROWSERPREFERENCES_DISMISSAUDIOBRAINNUDGE)

 protected:
  ~AuxBrowserPreferencesDismissAudioBrainNudgeFunction() override = default;
  ResponseAction RunAux() override;
};

class AuxBrowserPreferencesSyncAudioBrainUiStateFunction final
    : public AuxFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.syncAudioBrainUiState",
                             AUXBROWSERPREFERENCES_SYNCAUDIOBRAINUISTATE)

 protected:
  ~AuxBrowserPreferencesSyncAudioBrainUiStateFunction() override = default;
  ResponseAction RunAux() override;
};

}  // namespace extensions

#endif  // CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_PREFERENCES_AUX_AUDIO_BRAIN_API_H_
