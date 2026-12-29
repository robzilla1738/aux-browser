// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_PREFERENCES_AUX_BROWSER_PREFERENCES_API_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_PREFERENCES_AUX_BROWSER_PREFERENCES_API_H_
#include "base/callback_list.h"
#include "chrome/browser/extensions/api/aux_browser_preferences/aux_organization_sync_api.h"
#include "chrome/browser/extensions/api/aux_browser_preferences/aux_feature_expansion_api.h"
#include "chrome/browser/extensions/api/aux_browser_preferences/aux_developer_expansion_api.h"
#include "chrome/browser/extensions/api/aux_browser_preferences/aux_audio_brain_api.h"
#include "chrome/browser/extensions/api/aux_browser_preferences/aux_since_visit_api.h"
#include "chrome/browser/extensions/api/aux_browser_preferences/aux_web_apps_api.h"
#include "chrome/browser/extensions/api/aux_common/aux_api.h"
#include "chrome/browser/shell_integration.h"
class PrefRegistrySimple;
namespace user_prefs {
class PrefRegistrySyncable;
}
namespace extensions {
void RegisterAuxProfilePrefs(user_prefs::PrefRegistrySyncable* registry);
void RegisterAuxBrowserLocalStatePrefs(PrefRegistrySimple* registry);
class AuxBrowserPreferencesFunction : public AuxFunction {
 protected:
  ~AuxBrowserPreferencesFunction() override = default;
  ResponseAction RunAux() override;
  void OnBrowserContextShutdown() override;

