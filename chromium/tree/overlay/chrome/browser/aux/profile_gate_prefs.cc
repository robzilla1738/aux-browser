// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/profile_gate_prefs.h"
#include "components/prefs/pref_registry_simple.h"
#include "components/pref_registry/pref_registry_syncable.h"
namespace aux {
void RegisterProfileGateLocalStatePrefs(PrefRegistrySimple* registry) {
  registry->RegisterBooleanPref("aux.onboarding_completed", false);
}
void RegisterProfileGateProfilePrefs(user_prefs::PrefRegistrySyncable* registry) {
  registry->RegisterStringPref("aux.profile_id", "");
  // Navigation starts in the sidebar so the page extends to the top.
  registry->RegisterBooleanPref("aux.sidebar_navigation_enabled", true);
  registry->RegisterBooleanPref("aux.minimal_ui_enabled", false);
  // The sidebar address field sits above the pins ("top") or
  // in the list right above Tabs (aux_frame_presentation_state.h).
  registry->RegisterStringPref("aux.sidebar_address_position", "top");
  // Set while a session restored after a crash is still young (startup_browser_creator_impl.cc):
  // a crash before it clears asks before restoring again, so a bad page can't loop.
  registry->RegisterBooleanPref("aux.crash_restore_pending", false);
  // Peek (aux_preview_controller.h): every link, off; Shift-click and links to
  // other sites that would open a new tab, on.
  registry->RegisterBooleanPref("aux.peek_links_enabled", false);
  registry->RegisterBooleanPref("aux.peek_shift_click_enabled", true);
  registry->RegisterBooleanPref("aux.peek_other_sites_enabled", true);
  // Pull a page down from its top to refresh it (aux_pull_to_refresh_mac.h).
  registry->RegisterBooleanPref("aux.pull_to_refresh_enabled", true);
  // Open links from other apps in Little Aux.
  registry->RegisterBooleanPref("aux.little_aux_links_enabled", true);
  registry->RegisterBooleanPref("aux.vertical_tabs.recent_files_expanded", true);
  // Dark pages (aux_dark_pages.h): 0 off, 1 while Aux is dark, 2 always.
  registry->RegisterIntegerPref("aux.dark_pages", 0);
  // Sites the user asked to show changes since the last visit (aux_since_visit.h).
  registry->RegisterDictionaryPref("aux.since_visit.sites");
  // Hosts where the user chose "Don't suggest on this site" for Audio Brain.
  registry->RegisterDictionaryPref("aux.audio_brain.nudge_suppressed_hosts");
  registry->RegisterDictionaryPref("aux.theme.tokens");
  registry->RegisterListPref("aux.theme.presets");
  registry->RegisterDictionaryPref("aux.theme.spaces");
  registry->RegisterDictionaryPref("aux.cloud_cookie_restore");
  registry->RegisterStringPref("aux.account_user_id", "");
  registry->RegisterIntegerPref("aux.account_id", -1);
  registry->RegisterStringPref("aux.account_email", "");
  registry->RegisterStringPref("aux.account_display_name", "");
  registry->RegisterStringPref("aux.account_profile_url", "");
  registry->RegisterBooleanPref("aux.account_has_persisted_session", false);
  registry->RegisterBooleanPref("aux.account_auth_paused", false);
  registry->RegisterStringPref("aux.sync_auth_diagnostic_message", "");
  registry->RegisterStringPref("aux.sync_encryption_diagnostic_message", "");
  registry->RegisterBooleanPref("aux.bootstrap_complete", false);
  registry->RegisterBooleanPref("aux.automatic_password_gate_suppressed", false);
  registry->RegisterBooleanPref("aux.account_password_extension_available", false);
  registry->RegisterDictionaryPref(
      "persistent_notifications.ai_delivery_mode_by_origin");
  // A history clear's closed-tab range, kept until the organization applies it.
  registry->RegisterDictionaryPref("aux.organization.pending_archive_clear");
}
}  // namespace aux
