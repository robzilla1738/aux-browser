// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_PREVIEW_MODEL_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_PREVIEW_MODEL_H_

#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/time/time.h"
#include "base/values.h"
#include "url/gurl.h"

// Web app previews: what a pinned web app's
// card says beyond its picture. Everything here is pure: it reads addresses,
// iCalendar text and the parsed Gmail feed, and never touches the network,
// views or the profile.
namespace aux::app_preview {

enum class AppKind { kOther, kMail, kCalendar };

// The web apps a preview knows, by their exact hosts and paths.
enum class Provider {
  kNone,
  kGmail,
  kGoogleCalendar,
  kOutlookMail,
  kOutlookCalendar,
  kFastmailMail,
  kFastmailCalendar,
  kProtonMail,
  kProtonCalendar,
  kICloudMail,
  kICloudCalendar,
};

struct WebApp {
  AppKind kind = AppKind::kOther;
  Provider provider = Provider::kNone;
  // Gmail's signed-in account, from /mail/u/<n>/: the feed reads that one.
  int account = 0;
};
WebApp IdentifyWebApp(const GURL& url);

enum class MeetingService { kGoogleMeet, kZoom, kTeams, kWebex };
struct MeetingLink {
  MeetingService service;
  GURL url;
  bool operator==(const MeetingLink&) const = default;
};
// The service's product name, the same in every language.
std::string_view MeetingServiceName(MeetingService service);
// The service a meeting address belongs to, by its exact host and path: never
// a guess from words on the page.
std::optional<MeetingService> MeetingServiceOf(const GURL& url);
// The first meeting address in free text, such as an event's location or
// notes. Addresses are taken whole (up to whitespace or a closing bracket or
// quote) and must parse as https URLs of a known meeting service.
std::optional<MeetingLink> FindMeetingLink(std::string_view text);

struct CalendarEvent {
  std::string uid;
  std::string title;
  base::Time start;
  base::Time end;
  std::optional<MeetingLink> join;
  std::vector<std::string> attendees;
  std::string series_id;
  bool operator==(const CalendarEvent&) const = default;
};

// The largest calendar file read (generous: years of a busy calendar); the
// most periods one series walks before the rest of it is left out; the most
// all of a file's series walk together before the file is refused; and the
// largest INTERVAL a rule may have before its series is left out. A series
// without COUNT walks only the periods around the window, and every series
// stops once its periods begin after the window, so these stop a runaway,
// never an ordinary calendar.
inline constexpr size_t kMaxCalendarBytes = 32 * 1024 * 1024;
inline constexpr size_t kMaxSeriesSteps = 200000;
inline constexpr size_t kMaxCalendarSteps = 1000000;
inline constexpr int kMaxRuleInterval = 1000;

// The timed events of an iCalendar file (RFC 5545) that overlap [from, to):
// single events, recurring series expanded with their exceptions and moved
// occurrences, in UTC. All-day events, cancelled ones and ones the calendar's
// owner declined are left out: they are not meetings to join. A series whose
// rule uses a part this reader doesn't expand is left out whole rather than
// shown at a wrong time. Null for a file over kMaxCalendarBytes or one whose
// series walk more than kMaxCalendarSteps: it is refused whole.
std::optional<std::vector<CalendarEvent>> ParseICalendar(std::string_view ics,
                                                         base::Time from,
                                                         base::Time to);

// The meetings to show at `now`: those not yet over, the one in progress
// first, by start time, at most `limit`.
std::vector<CalendarEvent> UpcomingMeetings(std::vector<CalendarEvent> events,
                                            base::Time now,
                                            size_t limit);

// How a meeting's time reads on the card.
enum class When { kNow, kMinutes, kToday, kTomorrow, kLater };
struct Countdown {
  When when = When::kLater;
  // Whole minutes to the start, rounded up, for kMinutes.
  int minutes = 0;
};
// Minutes count down through the hour before a meeting; before that it reads
// as a time of day, today or tomorrow, in the Mac's time zone.
Countdown CountdownTo(const CalendarEvent& event, base::Time now);
// The pinned calendar's hint on its tile or row, and the card's accent on
// Join: a meeting under way or starting within this long.
inline constexpr base::TimeDelta kHintLead = base::Minutes(10);
// The meeting the hint names at `now`: of those under way or starting within
// kHintLead, the one whose start is nearest `now` (the earlier on a tie), so a
// meeting about to start outranks a long one that began hours ago.
std::optional<CalendarEvent> HintMeeting(const std::vector<CalendarEvent>& events,
                                         base::Time now);

// An event as macOS Calendar (EventKit) gives it: an EKEvent occurrence's
// fields as plain values, so what makes it a meeting is decided here.
struct MacEvent {
  // The calendar item's external identifier: the iCalendar UID, so a meeting
  // also read from a calendar's address shows once.
  std::string uid;
  std::string title;
  base::Time start;
  base::Time end;
  bool all_day = false;
  bool cancelled = false;
  // The Mac's own person declined it.
  bool declined = false;
  // Where a meeting's address can be, in the order they are searched.
  std::string url;
  std::string location;
  std::string structured_location;
  std::string notes;
  // Attendee display names / emails and recurring series key (iCalendar UID).
  std::vector<std::string> attendees;
  std::string series_id;
};
// The meetings among `events` that overlap [from, to): timed, not cancelled,
// not declined, with Join from the first meeting address in the event's URL,
// location, structured location or notes.
std::vector<CalendarEvent> MeetingsFromMacEvents(const std::vector<MacEvent>& events,
                                                 base::Time from,
                                                 base::Time to);

struct MailMessage {
  std::string sender;
  std::string subject;
  base::Time time;
  bool operator==(const MailMessage&) const = default;
};
struct MailSummary {
  int unread = 0;
  std::vector<MailMessage> latest;
  bool operator==(const MailSummary&) const = default;
};
// Gmail's inbox feed for an account (Google's documented Atom feed of unread
// mail in the Inbox).
GURL GmailFeedUrl(int account);
// The feed as the data decoder's XML parser gives it
// (services/data_decoder/public/mojom/xml_parser.mojom). Null when it isn't
// Gmail's feed.
std::optional<MailSummary> ParseGmailFeed(const base::Value& feed,
                                          size_t limit);

// The unread count a mail app puts in its tab's title, as "Inbox (12)": the
// first parenthesized whole number. Null when the title has none.
std::optional<int> UnreadFromTitle(std::u16string_view title);

// The calendar's own name (X-WR-CALNAME), shown in Settings beside its
// address's host; empty when it has none.
std::string CalendarName(std::string_view ics);

// A calendar's subscription address as the person pasted it: https, or
// webcal(s) read over https. Null for anything else.
std::optional<GURL> CalendarFeedUrl(std::string_view address);

}  // namespace aux::app_preview

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_PREVIEW_MODEL_H_
