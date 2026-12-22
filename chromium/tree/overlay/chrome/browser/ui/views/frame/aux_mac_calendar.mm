// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_mac_calendar.h"

#import <AppKit/AppKit.h>
#import <EventKit/EventKit.h>

#include <algorithm>
#include <tuple>
#include <utility>

#include "base/apple/bundle_locations.h"
#include "base/check.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/logging.h"
#include "base/mac/mac_util.h"
#include "base/no_destructor.h"
#include "base/strings/string_util.h"
#include "base/strings/stringprintf.h"
#include "base/strings/sys_string_conversions.h"
#include "base/task/bind_post_task.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"

namespace aux {
namespace {

using Access = AuxMacCalendar::Access;

// The Info.plist key macOS shows in its prompt. Asking without it ends the
// process, so its absence is answered as access that can't be given.
NSString* const kUsageKey = @"NSCalendarsFullAccessUsageDescription";

constexpr base::TimeDelta kAccessFresh = base::Seconds(1);

Access AccessFrom(EKAuthorizationStatus status) {
  switch (status) {
    case EKAuthorizationStatusNotDetermined:
      return Access::kNotDetermined;
    case EKAuthorizationStatusRestricted:
      return Access::kRestricted;
    case EKAuthorizationStatusDenied:
      return Access::kDenied;
    default:
      break;
  }
  // Aux runs on macOS 15 and later (LSMinimumSystemVersion), where reading
  // needs full access; write-only access reads nothing.
  if (@available(macOS 14, *)) {
    return status == EKAuthorizationStatusFullAccess ? Access::kGranted : Access::kDenied;
  }
  return Access::kDenied;
}

Access CurrentAccess() {
  return AccessFrom([EKEventStore authorizationStatusForEntityType:EKEntityTypeEvent]);
}

std::string String(NSString* text) {
  return text ? base::SysNSStringToUTF8(text) : std::string();
}

std::string ParticipantLabel(EKParticipant* participant) {
  if (!participant)
    return std::string();
  if (participant.participantType == EKParticipantTypeRoom ||
      participant.participantType == EKParticipantTypeResource) {
    return std::string();
  }
  const std::string name = std::string(
      base::TrimWhitespaceASCII(String(participant.name), base::TRIM_ALL));
  std::string email = std::string(base::TrimWhitespaceASCII(
      String(participant.URL.absoluteString), base::TRIM_ALL));
  if (base::StartsWith(email, "mailto:", base::CompareCase::INSENSITIVE_ASCII)) {
    email.erase(0, 7);
  } else if (email.find('@') == std::string::npos) {
    email.clear();
  }
  if (!name.empty() && !email.empty() &&
      !base::EqualsCaseInsensitiveASCII(name, email) &&
      name.find('@') == std::string::npos) {
    return name + " <" + email + ">";
  }
  return !name.empty() ? name : email;
}

std::string Hex(NSColor* color) {
  NSColor* srgb = [color colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
  if (!srgb)
    return std::string();
  auto channel = [](CGFloat value) {
    return static_cast<int>(std::lround(std::clamp<CGFloat>(value, 0, 1) * 255));
  };
  return base::StringPrintf("#%02x%02x%02x", channel(srgb.redComponent),
                            channel(srgb.greenComponent), channel(srgb.blueComponent));
}

}  // namespace

// Owns the EKEventStore on its worker sequence. EventKit objects stay here;
// only plain values leave.
class AuxMacCalendar::Store {
 public:
  Store(scoped_refptr<base::SequencedTaskRunner> reply, base::RepeatingClosure changed)
      : reply_(std::move(reply)), changed_(std::move(changed)) {}

  ~Store() {
    if (observer_)
      [NSNotificationCenter.defaultCenter removeObserver:observer_];
  }

  Access CheckAccess() { return CurrentAccess(); }

