// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_MAC_CALENDAR_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_MAC_CALENDAR_H_

#include <set>
#include <string>
#include <string_view>
#include <vector>

#include "base/callback_list.h"
#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/threading/sequence_bound.h"
#include "base/time/time.h"
#include "chrome/browser/ui/views/frame/aux_app_preview_model.h"

namespace aux {

// macOS Calendar, read through EventKit for web app previews
// including the Google, Exchange, iCloud and other
// accounts the person already has on this Mac, with no address to paste.
// One per process, as the Calendar permission is the app's. EventKit is used
// on a worker sequence; events come back as plain values and never leave the
// browser process.
class AuxMacCalendar final {
 public:
  enum class Access { kNotDetermined, kDenied, kRestricted, kGranted };
  struct Calendar {
    std::string id;       // EKCalendar.calendarIdentifier
    std::string title;
    std::string account;  // Its source's title, as Calendar shows it.
    std::string color;    // "#rrggbb", or empty.
  };
  struct Events {
    std::vector<app_preview::MacEvent> events;
    // How many calendars were read: none on means nothing to show.
    size_t calendars = 0;
  };

  static AuxMacCalendar& Get();
  // The name Settings knows each state by.
  static std::string_view AccessName(Access access);
  // Opens System Settings › Privacy & Security › Calendars.
  static void OpenPrivacySettings();

  AuxMacCalendar(const AuxMacCalendar&) = delete;
  AuxMacCalendar& operator=(const AuxMacCalendar&) = delete;

  // Asked of EventKit each time: the person can change it in System
  // Settings at any moment. Write-only access reads nothing, so it is denied.
  Access access() const;
  // Shows macOS's own prompt for full (read) access when it hasn't been
  // asked, and answers with the access after it.
  void RequestAccess(base::OnceCallback<void(Access)> done);
  // The Mac's event calendars, by account then title. Empty without access.
  void ListCalendars(base::OnceCallback<void(std::vector<Calendar>)> done);
  // The events overlapping [from, to) in every calendar not in `off`.
  void ReadEvents(base::Time from,
                  base::Time to,
                  std::set<std::string> off,
                  base::OnceCallback<void(Events)> done);
  // Calendar's data or the access changed (EKEventStoreChangedNotification).
  base::CallbackListSubscription AddChangedCallback(base::RepeatingClosure changed);

 private:
  friend class base::NoDestructor<AuxMacCalendar>;
  class Store;

  AuxMacCalendar();
  ~AuxMacCalendar();
  // The store, made the first time it is needed with access.
  base::SequenceBound<Store>& store();
  void Changed();

  base::SequenceBound<Store> store_;
  base::RepeatingClosureList changed_;
  base::WeakPtrFactory<AuxMacCalendar> weak_{this};
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_MAC_CALENDAR_H_
