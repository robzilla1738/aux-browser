// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_PREVIEW_SOURCE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_PREVIEW_SOURCE_H_

#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <vector>

#include "base/callback_list.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/supports_user_data.h"
#include "base/time/time.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_observer.h"
#include "chrome/browser/ui/views/frame/aux_app_preview_model.h"
#include "chrome/browser/ui/views/frame/aux_app_preview_prefs.h"
#include "chrome/browser/ui/views/frame/aux_mac_calendar.h"
#include "components/prefs/pref_change_registrar.h"
#include "url/gurl.h"

class PrefService;
namespace network {
class SimpleURLLoader;
}

namespace aux {

// Where web app previews' data comes from,
// one per profile. Each read goes from this Mac straight to the app's own
// service and the result stays in memory here:
//  - Gmail: Google's Atom feed of unread Inbox mail, read with the profile's
//    own Gmail session, as the pinned tab itself would read it. The tab may
//    be asleep: the feed doesn't need it.
//  - Calendars: macOS Calendar through EventKit once the person allows it
//    (AuxMacCalendar), and the iCalendar addresses added in Settings ›
//    Appearance for calendars not on the Mac, read without cookies and
//    expanded on a worker thread.
// The settings are the profile's own: each isolated Space has its own. Only
// macOS Calendar's permission is the app's.
// Nothing here goes through the agent's extension, and the calendar addresses
// never leave the browser process: Settings sees only their hosts and names.
// While the profile's previews are off nothing is read, and turning them off
// drops everything read.
class AuxAppPreviewSource final : public base::SupportsUserData::Data,
                                  public ProfileObserver {
 public:
  // The profile's settings (aux_app_preview_prefs.h): the switch, the
  // calendars added by address, and the macOS calendars turned off.
  static constexpr const char* kEnabledPref = app_preview::kEnabledPref;
  static constexpr const char* kCalendarsPref = app_preview::kCalendarsPref;
  static constexpr const char* kMacCalendarsOffPref = app_preview::kMacCalendarsOffPref;

  // The calendars of the profile whose `prefs` these are, as Settings shows
  // them: never their addresses, which carry the calendar's private key.
  struct CalendarInfo {
    std::string id;
    std::string host;
    std::string name;
  };
  static std::vector<CalendarInfo> Calendars(const PrefService& prefs);
  // Adds a calendar by its subscription address; its id, or null when the
  // address isn't an https or webcal one (or is already there).
  static std::optional<std::string> AddCalendar(PrefService& prefs, std::string_view address);
  static void RemoveCalendar(PrefService& prefs, std::string_view id);
  static std::set<std::string> MacCalendarsOff(const PrefService& prefs);
  static void SetMacCalendarOn(PrefService& prefs, std::string_view id, bool on);

  static AuxAppPreviewSource& For(Profile& profile);

  struct Mail {
    std::optional<app_preview::MailSummary> summary;
    base::Time read;      // When `summary` was read.
    base::Time tried;     // When it was last read, or tried.
    bool failed = false;  // The last read failed: signed out, or offline.
  };
  struct Meetings {
    // Every configured calendar's events from an hour ago to two days ahead.
    std::vector<app_preview::CalendarEvent> events;
    // When the oldest of them was read; null until one source has answered.
    base::Time read;
    // A calendar address was added, or macOS Calendar is allowed with a
    // calendar on.
    bool configured = false;
    bool failed = false;  // Some calendar address could not be read last time.
    // macOS Calendar's permission, as last asked.
    AuxMacCalendar::Access mac_access = AuxMacCalendar::Access::kNotDetermined;
  };

  explicit AuxAppPreviewSource(Profile& profile);
  ~AuxAppPreviewSource() override;
  AuxAppPreviewSource(const AuxAppPreviewSource&) = delete;
  AuxAppPreviewSource& operator=(const AuxAppPreviewSource&) = delete;

  // Reads again what `app` shows when what is held is older than
  // `max_age`; `changed` hears when a read lands.
  void Want(const app_preview::WebApp& app, base::TimeDelta max_age);
  // Every configured calendar's events. Each source is read again when what
  // it holds is older than `max_age`, on its own; from then on macOS
  // Calendar's changes are read as they happen.
  void WantMeetings(base::TimeDelta max_age);
  // Shows macOS's Calendar prompt when it hasn't been asked, then reads.
  void RequestMacCalendar();
  const Mail* MailFor(int account) const;
  const Meetings& meetings() const { return meetings_; }
  base::CallbackListSubscription AddChangedCallback(base::RepeatingClosure changed);

 private:
  class StreamReader;
  // ProfileObserver: the profile's prefs go before its data.
  void OnProfileWillBeDestroyed(Profile* profile) override;
  void ReadMail(int account);
  void MailRead(int account, std::unique_ptr<network::SimpleURLLoader> loader,
                std::optional<std::string> body);
  void MailParsed(int account, std::optional<app_preview::MailSummary> summary);
  bool Enabled() const;
  // Previews turned off: every read stops and what was read goes.
  void EnabledChanged();
  // Reads each calendar address not being read whose last read is older
  // than `max_age`, or that was never read.
  void ReadAddresses(base::TimeDelta max_age);
  void CalendarsChanged();
  void CalendarRead(std::string id, int serial, std::optional<std::string> body);
  struct ParsedCalendar {
    // Null when the file is refused: too large, or too costly to expand.
    std::optional<std::vector<app_preview::CalendarEvent>> events;
    std::string name;
  };
  void CalendarParsed(std::string id, int serial, ParsedCalendar calendar);
  // macOS Calendar's events, its access or the calendars turned off changed.
  void MacChanged();
  void ReadMac();
  void MacRead(int round, base::Time from, base::Time to, AuxMacCalendar::Events read);
  // meetings_ from what each source last read.
  void Compose();

  // What one source last read.
  struct Read {
    std::vector<app_preview::CalendarEvent> events;
    base::Time read;
    base::Time tried;
    bool failed = false;
  };
  // A calendar address and its last read. Each is read on its own, so one
  // slow or broken address never holds back the others.
  struct Address {
    GURL url;
    std::unique_ptr<StreamReader> reader;
    // Its file is being expanded on a worker.
    bool parsing = false;
    // The read in flight: an answer for an earlier one is dropped.
    int serial = 0;
    Read read;
  };

  const raw_ref<Profile> profile_;
  std::map<int, Mail> mail_;
  std::map<int, std::unique_ptr<network::SimpleURLLoader>> mail_loaders_;
  Meetings meetings_;
  // The calendar addresses by id, as local state lists them.
  std::map<std::string, Address> addresses_;
  Read mac_read_;
  // Something has asked for meetings: macOS Calendar's changes are read then.
  bool wanted_ = false;
  int mac_round_ = 0;
  bool mac_reading_ = false;
  // How many macOS calendars the last read covered; unknown before one.
  std::optional<size_t> mac_calendars_;
  base::CallbackListSubscription mac_changed_;
  PrefChangeRegistrar profile_changes_;
  base::ScopedObservation<Profile, ProfileObserver> profile_observation_{this};
  base::RepeatingClosureList changed_;
  base::WeakPtrFactory<AuxAppPreviewSource> weak_{this};
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_PREVIEW_SOURCE_H_