  void RequestAccess(base::OnceCallback<void(Access)> done) {
    if (const Access access = CurrentAccess(); access != Access::kNotDetermined) {
      reply_->PostTask(FROM_HERE, base::BindOnce(std::move(done), access));
      return;
    }
    if (![base::apple::OuterBundle() objectForInfoDictionaryKey:kUsageKey]) {
      LOG(ERROR) << "Info.plist has no " << base::SysNSStringToUTF8(kUsageKey);
      reply_->PostTask(FROM_HERE, base::BindOnce(std::move(done), Access::kRestricted));
      return;
    }
    // EventKit answers on a queue of its own: the answer goes back to the
    // asking sequence.
    auto answer = base::BindPostTask(
        reply_, base::BindOnce([](base::OnceCallback<void(Access)> done) {
          std::move(done).Run(CurrentAccess());
        }, std::move(done)));
    if (@available(macOS 14, *)) {
      [EventStore() requestFullAccessToEventsWithCompletion:base::CallbackToBlock(
                        base::BindOnce([](base::OnceClosure answer, BOOL, NSError*) {
                          std::move(answer).Run();
                        }, std::move(answer)))];
      return;
    }
    std::move(answer).Run();
  }

  std::vector<Calendar> ListCalendars() {
    std::vector<Calendar> calendars;
    if (CurrentAccess() != Access::kGranted)
      return calendars;
    for (EKCalendar* calendar in [EventStore() calendarsForEntityType:EKEntityTypeEvent]) {
      calendars.push_back({String(calendar.calendarIdentifier), String(calendar.title),
                           String(calendar.source.title), Hex(calendar.color)});
    }
    std::ranges::sort(calendars, [](const Calendar& a, const Calendar& b) {
      return std::tie(a.account, a.title, a.id) < std::tie(b.account, b.title, b.id);
    });
    return calendars;
  }

  Events ReadEvents(base::Time from, base::Time to, std::set<std::string> off) {
    Events read;
    if (CurrentAccess() != Access::kGranted || to <= from)
      return read;
    EKEventStore* store = EventStore();
    NSMutableArray<EKCalendar*>* chosen = [NSMutableArray array];
    for (EKCalendar* calendar in [store calendarsForEntityType:EKEntityTypeEvent]) {
      if (!off.contains(String(calendar.calendarIdentifier)))
        [chosen addObject:calendar];
    }
    read.calendars = chosen.count;
    if (!chosen.count)
      return read;
    NSPredicate* span = [store predicateForEventsWithStartDate:from.ToNSDate()
                                                       endDate:to.ToNSDate()
                                                     calendars:chosen];
    for (EKEvent* event in [store eventsMatchingPredicate:span]) {
      app_preview::MacEvent mac;
      mac.uid = String(event.calendarItemExternalIdentifier);
      if (mac.uid.empty())
        mac.uid = String(event.eventIdentifier);
      if (event.hasRecurrenceRules || event.isDetached) {
        mac.series_id = String(event.calendarItemExternalIdentifier);
        if (mac.series_id.empty())
          mac.series_id = String(event.calendarItemIdentifier);
      }
      mac.title = String(event.title);
      mac.start = base::Time::FromNSDate(event.startDate);
      mac.end = base::Time::FromNSDate(event.endDate);
      mac.all_day = event.allDay;
      mac.cancelled = event.status == EKEventStatusCanceled;
      constexpr size_t kMaxAttendees = 50;
      auto add_participant = [&](EKParticipant* participant) {
        if (mac.attendees.size() >= kMaxAttendees)
          return;
        std::string label = ParticipantLabel(participant);
        if (!label.empty() && !std::ranges::contains(mac.attendees, label))
          mac.attendees.push_back(std::move(label));
      };
      if (event.organizer)
        add_participant(event.organizer);
      for (EKParticipant* attendee in event.attendees) {
        if (attendee.currentUser && attendee.participantStatus == EKParticipantStatusDeclined)
          mac.declined = true;
        if (attendee.participantStatus != EKParticipantStatusDeclined)
          add_participant(attendee);
      }
      mac.url = String(event.URL.absoluteString);
      mac.location = String(event.location);
      mac.structured_location = String(event.structuredLocation.title);
      mac.notes = event.hasNotes ? String(event.notes) : std::string();
      read.events.push_back(std::move(mac));
    }
    return read;
  }

 private:
  // A store made before access was given reads nothing: it is made again.
  EKEventStore* EventStore() {
    const bool granted = CurrentAccess() == Access::kGranted;
    if (store_ && granted && !made_with_access_) {
      [NSNotificationCenter.defaultCenter removeObserver:observer_];
      observer_ = nil;
      store_ = nil;
    }
    if (!store_) {
      store_ = [[EKEventStore alloc] init];
      made_with_access_ = granted;
      auto runner = reply_;
      auto changed = changed_;
      observer_ = [NSNotificationCenter.defaultCenter
          addObserverForName:EKEventStoreChangedNotification
                      object:store_
                       queue:nil
                  usingBlock:^(NSNotification*) {
                    runner->PostTask(FROM_HERE, changed);
                  }];
    }
    return store_;
  }