 private:
  void DidLoadSearchEngines();
  base::CallbackListSubscription search_engines_loaded_subscription_;
  bool search_engines_pending_ = false;
  void DidDefaultBrowser(shell_integration::DefaultWebClientState state);
  void DidDock(base::DictValue state);
};
class AuxBrowserPreferencesGetAppIconFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getAppIcon",
                             AUXBROWSERPREFERENCES_GETAPPICON)
 protected:
  ~AuxBrowserPreferencesGetAppIconFunction() override = default;
};
class AuxBrowserPreferencesSetAppIconFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setAppIcon",
                             AUXBROWSERPREFERENCES_SETAPPICON)
 protected:
  ~AuxBrowserPreferencesSetAppIconFunction() override = default;
};
class AuxBrowserPreferencesGetDarkPagesFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getDarkPages",
                             AUXBROWSERPREFERENCES_GETDARKPAGES)
 protected:
  ~AuxBrowserPreferencesGetDarkPagesFunction() override = default;
};
class AuxBrowserPreferencesSetDarkPagesFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setDarkPages",
                             AUXBROWSERPREFERENCES_SETDARKPAGES)
 protected:
  ~AuxBrowserPreferencesSetDarkPagesFunction() override = default;
};
class AuxBrowserPreferencesGetWindowStyleFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getWindowStyle",
                             AUXBROWSERPREFERENCES_GETWINDOWSTYLE)
 protected:
  ~AuxBrowserPreferencesGetWindowStyleFunction() override = default;
};
class AuxBrowserPreferencesSetWindowStyleFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setWindowStyle",
                             AUXBROWSERPREFERENCES_SETWINDOWSTYLE)
 protected:
  ~AuxBrowserPreferencesSetWindowStyleFunction() override = default;
};
class AuxBrowserPreferencesGetWindowBackgroundVibrancyEnabledFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION(
      "auxBrowserPreferences.getWindowBackgroundVibrancyEnabled",
      AUXBROWSERPREFERENCES_GETWINDOWBACKGROUNDVIBRANCYENABLED)
 protected:
  ~AuxBrowserPreferencesGetWindowBackgroundVibrancyEnabledFunction() override =
      default;
};
class AuxBrowserPreferencesSetWindowBackgroundVibrancyEnabledFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION(
      "auxBrowserPreferences.setWindowBackgroundVibrancyEnabled",
      AUXBROWSERPREFERENCES_SETWINDOWBACKGROUNDVIBRANCYENABLED)
 protected:
  ~AuxBrowserPreferencesSetWindowBackgroundVibrancyEnabledFunction() override =
      default;
};
class AuxBrowserPreferencesGetBrowserColorSchemeFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getBrowserColorScheme",
                             AUXBROWSERPREFERENCES_GETBROWSERCOLORSCHEME)
 protected:
  ~AuxBrowserPreferencesGetBrowserColorSchemeFunction() override = default;
};
class AuxBrowserPreferencesSetBrowserColorSchemeFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setBrowserColorScheme",
                             AUXBROWSERPREFERENCES_SETBROWSERCOLORSCHEME)
 protected:
  ~AuxBrowserPreferencesSetBrowserColorSchemeFunction() override = default;
};
class AuxBrowserPreferencesGetTabStyleFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getTabStyle",
                             AUXBROWSERPREFERENCES_GETTABSTYLE)
 protected:
  ~AuxBrowserPreferencesGetTabStyleFunction() override = default;
};
class AuxBrowserPreferencesSetTabStyleFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setTabStyle",
                             AUXBROWSERPREFERENCES_SETTABSTYLE)
 protected:
  ~AuxBrowserPreferencesSetTabStyleFunction() override = default;
};
class AuxBrowserPreferencesGetVerticalTabInsertionPositionFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION(
      "auxBrowserPreferences.getVerticalTabInsertionPosition",
      AUXBROWSERPREFERENCES_GETVERTICALTABINSERTIONPOSITION)
 protected:
  ~AuxBrowserPreferencesGetVerticalTabInsertionPositionFunction() override =
      default;
};
class AuxBrowserPreferencesSetVerticalTabInsertionPositionFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION(
      "auxBrowserPreferences.setVerticalTabInsertionPosition",
      AUXBROWSERPREFERENCES_SETVERTICALTABINSERTIONPOSITION)
 protected:
  ~AuxBrowserPreferencesSetVerticalTabInsertionPositionFunction() override =
      default;
};
class AuxBrowserPreferencesGetHorizontalTabShrinkEnabledFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION(
      "auxBrowserPreferences.getHorizontalTabShrinkEnabled",
      AUXBROWSERPREFERENCES_GETHORIZONTALTABSHRINKENABLED)
 protected:
  ~AuxBrowserPreferencesGetHorizontalTabShrinkEnabledFunction() override =
      default;
};
class AuxBrowserPreferencesSetHorizontalTabShrinkEnabledFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION(
      "auxBrowserPreferences.setHorizontalTabShrinkEnabled",
      AUXBROWSERPREFERENCES_SETHORIZONTALTABSHRINKENABLED)
 protected:
  ~AuxBrowserPreferencesSetHorizontalTabShrinkEnabledFunction() override =
      default;
};
class AuxBrowserPreferencesGetTabSwitcherSortByRecentlyUsedFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION(
      "auxBrowserPreferences.getTabSwitcherSortByRecentlyUsed",
      AUXBROWSERPREFERENCES_GETTABSWITCHERSORTBYRECENTLYUSED)
 protected:
  ~AuxBrowserPreferencesGetTabSwitcherSortByRecentlyUsedFunction() override =
      default;
};
class AuxBrowserPreferencesSetTabSwitcherSortByRecentlyUsedFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION(
      "auxBrowserPreferences.setTabSwitcherSortByRecentlyUsed",
      AUXBROWSERPREFERENCES_SETTABSWITCHERSORTBYRECENTLYUSED)
 protected:
  ~AuxBrowserPreferencesSetTabSwitcherSortByRecentlyUsedFunction() override =
      default;
};
class AuxBrowserPreferencesGetDefaultZoomFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getDefaultZoom",
                             AUXBROWSERPREFERENCES_GETDEFAULTZOOM)
 protected:
  ~AuxBrowserPreferencesGetDefaultZoomFunction() override = default;
};
class AuxBrowserPreferencesSetDefaultZoomFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setDefaultZoom",
                             AUXBROWSERPREFERENCES_SETDEFAULTZOOM)
 protected:
  ~AuxBrowserPreferencesSetDefaultZoomFunction() override = default;
};
class AuxBrowserPreferencesGetLiveCaptionEnabledFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getLiveCaptionEnabled",
                             AUXBROWSERPREFERENCES_GETLIVECAPTIONENABLED)
 protected:
  ~AuxBrowserPreferencesGetLiveCaptionEnabledFunction() override = default;
};
class AuxBrowserPreferencesSetLiveCaptionEnabledFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setLiveCaptionEnabled",
                             AUXBROWSERPREFERENCES_SETLIVECAPTIONENABLED)
 protected:
  ~AuxBrowserPreferencesSetLiveCaptionEnabledFunction() override = default;
};
class AuxBrowserPreferencesGetAppPreviewsEnabledFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getAppPreviewsEnabled",
                             AUXBROWSERPREFERENCES_GETAPPPREVIEWSENABLED)
 protected:
  ~AuxBrowserPreferencesGetAppPreviewsEnabledFunction() override = default;
};
class AuxBrowserPreferencesSetAppPreviewsEnabledFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setAppPreviewsEnabled",
                             AUXBROWSERPREFERENCES_SETAPPPREVIEWSENABLED)
 protected:
  ~AuxBrowserPreferencesSetAppPreviewsEnabledFunction() override = default;
};
class AuxBrowserPreferencesGetAppPreviewCalendarsFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getAppPreviewCalendars",
                             AUXBROWSERPREFERENCES_GETAPPPREVIEWCALENDARS)
 protected:
  ~AuxBrowserPreferencesGetAppPreviewCalendarsFunction() override = default;
};
class AuxBrowserPreferencesAddAppPreviewCalendarFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.addAppPreviewCalendar",
                             AUXBROWSERPREFERENCES_ADDAPPPREVIEWCALENDAR)
 protected:
  ~AuxBrowserPreferencesAddAppPreviewCalendarFunction() override = default;
};
class AuxBrowserPreferencesRemoveAppPreviewCalendarFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.removeAppPreviewCalendar",
                             AUXBROWSERPREFERENCES_REMOVEAPPPREVIEWCALENDAR)
 protected:
  ~AuxBrowserPreferencesRemoveAppPreviewCalendarFunction() override = default;
};
class AuxBrowserPreferencesGetAppPreviewMacCalendarsFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getAppPreviewMacCalendars",
                             AUXBROWSERPREFERENCES_GETAPPPREVIEWMACCALENDARS)
 protected:
  ~AuxBrowserPreferencesGetAppPreviewMacCalendarsFunction() override = default;
};
class AuxBrowserPreferencesRequestAppPreviewCalendarAccessFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.requestAppPreviewCalendarAccess",
                             AUXBROWSERPREFERENCES_REQUESTAPPPREVIEWCALENDARACCESS)
 protected:
  ~AuxBrowserPreferencesRequestAppPreviewCalendarAccessFunction() override = default;
};
class AuxBrowserPreferencesSetAppPreviewMacCalendarOnFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setAppPreviewMacCalendarOn",
                             AUXBROWSERPREFERENCES_SETAPPPREVIEWMACCALENDARON)
 protected:
  ~AuxBrowserPreferencesSetAppPreviewMacCalendarOnFunction() override = default;
};
class AuxBrowserPreferencesOpenAppPreviewCalendarPrivacyFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.openAppPreviewCalendarPrivacy",
                             AUXBROWSERPREFERENCES_OPENAPPPREVIEWCALENDARPRIVACY)
 protected:
  ~AuxBrowserPreferencesOpenAppPreviewCalendarPrivacyFunction() override = default;
};
class AuxBrowserPreferencesGetDownloadSettingsFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getDownloadSettings",
                             AUXBROWSERPREFERENCES_GETDOWNLOADSETTINGS)
 protected:
  ~AuxBrowserPreferencesGetDownloadSettingsFunction() override = default;
};
class AuxBrowserPreferencesSetDownloadSettingsFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setDownloadSettings",
                             AUXBROWSERPREFERENCES_SETDOWNLOADSETTINGS)
 protected:
  ~AuxBrowserPreferencesSetDownloadSettingsFunction() override = default;
};
class AuxBrowserPreferencesGetAutoPipEnabledFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getAutoPipEnabled",
                             AUXBROWSERPREFERENCES_GETAUTOPIPENABLED)
 protected:
  ~AuxBrowserPreferencesGetAutoPipEnabledFunction() override = default;
};
class AuxBrowserPreferencesSetAutoPipEnabledFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setAutoPipEnabled",
                             AUXBROWSERPREFERENCES_SETAUTOPIPENABLED)
 protected:
  ~AuxBrowserPreferencesSetAutoPipEnabledFunction() override = default;
};
class AuxBrowserPreferencesGetVerticalTabsBookmarksSectionEnabledFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION(
      "auxBrowserPreferences.getVerticalTabsBookmarksSectionEnabled",
      AUXBROWSERPREFERENCES_GETVERTICALTABSBOOKMARKSSECTIONENABLED)
 protected:
  ~AuxBrowserPreferencesGetVerticalTabsBookmarksSectionEnabledFunction()
      override = default;
};
class AuxBrowserPreferencesSetVerticalTabsBookmarksSectionEnabledFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION(
      "auxBrowserPreferences.setVerticalTabsBookmarksSectionEnabled",
      AUXBROWSERPREFERENCES_SETVERTICALTABSBOOKMARKSSECTIONENABLED)
 protected:
  ~AuxBrowserPreferencesSetVerticalTabsBookmarksSectionEnabledFunction()
      override = default;
};
class AuxBrowserPreferencesGetVerticalTabsSpacesAtBottomFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION(
      "auxBrowserPreferences.getVerticalTabsSpacesAtBottom",
      AUXBROWSERPREFERENCES_GETVERTICALTABSSPACESATBOTTOM)
 protected:
  ~AuxBrowserPreferencesGetVerticalTabsSpacesAtBottomFunction() override =
      default;
};
class AuxBrowserPreferencesSetVerticalTabsSpacesAtBottomFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION(
      "auxBrowserPreferences.setVerticalTabsSpacesAtBottom",
      AUXBROWSERPREFERENCES_SETVERTICALTABSSPACESATBOTTOM)
 protected:
  ~AuxBrowserPreferencesSetVerticalTabsSpacesAtBottomFunction() override =
      default;
};
class AuxBrowserPreferencesGetExperimentGhostTabsFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getExperimentGhostTabs",
                             AUXBROWSERPREFERENCES_GETEXPERIMENTGHOSTTABS)
 protected:
  ~AuxBrowserPreferencesGetExperimentGhostTabsFunction() override = default;
};
class AuxBrowserPreferencesSetExperimentGhostTabsFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setExperimentGhostTabs",
                             AUXBROWSERPREFERENCES_SETEXPERIMENTGHOSTTABS)
 protected:
  ~AuxBrowserPreferencesSetExperimentGhostTabsFunction() override = default;
};
class AuxBrowserPreferencesGetExperimentLiveFoldersFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getExperimentLiveFolders",
                             AUXBROWSERPREFERENCES_GETEXPERIMENTLIVEFOLDERS)
 protected:
  ~AuxBrowserPreferencesGetExperimentLiveFoldersFunction() override = default;
};
class AuxBrowserPreferencesSetExperimentLiveFoldersFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setExperimentLiveFolders",
                             AUXBROWSERPREFERENCES_SETEXPERIMENTLIVEFOLDERS)
 protected:
  ~AuxBrowserPreferencesSetExperimentLiveFoldersFunction() override = default;
};
class AuxBrowserPreferencesGetExperimentSinceLastVisitFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getExperimentSinceLastVisit",
                             AUXBROWSERPREFERENCES_GETEXPERIMENTSINCELASTVISIT)
 protected:
  ~AuxBrowserPreferencesGetExperimentSinceLastVisitFunction() override = default;
};
class AuxBrowserPreferencesSetExperimentSinceLastVisitFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setExperimentSinceLastVisit",
                             AUXBROWSERPREFERENCES_SETEXPERIMENTSINCELASTVISIT)
 protected:
  ~AuxBrowserPreferencesSetExperimentSinceLastVisitFunction() override = default;
};
class AuxBrowserPreferencesGetExperimentPopOutSmartCopyFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getExperimentPopOutSmartCopy",
                             AUXBROWSERPREFERENCES_GETEXPERIMENTPOPOUTSMARTCOPY)
 protected:
  ~AuxBrowserPreferencesGetExperimentPopOutSmartCopyFunction() override = default;
};
class AuxBrowserPreferencesSetExperimentPopOutSmartCopyFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setExperimentPopOutSmartCopy",
                             AUXBROWSERPREFERENCES_SETEXPERIMENTPOPOUTSMARTCOPY)
 protected:
  ~AuxBrowserPreferencesSetExperimentPopOutSmartCopyFunction() override = default;
};
class AuxBrowserPreferencesGetScreenshotStyleFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getScreenshotStyle",
                             AUXBROWSERPREFERENCES_GETSCREENSHOTSTYLE)
 protected:
  ~AuxBrowserPreferencesGetScreenshotStyleFunction() override = default;
};
class AuxBrowserPreferencesSetScreenshotStyleFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setScreenshotStyle",
                             AUXBROWSERPREFERENCES_SETSCREENSHOTSTYLE)
 protected:
  ~AuxBrowserPreferencesSetScreenshotStyleFunction() override = default;
};
class AuxBrowserPreferencesGetKeepTasksRunningStateFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getKeepTasksRunningState",
                             AUXBROWSERPREFERENCES_GETKEEPTASKSRUNNINGSTATE)
 protected:
  ~AuxBrowserPreferencesGetKeepTasksRunningStateFunction() override = default;
};
class AuxBrowserPreferencesSetKeepTasksRunningEnabledFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setKeepTasksRunningEnabled",
                             AUXBROWSERPREFERENCES_SETKEEPTASKSRUNNINGENABLED)
 protected:
  ~AuxBrowserPreferencesSetKeepTasksRunningEnabledFunction() override = default;
};
class AuxBrowserPreferencesOpenSetupWindowFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.openSetupWindow",
                             AUXBROWSERPREFERENCES_OPENSETUPWINDOW)
 protected:
  ~AuxBrowserPreferencesOpenSetupWindowFunction() override = default;
};
class AuxBrowserPreferencesFinishSetupWindowFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.finishSetupWindow",
                             AUXBROWSERPREFERENCES_FINISHSETUPWINDOW)
 protected:
  ~AuxBrowserPreferencesFinishSetupWindowFunction() override = default;
};
class AuxBrowserPreferencesGetOnboardingCompletedFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getOnboardingCompleted",
                             AUXBROWSERPREFERENCES_GETONBOARDINGCOMPLETED)
 protected:
  ~AuxBrowserPreferencesGetOnboardingCompletedFunction() override = default;
};
class AuxBrowserPreferencesSetOnboardingCompletedFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setOnboardingCompleted",
                             AUXBROWSERPREFERENCES_SETONBOARDINGCOMPLETED)
 protected:
  ~AuxBrowserPreferencesSetOnboardingCompletedFunction() override = default;
};
class AuxBrowserPreferencesGetConfirmToQuitEnabledFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getConfirmToQuitEnabled",
                             AUXBROWSERPREFERENCES_GETCONFIRMTOQUITENABLED)
 protected:
  ~AuxBrowserPreferencesGetConfirmToQuitEnabledFunction() override = default;
};
class AuxBrowserPreferencesSetConfirmToQuitEnabledFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setConfirmToQuitEnabled",
                             AUXBROWSERPREFERENCES_SETCONFIRMTOQUITENABLED)
 protected:
  ~AuxBrowserPreferencesSetConfirmToQuitEnabledFunction() override = default;
};
class AuxBrowserPreferencesGetMenuBarItemShownFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getMenuBarItemShown",
                             AUXBROWSERPREFERENCES_GETMENUBARITEMSHOWN)
 protected:
  ~AuxBrowserPreferencesGetMenuBarItemShownFunction() override = default;
};
class AuxBrowserPreferencesSetMenuBarItemShownFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setMenuBarItemShown",
                             AUXBROWSERPREFERENCES_SETMENUBARITEMSHOWN)
 protected:
  ~AuxBrowserPreferencesSetMenuBarItemShownFunction() override = default;
};
class AuxBrowserPreferencesGetDefaultBrowserStateFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getDefaultBrowserState",
                             AUXBROWSERPREFERENCES_GETDEFAULTBROWSERSTATE)
 protected:
  ~AuxBrowserPreferencesGetDefaultBrowserStateFunction() override = default;
};
class AuxBrowserPreferencesSetAsDefaultBrowserFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setAsDefaultBrowser",
                             AUXBROWSERPREFERENCES_SETASDEFAULTBROWSER)
 protected:
  ~AuxBrowserPreferencesSetAsDefaultBrowserFunction() override = default;
};
class AuxBrowserPreferencesGetDockStateFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getDockState",
                             AUXBROWSERPREFERENCES_GETDOCKSTATE)
 protected:
  ~AuxBrowserPreferencesGetDockStateFunction() override = default;
};
class AuxBrowserPreferencesAddToDockFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.addToDock",
                             AUXBROWSERPREFERENCES_ADDTODOCK)
 protected:
  ~AuxBrowserPreferencesAddToDockFunction() override = default;
};
class AuxBrowserPreferencesGetSystemNotificationStatusFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getSystemNotificationStatus",
                             AUXBROWSERPREFERENCES_GETSYSTEMNOTIFICATIONSTATUS)
 protected:
  ~AuxBrowserPreferencesGetSystemNotificationStatusFunction() override = default;
};
class AuxBrowserPreferencesRequestSystemNotificationsFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.requestSystemNotifications",
                             AUXBROWSERPREFERENCES_REQUESTSYSTEMNOTIFICATIONS)
 protected:
  ~AuxBrowserPreferencesRequestSystemNotificationsFunction() override = default;
};
class AuxBrowserPreferencesGetBrowserVersionFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getBrowserVersion",
                             AUXBROWSERPREFERENCES_GETBROWSERVERSION)
 protected:
  ~AuxBrowserPreferencesGetBrowserVersionFunction() override = default;
};
class AuxBrowserPreferencesSetFirstRestoreStatusFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setFirstRestoreStatus",
                             AUXBROWSERPREFERENCES_SETFIRSTRESTORESTATUS)
 protected:
  ~AuxBrowserPreferencesSetFirstRestoreStatusFunction() override = default;
};
class AuxBrowserPreferencesGetSyncStatusFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getSyncStatus",
                             AUXBROWSERPREFERENCES_GETSYNCSTATUS)
 protected:
  ~AuxBrowserPreferencesGetSyncStatusFunction() override = default;
};
class AuxBrowserPreferencesCheckForUpdatesFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.checkForUpdates",
                             AUXBROWSERPREFERENCES_CHECKFORUPDATES)
 protected:
  ~AuxBrowserPreferencesCheckForUpdatesFunction() override = default;
};
class AuxBrowserPreferencesGetAutomaticUpdatesFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getAutomaticUpdates",
                             AUXBROWSERPREFERENCES_GETAUTOMATICUPDATES)
 protected:
  ~AuxBrowserPreferencesGetAutomaticUpdatesFunction() override = default;
};
class AuxBrowserPreferencesSetAutomaticUpdatesFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setAutomaticUpdates",
                             AUXBROWSERPREFERENCES_SETAUTOMATICUPDATES)
 protected:
  ~AuxBrowserPreferencesSetAutomaticUpdatesFunction() override = default;
};
class AuxBrowserPreferencesRetryDaemonFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.retryDaemon",
                             AUXBROWSERPREFERENCES_RETRYDAEMON)
 protected:
  ~AuxBrowserPreferencesRetryDaemonFunction() override = default;
};
class AuxBrowserPreferencesGetLanguageSettingsFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getLanguageSettings",
                             AUXBROWSERPREFERENCES_GETLANGUAGESETTINGS)
 protected:
  ~AuxBrowserPreferencesGetLanguageSettingsFunction() override = default;
};
class AuxBrowserPreferencesGetSupportedLanguagesFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getSupportedLanguages",
                             AUXBROWSERPREFERENCES_GETSUPPORTEDLANGUAGES)
 protected:
  ~AuxBrowserPreferencesGetSupportedLanguagesFunction() override = default;
};
class AuxBrowserPreferencesSetPreferredLanguagesFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setPreferredLanguages",
                             AUXBROWSERPREFERENCES_SETPREFERREDLANGUAGES)
 protected:
  ~AuxBrowserPreferencesSetPreferredLanguagesFunction() override = default;
};
class AuxBrowserPreferencesSetSpellCheckEnabledFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setSpellCheckEnabled",
                             AUXBROWSERPREFERENCES_SETSPELLCHECKENABLED)
 protected:
  ~AuxBrowserPreferencesSetSpellCheckEnabledFunction() override = default;
};
class AuxBrowserPreferencesGetSearchEnginesFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getSearchEngines",
                             AUXBROWSERPREFERENCES_GETSEARCHENGINES)
 protected:
  ~AuxBrowserPreferencesGetSearchEnginesFunction() override = default;
};
class AuxBrowserPreferencesSetDefaultSearchEngineFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setDefaultSearchEngine",
                             AUXBROWSERPREFERENCES_SETDEFAULTSEARCHENGINE)
 protected:
  ~AuxBrowserPreferencesSetDefaultSearchEngineFunction() override = default;
};
class AuxBrowserPreferencesGetCommandContextFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getCommandContext",
                             AUXBROWSERPREFERENCES_GETCOMMANDCONTEXT)
 protected:
  ~AuxBrowserPreferencesGetCommandContextFunction() override = default;
};
class AuxBrowserPreferencesCommitCommandFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.commitCommand",
                             AUXBROWSERPREFERENCES_COMMITCOMMAND)
 protected:
  ~AuxBrowserPreferencesCommitCommandFunction() override = default;
};
// A page the user or the agent wants to see beside a tab, such as the dev server an agent started: it
// opens next to that tab (the calling page's own, or `tabId`'s) and joins it in a split view.
class AuxBrowserPreferencesOpenInSplitViewFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.openInSplitView",
                             AUXBROWSERPREFERENCES_OPENINSPLITVIEW)
 protected:
  ~AuxBrowserPreferencesOpenInSplitViewFunction() override = default;
};
// A page a chat cites, opened in Little Aux over the calling page's window.
class AuxBrowserPreferencesOpenInLittleAuxFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.openInLittleAux",
                             AUXBROWSERPREFERENCES_OPENINLITTLEAUX)
 protected:
  ~AuxBrowserPreferencesOpenInLittleAuxFunction() override = default;
};
// A web page's dropped session files, taken once by the Chats page with the
// token its address carries (aux_dropped_session_store.h).
class AuxBrowserPreferencesTakeDroppedSessionsFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.takeDroppedSessions",
                             AUXBROWSERPREFERENCES_TAKEDROPPEDSESSIONS)
 protected:
  ~AuxBrowserPreferencesTakeDroppedSessionsFunction() override = default;
};
// Setup's Get extension: a Chrome Web Store extension installed for the person.
class AuxBrowserPreferencesInstallWebStoreExtensionFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.installWebStoreExtension",
                             AUXBROWSERPREFERENCES_INSTALLWEBSTOREEXTENSION)
 protected:
  ~AuxBrowserPreferencesInstallWebStoreExtensionFunction() override = default;
};
class AuxBrowserPreferencesGetProfileThemeFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getProfileTheme",
                             AUXBROWSERPREFERENCES_GETPROFILETHEME)
 protected:
  ~AuxBrowserPreferencesGetProfileThemeFunction() override = default;
};
class AuxBrowserPreferencesSetProfileThemeFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setProfileTheme",
                             AUXBROWSERPREFERENCES_SETPROFILETHEME)
 protected:
  ~AuxBrowserPreferencesSetProfileThemeFunction() override = default;
};
class AuxBrowserPreferencesGetWindowBackgroundBlurFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getWindowBackgroundBlur",
                             AUXBROWSERPREFERENCES_GETWINDOWBACKGROUNDBLUR)
 protected:
  ~AuxBrowserPreferencesGetWindowBackgroundBlurFunction() override = default;
};
class AuxBrowserPreferencesSetWindowBackgroundBlurFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setWindowBackgroundBlur",
                             AUXBROWSERPREFERENCES_SETWINDOWBACKGROUNDBLUR)
 protected:
  ~AuxBrowserPreferencesSetWindowBackgroundBlurFunction() override = default;
};
class AuxBrowserPreferencesGetFrostedSidebarOpacityFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getFrostedSidebarOpacity",
                             AUXBROWSERPREFERENCES_GETFROSTEDSIDEBAROPACITY)
 protected:
  ~AuxBrowserPreferencesGetFrostedSidebarOpacityFunction() override = default;
};
class AuxBrowserPreferencesSetFrostedSidebarOpacityFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setFrostedSidebarOpacity",
                             AUXBROWSERPREFERENCES_SETFROSTEDSIDEBAROPACITY)
 protected:
  ~AuxBrowserPreferencesSetFrostedSidebarOpacityFunction() override = default;
};
class AuxBrowserPreferencesOpenThemePickerFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.openThemePicker",
                             AUXBROWSERPREFERENCES_OPENTHEMEPICKER)
 protected:
  ~AuxBrowserPreferencesOpenThemePickerFunction() override = default;
};
class AuxBrowserPreferencesGetCrashReportsFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getCrashReports",
                             AUXBROWSERPREFERENCES_GETCRASHREPORTS)
 protected:
  ~AuxBrowserPreferencesGetCrashReportsFunction() override = default;
};
class AuxBrowserPreferencesSetCrashReportsFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setCrashReports",
                             AUXBROWSERPREFERENCES_SETCRASHREPORTS)
 protected:
  ~AuxBrowserPreferencesSetCrashReportsFunction() override = default;
};
class AuxBrowserPreferencesPlayAlertSoundFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.playAlertSound",
                             AUXBROWSERPREFERENCES_PLAYALERTSOUND)
 protected:
  ~AuxBrowserPreferencesPlayAlertSoundFunction() override = default;
};
class AuxBrowserPreferencesStartDictationFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.startDictation",
                             AUXBROWSERPREFERENCES_STARTDICTATION)
 protected:
  ~AuxBrowserPreferencesStartDictationFunction() override = default;
};
class AuxBrowserPreferencesStopDictationFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.stopDictation",
                             AUXBROWSERPREFERENCES_STOPDICTATION)
 protected:
  ~AuxBrowserPreferencesStopDictationFunction() override = default;
};
class AuxBrowserPreferencesGetDictationProgressFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getDictationProgress",
                             AUXBROWSERPREFERENCES_GETDICTATIONPROGRESS)
 protected:
  ~AuxBrowserPreferencesGetDictationProgressFunction() override = default;
};
class AuxBrowserPreferencesGetAlwaysShowFullUrlFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getAlwaysShowFullUrl",
                             AUXBROWSERPREFERENCES_GETALWAYSSHOWFULLURL)
 protected:
  ~AuxBrowserPreferencesGetAlwaysShowFullUrlFunction() override = default;
};
class AuxBrowserPreferencesSetAlwaysShowFullUrlFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setAlwaysShowFullUrl",
                             AUXBROWSERPREFERENCES_SETALWAYSSHOWFULLURL)
 protected:
  ~AuxBrowserPreferencesSetAlwaysShowFullUrlFunction() override = default;
};
class AuxBrowserPreferencesGetKeyboardShortcutsFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getKeyboardShortcuts",
                             AUXBROWSERPREFERENCES_GETKEYBOARDSHORTCUTS)
 protected:
  ~AuxBrowserPreferencesGetKeyboardShortcutsFunction() override = default;
};
class AuxBrowserPreferencesSetKeyboardShortcutFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setKeyboardShortcut",
                             AUXBROWSERPREFERENCES_SETKEYBOARDSHORTCUT)
 protected:
  ~AuxBrowserPreferencesSetKeyboardShortcutFunction() override = default;
};
class AuxBrowserPreferencesSetShortcutAlwaysForAuxFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setShortcutAlwaysForAux",
                             AUXBROWSERPREFERENCES_SETSHORTCUTALWAYSFORAUX)
 protected:
  ~AuxBrowserPreferencesSetShortcutAlwaysForAuxFunction() override = default;
};
class AuxBrowserPreferencesResetKeyboardShortcutFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.resetKeyboardShortcut",
                             AUXBROWSERPREFERENCES_RESETKEYBOARDSHORTCUT)
 protected:
  ~AuxBrowserPreferencesResetKeyboardShortcutFunction() override = default;
};
class AuxBrowserPreferencesSetShortcutHandlingSuspendedFunction final : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setShortcutHandlingSuspended",
                             AUXBROWSERPREFERENCES_SETSHORTCUTHANDLINGSUSPENDED)
 protected:
  ~AuxBrowserPreferencesSetShortcutHandlingSuspendedFunction() override = default;
};
class AuxBrowserPreferencesReplyUiMigrationWorkerControlFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.replyUiMigrationWorkerControl",
                             AUXBROWSERPREFERENCES_REPLYUIMIGRATIONWORKERCONTROL)
 protected:
  ~AuxBrowserPreferencesReplyUiMigrationWorkerControlFunction() override = default;
};
class AuxBrowserPreferencesMoveSpaceSignInsFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.moveSpaceSignIns",
                             AUXBROWSERPREFERENCES_MOVESPACESIGNINS)
 protected:
  ~AuxBrowserPreferencesMoveSpaceSignInsFunction() override = default;
};
class AuxBrowserPreferencesGetTabPaneMetadataFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getTabPaneMetadata",
                             AUXBROWSERPREFERENCES_GETTABPANEMETADATA)
 protected:
  ~AuxBrowserPreferencesGetTabPaneMetadataFunction() override = default;
};
class AuxBrowserPreferencesSetNeuralFilterStateFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.setNeuralFilterState",
                             AUXBROWSERPREFERENCES_SETNEURALFILTERSTATE)
 protected:
  ~AuxBrowserPreferencesSetNeuralFilterStateFunction() override = default;
};
class AuxBrowserPreferencesGetNeuralFilterStateFunction final
    : public AuxBrowserPreferencesFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxBrowserPreferences.getNeuralFilterState",
                             AUXBROWSERPREFERENCES_GETNEURALFILTERSTATE)
 protected:
  ~AuxBrowserPreferencesGetNeuralFilterStateFunction() override = default;
};
}  // namespace extensions
#endif