  const scoped_refptr<base::SequencedTaskRunner> reply_;
  const base::RepeatingClosure changed_;
  EKEventStore* __strong store_ = nil;
  id __strong observer_ = nil;
  bool made_with_access_ = false;
};

// static
AuxMacCalendar& AuxMacCalendar::Get() {
  static base::NoDestructor<AuxMacCalendar> calendar;
  return *calendar;
}

// static
std::string_view AuxMacCalendar::AccessName(Access access) {
  switch (access) {
    case Access::kNotDetermined:
      return "notDetermined";
    case Access::kDenied:
      return "denied";
    case Access::kRestricted:
      return "restricted";
    case Access::kGranted:
      return "granted";
  }
}

// static
void AuxMacCalendar::OpenPrivacySettings() {
  base::mac::OpenSystemSettingsPane(base::mac::SystemSettingsPane::kPrivacySecurity_Calendars);
}

AuxMacCalendar::AuxMacCalendar() = default;
AuxMacCalendar::~AuxMacCalendar() = default;

AuxMacCalendar::Access AuxMacCalendar::access() {
  access_wanted_ = true;
  if (!checking_access_ && !access_fresh_.IsRunning())
    CheckWantedAccess();
  return access_;
}

void AuxMacCalendar::CheckWantedAccess() {
  if (!access_wanted_)
    return;
  access_wanted_ = false;
  checking_access_ = true;
  store().AsyncCall(&Store::CheckAccess).Then(base::BindOnce(
      [](base::WeakPtr<AuxMacCalendar> calendar, Access access) {
        if (!calendar)
          return;
        calendar->checking_access_ = false;
        calendar->access_fresh_.Start(FROM_HERE, kAccessFresh, calendar.get(),
                                      &AuxMacCalendar::CheckWantedAccess);
        calendar->SetAccess(access);
      },
      weak_.GetWeakPtr()));
}

void AuxMacCalendar::CheckAccess(base::OnceCallback<void(Access)> done) {
  store().AsyncCall(&Store::CheckAccess).Then(KeepAccess(std::move(done)));
}

void AuxMacCalendar::RequestAccess(base::OnceCallback<void(Access)> done) {
  store().AsyncCall(&Store::RequestAccess).WithArgs(KeepAccess(std::move(done)));
}

void AuxMacCalendar::ListCalendars(base::OnceCallback<void(std::vector<Calendar>)> done) {
  store().AsyncCall(&Store::ListCalendars).Then(std::move(done));
}

void AuxMacCalendar::ReadEvents(base::Time from,
                                base::Time to,
                                std::set<std::string> off,
                                base::OnceCallback<void(Events)> done) {
  store()
      .AsyncCall(&Store::ReadEvents)
      .WithArgs(from, to, std::move(off))
      .Then(std::move(done));
}

base::CallbackListSubscription AuxMacCalendar::AddChangedCallback(
    base::RepeatingClosure changed) {
  return changed_.Add(std::move(changed));
}

base::SequenceBound<AuxMacCalendar::Store>& AuxMacCalendar::store() {
  if (!store_) {
    store_ = base::SequenceBound<Store>(
        base::ThreadPool::CreateSequencedTaskRunner(
            {base::MayBlock(), base::TaskPriority::USER_VISIBLE,
             base::TaskShutdownBehavior::SKIP_ON_SHUTDOWN}),
        base::SequencedTaskRunner::GetCurrentDefault(),
        base::BindRepeating(&AuxMacCalendar::Changed, weak_.GetWeakPtr()));
  }
  return store_;
}

void AuxMacCalendar::Changed() {
  changed_.Notify();
}

void AuxMacCalendar::SetAccess(Access access) {
  if (access == access_)
    return;
  access_ = access;
  Changed();
}

base::OnceCallback<void(AuxMacCalendar::Access)> AuxMacCalendar::KeepAccess(
    base::OnceCallback<void(Access)> done) {
  return base::BindOnce(
      [](base::WeakPtr<AuxMacCalendar> calendar, base::OnceCallback<void(Access)> done,
         Access access) {
        if (calendar)
          calendar->SetAccess(access);
        std::move(done).Run(access);
      },
      weak_.GetWeakPtr(), std::move(done));
}

}  // namespace aux
