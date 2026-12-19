// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_app_preview_model.h"

#include <string>

#include "base/json/json_reader.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux::app_preview {
namespace {

base::Time Utc(int year, int month, int day, int hour, int minute = 0) {
  base::Time::Exploded exploded = {};
  exploded.year = year;
  exploded.month = month;
  exploded.day_of_month = day;
  exploded.hour = hour;
  exploded.minute = minute;
  base::Time time;
  EXPECT_TRUE(base::Time::FromUTCExploded(exploded, &time));
  return time;
}

// A calendar that must read: its events.
std::vector<CalendarEvent> Events(std::string_view ics, base::Time from, base::Time to) {
  auto events = ParseICalendar(ics, from, to);
  EXPECT_TRUE(events);
  return events.value_or(std::vector<CalendarEvent>());
}

std::string Calendar(std::string_view events, std::string_view name = "alex@example.com") {
  return base::StrCat({"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nX-WR-CALNAME:", name, "\r\n", events,
                       "END:VCALENDAR\r\n"});
}

TEST(AuxAppPreviewModelTest, IdentifiesWebAppsByExactHostAndPath) {
  EXPECT_EQ(IdentifyWebApp(GURL("https://mail.google.com/mail/u/2/#inbox")).provider, Provider::kGmail);
  EXPECT_EQ(IdentifyWebApp(GURL("https://mail.google.com/mail/u/2/#inbox")).account, 2);
  EXPECT_EQ(IdentifyWebApp(GURL("https://mail.google.com/mail/")).account, 0);
  EXPECT_EQ(IdentifyWebApp(GURL("https://calendar.google.com/calendar/u/0/r")).kind, AppKind::kCalendar);
  EXPECT_EQ(IdentifyWebApp(GURL("https://outlook.office.com/calendar/view/week")).provider,
            Provider::kOutlookCalendar);
  EXPECT_EQ(IdentifyWebApp(GURL("https://outlook.live.com/mail/0/")).provider, Provider::kOutlookMail);
  // Microsoft 365's newer address, mail and calendar alike.
  EXPECT_EQ(IdentifyWebApp(GURL("https://outlook.cloud.microsoft/mail/")).provider,
            Provider::kOutlookMail);
  EXPECT_EQ(IdentifyWebApp(GURL("https://outlook.cloud.microsoft/mail/")).kind, AppKind::kMail);
  EXPECT_EQ(IdentifyWebApp(GURL("https://outlook.cloud.microsoft/calendar/view/week")).provider,
            Provider::kOutlookCalendar);
  EXPECT_EQ(IdentifyWebApp(GURL("https://outlook.cloud.microsoft/calendar/view/week")).kind,
            AppKind::kCalendar);
  EXPECT_EQ(IdentifyWebApp(GURL("https://calendar.proton.me/u/0/")).provider, Provider::kProtonCalendar);
  EXPECT_EQ(IdentifyWebApp(GURL("https://app.fastmail.com/calendar/")).provider,
            Provider::kFastmailCalendar);
  // Look-alikes and plain http are other pages.
  EXPECT_EQ(IdentifyWebApp(GURL("https://mail.google.com.example.com/mail/")).kind, AppKind::kOther);
  EXPECT_EQ(IdentifyWebApp(GURL("http://calendar.google.com/")).kind, AppKind::kOther);
  EXPECT_EQ(IdentifyWebApp(GURL("https://outlook.cloud.microsoft.example.com/mail/")).kind,
            AppKind::kOther);
  EXPECT_EQ(IdentifyWebApp(GURL("https://www.google.com/")).kind, AppKind::kOther);
}

TEST(AuxAppPreviewModelTest, KnowsMeetingAddressesExactly) {
  EXPECT_EQ(MeetingServiceOf(GURL("https://meet.google.com/abc-defg-hij")), MeetingService::kGoogleMeet);
  EXPECT_EQ(MeetingServiceOf(GURL("https://meet.google.com/abc-defg-hij?authuser=1")),
            MeetingService::kGoogleMeet);
  EXPECT_EQ(MeetingServiceOf(GURL("https://meet.google.com/")), std::nullopt);
  EXPECT_EQ(MeetingServiceOf(GURL("https://us02web.zoom.us/j/8123456789?pwd=x")), MeetingService::kZoom);
  EXPECT_EQ(MeetingServiceOf(GURL("https://zoom.us/my/alex")), MeetingService::kZoom);
  EXPECT_EQ(MeetingServiceOf(GURL("https://zoom.us/pricing")), std::nullopt);
  EXPECT_EQ(MeetingServiceOf(GURL("https://notzoom.us/j/1")), std::nullopt);
  EXPECT_EQ(MeetingServiceOf(GURL("https://teams.microsoft.com/l/meetup-join/19%3ameeting_x/0")),
            MeetingService::kTeams);
  EXPECT_EQ(MeetingServiceOf(GURL("https://teams.live.com/meet/9876")), MeetingService::kTeams);
  EXPECT_EQ(MeetingServiceOf(GURL("https://acme.webex.com/meet/alex")), MeetingService::kWebex);
  EXPECT_EQ(MeetingServiceOf(GURL("https://acme.webex.com/acme/j.php?MTID=m1")), MeetingService::kWebex);
  EXPECT_EQ(MeetingServiceOf(GURL("http://zoom.us/j/1")), std::nullopt);
}

TEST(AuxAppPreviewModelTest, FindsTheFirstMeetingAddressInText) {
  const auto link = FindMeetingLink(
      "Agenda: https://docs.example.com/x\nJoin: <https://teams.microsoft.com/l/meetup-join/19%3ax/0>.");
  ASSERT_TRUE(link);
  EXPECT_EQ(link->service, MeetingService::kTeams);
  EXPECT_EQ(link->url, GURL("https://teams.microsoft.com/l/meetup-join/19%3ax/0"));
  const auto zoom = FindMeetingLink("Zoom (https://acme.zoom.us/j/123?pwd=abc), dial in.");
  ASSERT_TRUE(zoom);
  EXPECT_EQ(zoom->url, GURL("https://acme.zoom.us/j/123?pwd=abc"));
  EXPECT_FALSE(FindMeetingLink("Room 4B, call https://example.com/meet"));
}

TEST(AuxAppPreviewModelTest, ReadsSingleEventsInTheirZones) {
  const std::string ics = Calendar(
      "BEGIN:VEVENT\r\nUID:a\r\nSUMMARY:Design review\\, part 2\r\n"
      "DTSTART;TZID=America/Chicago:20261203T090000\r\nDTEND;TZID=America/Chicago:20261203T093000\r\n"
      "X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij\r\n"
      "BEGIN:VALARM\r\nTRIGGER:-PT10M\r\nDESCRIPTION:https://zoom.us/j/1\r\nEND:VALARM\r\nEND:VEVENT\r\n"
      "BEGIN:VEVENT\r\nUID:b\r\nSUMMARY:Lunch\r\nDTSTART:20261203T180000Z\r\nDURATION:PT1H\r\n"
      "LOCATION:https://acme.zoom.us/j/555\r\nEND:VEVENT\r\n"
      "BEGIN:VEVENT\r\nUID:c\r\nSUMMARY:Holiday\r\nDTSTART;VALUE=DATE:20261203\r\nEND:VEVENT\r\n");
  const auto events = Events(ics, Utc(2026, 12, 3, 0), Utc(2026, 12, 4, 0));
  ASSERT_EQ(events.size(), 2u);
  // 9:00 in Chicago is 15:00 UTC in December.
  EXPECT_EQ(events[0].title, "Design review, part 2");
  EXPECT_EQ(events[0].start, Utc(2026, 12, 3, 15));
  EXPECT_EQ(events[0].end, Utc(2026, 12, 3, 15, 30));
  ASSERT_TRUE(events[0].join);
  EXPECT_EQ(events[0].join->service, MeetingService::kGoogleMeet);
  EXPECT_EQ(events[1].start, Utc(2026, 12, 3, 18));
  EXPECT_EQ(events[1].end, Utc(2026, 12, 3, 19));
  EXPECT_EQ(events[1].join->service, MeetingService::kZoom);
}

TEST(AuxAppPreviewModelTest, UnfoldsLongLinesAndReadsWindowsZones) {
  const std::string ics = Calendar(
      "BEGIN:VEVENT\r\nUID:a\r\nSUMMARY:Quarterly\r\n  planning\r\n"
      "DTSTART;TZID=\"Pacific Standard Time\":20261203T080000\r\n"
      "DTEND;TZID=\"Pacific Standard Time\":20261203T090000\r\n"
      "X-MICROSOFT-SKYPETEAMSMEETINGURL:https://teams.microsoft.com/l/meetup-join/19%3a\r\n x/0\r\n"
      "END:VEVENT\r\n");
  const auto events = Events(ics, Utc(2026, 12, 3, 0), Utc(2026, 12, 4, 0));
  ASSERT_EQ(events.size(), 1u);
  EXPECT_EQ(events[0].title, "Quarterly planning");
  EXPECT_EQ(events[0].start, Utc(2026, 12, 3, 16));
  ASSERT_TRUE(events[0].join);
  EXPECT_EQ(events[0].join->url, GURL("https://teams.microsoft.com/l/meetup-join/19%3ax/0"));
}

TEST(AuxAppPreviewModelTest, ExpandsWeeklySeriesWithExceptionsAndMovedOccurrences) {
  // Monday, Wednesday and Friday at 10:00 New York from 2025-01-06; one
  // Wednesday is skipped and one Friday moved to the afternoon.
  const std::string ics = Calendar(
      "BEGIN:VEVENT\r\nUID:standup\r\nSUMMARY:Standup\r\n"
      "DTSTART;TZID=America/New_York:20250106T100000\r\nDTEND;TZID=America/New_York:20250106T101500\r\n"
      "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR\r\n"
      "EXDATE;TZID=America/New_York:20261202T100000\r\nEND:VEVENT\r\n"
      "BEGIN:VEVENT\r\nUID:standup\r\nSUMMARY:Standup (moved)\r\n"
      "RECURRENCE-ID;TZID=America/New_York:20261204T100000\r\n"
      "DTSTART;TZID=America/New_York:20261204T140000\r\nDTEND;TZID=America/New_York:20261204T141500\r\n"
      "END:VEVENT\r\n");
  const auto events = Events(ics, Utc(2026, 11, 30, 0), Utc(2026, 12, 5, 0));
  ASSERT_EQ(events.size(), 2u);
  // Monday 30 November at 15:00 UTC; Wednesday is excluded; Friday is moved.
  EXPECT_EQ(events[0].start, Utc(2026, 11, 30, 15));
  EXPECT_EQ(events[1].title, "Standup (moved)");
  EXPECT_EQ(events[1].start, Utc(2026, 12, 4, 19));
}

TEST(AuxAppPreviewModelTest, KeepsWallClockTimeAcrossDaylightSaving) {
  const std::string ics = Calendar(
      "BEGIN:VEVENT\r\nUID:d\r\nSUMMARY:Daily\r\nDTSTART;TZID=America/Chicago:20260701T090000\r\n"
      "DURATION:PT30M\r\nRRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR\r\nEND:VEVENT\r\n");
  // Summer (UTC-5) and winter (UTC-6) occurrences of the same 9:00 meeting.
  auto summer = Events(ics, Utc(2026, 7, 2, 0), Utc(2026, 7, 3, 0));
  ASSERT_EQ(summer.size(), 1u);
  EXPECT_EQ(summer[0].start, Utc(2026, 7, 2, 14));
  // Saturday 5 December has none; Monday 7 December has one.
  EXPECT_TRUE(Events(ics, Utc(2026, 12, 5, 12), Utc(2026, 12, 6, 6)).empty());
  auto winter = Events(ics, Utc(2026, 12, 7, 0), Utc(2026, 12, 8, 0));
  ASSERT_EQ(winter.size(), 1u);
  EXPECT_EQ(winter[0].start, Utc(2026, 12, 7, 15));
}

TEST(AuxAppPreviewModelTest, HonorsCountUntilAndMonthlyOrdinals) {
  const std::string ics = Calendar(
      "BEGIN:VEVENT\r\nUID:count\r\nSUMMARY:Three times\r\nDTSTART:20261201T120000Z\r\n"
      "DURATION:PT1H\r\nRRULE:FREQ=DAILY;COUNT=3\r\nEND:VEVENT\r\n"
      "BEGIN:VEVENT\r\nUID:until\r\nSUMMARY:Until Wednesday\r\nDTSTART:20261130T130000Z\r\n"
      "DURATION:PT1H\r\nRRULE:FREQ=DAILY;UNTIL=20261202T130000Z\r\nEND:VEVENT\r\n"
      "BEGIN:VEVENT\r\nUID:monthly\r\nSUMMARY:First Thursday\r\nDTSTART:20260101T170000Z\r\n"
      "DURATION:PT1H\r\nRRULE:FREQ=MONTHLY;BYDAY=1TH\r\nEND:VEVENT\r\n"
      "BEGIN:VEVENT\r\nUID:last\r\nSUMMARY:Last weekday\r\nDTSTART:20260130T200000Z\r\n"
      "DURATION:PT1H\r\nRRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1\r\nEND:VEVENT\r\n");
  const auto events = Events(ics, Utc(2026, 11, 29, 0), Utc(2026, 12, 6, 0));
  std::vector<std::string> titles;
  for (const auto& event : events) titles.push_back(event.title);
  // Three times: 1, 2 and 3 December at 12:00; until Wednesday: 30 November,
  // 1 and 2 December at 13:00; the last weekday of November, Monday the 30th,
  // at 20:00; the first Thursday, 3 December at 17:00.
  EXPECT_EQ(titles, (std::vector<std::string>{"Until Wednesday", "Last weekday", "Three times",
                                              "Until Wednesday", "Three times", "Until Wednesday",
                                              "Three times", "First Thursday"}));
  EXPECT_EQ(events.back().start, Utc(2026, 12, 3, 17));
}

TEST(AuxAppPreviewModelTest, LeavesOutCancelledDeclinedAndUnreadableSeries) {
  const std::string ics = Calendar(
      "BEGIN:VEVENT\r\nUID:x\r\nSUMMARY:Cancelled\r\nSTATUS:CANCELLED\r\n"
      "DTSTART:20261203T150000Z\r\nDTEND:20261203T160000Z\r\nEND:VEVENT\r\n"
      "BEGIN:VEVENT\r\nUID:y\r\nSUMMARY:Declined\r\nDTSTART:20261203T150000Z\r\nDTEND:20261203T160000Z\r\n"
      "ATTENDEE;CN=alex;PARTSTAT=DECLINED:mailto:alex@example.com\r\nEND:VEVENT\r\n"
      "BEGIN:VEVENT\r\nUID:z\r\nSUMMARY:Hourly\r\nDTSTART:20261203T150000Z\r\nDURATION:PT5M\r\n"
      "RRULE:FREQ=DAILY;BYHOUR=9,15\r\nEND:VEVENT\r\n"
      "BEGIN:VEVENT\r\nUID:w\r\nSUMMARY:Someone else declined\r\nDTSTART:20261203T150000Z\r\n"
      "DURATION:PT1H\r\nATTENDEE;PARTSTAT=DECLINED:mailto:other@example.com\r\nEND:VEVENT\r\n");
  const auto events = Events(ics, Utc(2026, 12, 3, 0), Utc(2026, 12, 4, 0));
  ASSERT_EQ(events.size(), 1u);
  EXPECT_EQ(events[0].title, "Someone else declined");
}

TEST(AuxAppPreviewModelTest, ShowsALongSeriesThatStartedBeforeTheWindow) {
  // Monday 09:00 to Friday 17:00 every week, from Monday 2 November: on
  // Thursday 3 December the week's occurrence began on Monday 30 November.
  const std::string ics = Calendar(
      "BEGIN:VEVENT\r\nUID:week\r\nSUMMARY:Offsite\r\nDTSTART:20261102T090000Z\r\n"
      "DTEND:20261106T170000Z\r\nRRULE:FREQ=WEEKLY\r\n"
      "X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij\r\nEND:VEVENT\r\n");
  const auto events = Events(ics, Utc(2026, 12, 3, 0), Utc(2026, 12, 4, 0));
  ASSERT_EQ(events.size(), 1u);
  EXPECT_EQ(events[0].start, Utc(2026, 11, 30, 9));
  EXPECT_EQ(events[0].end, Utc(2026, 12, 4, 17));
  ASSERT_TRUE(events[0].join);
  EXPECT_EQ(events[0].join->service, MeetingService::kGoogleMeet);
}

TEST(AuxAppPreviewModelTest, RefusesOversizedOrMalformedCalendars) {
  EXPECT_FALSE(ParseICalendar(std::string(kMaxCalendarBytes + 1, 'x'), Utc(2026, 1, 1, 0),
                              Utc(2027, 1, 1, 0)));
  EXPECT_TRUE(Events(Calendar("BEGIN:VEVENT\r\nDTSTART:2026-12-03\r\nEND:VEVENT\r\n"),
                     Utc(2026, 1, 1, 0), Utc(2027, 1, 1, 0)).empty());
}

TEST(AuxAppPreviewModelTest, StopsARuleThatNeverMatchesAtTheWindow) {
  // 30 February never comes. Ten thousand such series once walked every step
  // each; now each stops once its years pass the window, and the file reads.
  std::string events;
  for (int i = 0; i < 10000; ++i) {
    base::StrAppend(&events, {"BEGIN:VEVENT\r\nUID:never", base::NumberToString(i),
                              "\r\nSUMMARY:Never\r\nDTSTART:20200130T150000Z\r\nDURATION:PT1H\r\n"
                              "RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30\r\nEND:VEVENT\r\n"});
  }
  base::StrAppend(&events, {"BEGIN:VEVENT\r\nUID:real\r\nSUMMARY:Standup\r\n"
                            "DTSTART:20200106T150000Z\r\nDURATION:PT15M\r\n"
                            "RRULE:FREQ=DAILY\r\nEND:VEVENT\r\n"});
  const auto read = ParseICalendar(Calendar(events), Utc(2026, 12, 3, 0), Utc(2026, 12, 4, 0));
  ASSERT_TRUE(read);
  ASSERT_EQ(read->size(), 1u);
  EXPECT_EQ((*read)[0].title, "Standup");
  EXPECT_EQ((*read)[0].start, Utc(2026, 12, 3, 15));
}

TEST(AuxAppPreviewModelTest, LeavesOutHugeIntervalsWithoutOverflow) {
  const std::string ics = Calendar(
      "BEGIN:VEVENT\r\nUID:huge\r\nSUMMARY:Huge\r\nDTSTART:20261203T150000Z\r\nDURATION:PT1H\r\n"
      "RRULE:FREQ=YEARLY;INTERVAL=2147483647\r\nEND:VEVENT\r\n"
      "BEGIN:VEVENT\r\nUID:rare\r\nSUMMARY:Rare\r\nDTSTART:20261203T160000Z\r\nDURATION:PT1H\r\n"
      "RRULE:FREQ=MONTHLY;INTERVAL=1000\r\nEND:VEVENT\r\n"
      "BEGIN:VEVENT\r\nUID:old\r\nSUMMARY:Millennial\r\nDTSTART:19901203T170000Z\r\n"
      "DURATION:PT1H\r\nRRULE:FREQ=YEARLY;INTERVAL=1000;BYMONTH=12;BYMONTHDAY=3\r\nEND:VEVENT\r\n");
  const auto events = Events(ics, Utc(2026, 12, 3, 0), Utc(2026, 12, 4, 0));
  // Past kMaxRuleInterval the series is left out whole; at it, it reads, and
  // the next millennium's occurrence is past the window.
  ASSERT_EQ(events.size(), 1u);
  EXPECT_EQ(events[0].title, "Rare");
}

TEST(AuxAppPreviewModelTest, RefusesAFileThatWalksTooFar) {
  // A series with COUNT walks every day from its start; sixty daily ones from
  // 1971 pass the whole file's budget, and the file is refused, not cut short.
  std::string events;
  for (int i = 0; i < 60; ++i) {
    base::StrAppend(&events, {"BEGIN:VEVENT\r\nUID:long", base::NumberToString(i),
                              "\r\nSUMMARY:Long\r\nDTSTART:19710101T150000Z\r\nDURATION:PT1H\r\n"
                              "RRULE:FREQ=DAILY;COUNT=2000000000\r\nEND:VEVENT\r\n"});
  }
  EXPECT_FALSE(ParseICalendar(Calendar(events), Utc(2026, 12, 3, 0), Utc(2026, 12, 4, 0)));
}

TEST(AuxAppPreviewModelTest, ShowsUpcomingMeetingsOnceInOrder) {
  const base::Time now = Utc(2026, 12, 3, 15, 10);
  std::vector<CalendarEvent> events = {
      {"late", "Later", Utc(2026, 12, 3, 18), Utc(2026, 12, 3, 19), std::nullopt},
      {"now", "Now", Utc(2026, 12, 3, 15), Utc(2026, 12, 3, 15, 30), std::nullopt},
      {"over", "Over", Utc(2026, 12, 3, 14), Utc(2026, 12, 3, 15), std::nullopt},
      {"now", "Now", Utc(2026, 12, 3, 15), Utc(2026, 12, 3, 15, 30), std::nullopt},
      {"next", "Next", Utc(2026, 12, 3, 16), Utc(2026, 12, 3, 17), std::nullopt},
  };
  const auto upcoming = UpcomingMeetings(events, now, 2);
  ASSERT_EQ(upcoming.size(), 2u);
  EXPECT_EQ(upcoming[0].uid, "now");
  EXPECT_EQ(upcoming[1].uid, "next");
}

TEST(AuxAppPreviewModelTest, HintsTheMeetingNearestNow) {
  const base::Time now = Utc(2026, 12, 3, 15, 0);
  const CalendarEvent focus{"focus", "Focus", Utc(2026, 12, 3, 13), Utc(2026, 12, 3, 17),
                            std::nullopt};
  const CalendarEvent standup{"standup", "Standup", Utc(2026, 12, 3, 15, 5),
                              Utc(2026, 12, 3, 15, 20), std::nullopt};
  const CalendarEvent later{"later", "Later", Utc(2026, 12, 3, 15, 11), Utc(2026, 12, 3, 16),
                            std::nullopt};
  const CalendarEvent over{"over", "Over", Utc(2026, 12, 3, 14), Utc(2026, 12, 3, 15),
                           std::nullopt};
  // A meeting about to start outranks one under way for hours.
  EXPECT_EQ(HintMeeting({focus, standup, later, over}, now)->uid, "standup");
  // One just begun outranks one a few minutes off.
  const CalendarEvent begun{"begun", "Begun", Utc(2026, 12, 3, 14, 58), Utc(2026, 12, 3, 15, 30),
                            std::nullopt};
  EXPECT_EQ(HintMeeting({standup, begun}, now)->uid, "begun");
  // Under way with nothing nearer: it is the hint.
  EXPECT_EQ(HintMeeting({focus, later}, now)->uid, "focus");
  // Over, or more than ten minutes off: none.
  EXPECT_FALSE(HintMeeting({later, over}, now));
  EXPECT_EQ(HintMeeting({later}, Utc(2026, 12, 3, 15, 1))->uid, "later");
}

TEST(AuxAppPreviewModelTest, ReadsMeetingsFromMacCalendarEvents) {
  const base::Time from = Utc(2026, 12, 3, 14);
  const base::Time to = Utc(2026, 12, 5, 0);
  auto event = [](std::string uid, int hour) {
    MacEvent event;
    event.uid = uid;
    event.title = uid;
    event.start = Utc(2026, 12, 3, hour);
    event.end = Utc(2026, 12, 3, hour, 30);
    return event;
  };
  MacEvent meet = event("meet", 16);
  meet.notes = "Join with Google Meet: https://meet.google.com/abc-defg-hij\nOr dial in";
  meet.attendees = {"Alice <alice@example.com>", "Bob"};
  meet.series_id = "weekly-sync-series";
  MacEvent teams = event("teams", 15);
  teams.location = "Microsoft Teams Meeting";
  teams.notes =
      "Join: <https://teams.microsoft.com/l/meetup-join/19%3ameeting_a/0?context=x>";
  MacEvent zoom = event("zoom", 17);
  // The event's own URL comes before its notes.
  zoom.url = "https://example.zoom.us/j/123456789?pwd=abc";
  zoom.notes = "https://meet.google.com/abc-defg-hij";
  MacEvent webex = event("webex", 18);
  webex.structured_location = "https://acme.webex.com/meet/alex";
  MacEvent room = event("room", 19);
  room.location = "Room 4";
  room.url = "https://example.com/agenda";
  MacEvent all_day = event("all-day", 15);
  all_day.all_day = true;
  MacEvent cancelled = event("cancelled", 15);
  cancelled.cancelled = true;
  MacEvent declined = event("declined", 15);
  declined.declined = true;
  MacEvent before = event("before", 12);
  MacEvent empty = event("empty", 20);
  empty.end = empty.start;

  const auto meetings = MeetingsFromMacEvents(
      {meet, teams, zoom, webex, room, all_day, cancelled, declined, before, empty}, from, to);
  ASSERT_EQ(meetings.size(), 5u);
  EXPECT_EQ(meetings[0].uid, "teams");
  EXPECT_EQ(meetings[0].join->service, MeetingService::kTeams);
  EXPECT_EQ(meetings[1].uid, "meet");
  EXPECT_EQ(meetings[1].join->url, GURL("https://meet.google.com/abc-defg-hij"));
  EXPECT_EQ(meetings[1].attendees.size(), 2u);
  EXPECT_EQ(meetings[1].attendees[0], "Alice <alice@example.com>");
  EXPECT_EQ(meetings[1].series_id, "weekly-sync-series");
  EXPECT_EQ(meetings[2].uid, "zoom");
  EXPECT_EQ(meetings[2].join->service, MeetingService::kZoom);
  EXPECT_EQ(meetings[3].uid, "webex");
  EXPECT_EQ(meetings[3].join->service, MeetingService::kWebex);
  EXPECT_EQ(meetings[4].uid, "room");
  EXPECT_FALSE(meetings[4].join);
  EXPECT_EQ(meetings[4].start, Utc(2026, 12, 3, 19));
}

TEST(AuxAppPreviewModelTest, ShowsAMeetingInTwoSourcesOnce) {
  const base::Time now = Utc(2026, 12, 3, 15);
  MacEvent mac;
  mac.uid = "abc@google.com";
  mac.title = "Review";
  mac.start = Utc(2026, 12, 3, 16);
  mac.end = Utc(2026, 12, 3, 17);
  auto events = MeetingsFromMacEvents({mac}, now, now + base::Days(1));
  events.push_back({"abc@google.com", "Review", mac.start, mac.end, std::nullopt});
  EXPECT_EQ(UpcomingMeetings(events, now, 3).size(), 1u);
}

TEST(AuxAppPreviewModelTest, CountsDownTheLastHour) {
  const base::Time now = Utc(2026, 12, 3, 15, 0);
  CalendarEvent event{"a", "A", now + base::Seconds(4 * 60 + 1), now + base::Hours(1), std::nullopt};
  EXPECT_EQ(CountdownTo(event, now).when, When::kMinutes);
  EXPECT_EQ(CountdownTo(event, now).minutes, 5);
  event.start = now - base::Minutes(1);
  EXPECT_EQ(CountdownTo(event, now).when, When::kNow);
  const base::Time morning = base::Time::Now().LocalMidnight() + base::Hours(8);
  event.start = morning + base::Hours(3);
  EXPECT_EQ(CountdownTo(event, morning).when, When::kToday);
  event.start = morning + base::Hours(25);
  EXPECT_EQ(CountdownTo(event, morning).when, When::kTomorrow);
  event.start = morning + base::Hours(73);
  EXPECT_EQ(CountdownTo(event, morning).when, When::kLater);
}

TEST(AuxAppPreviewModelTest, ReadsGmailsFeed) {
  // The data decoder's shape for:
  // <feed><fullcount>12</fullcount><entry><title>Lunch?</title><issued>…</issued>
  // <author><name>Jane</name><email>jane@example.com</email></author></entry>…</feed>
  const auto feed = base::JSONReader::Read(R"({"type": "element", "tag": "feed", "children": [
    {"type": "element", "tag": "title", "children": [{"type": "text", "text": "Gmail - Inbox"}]},
    {"type": "element", "tag": "fullcount", "children": [{"type": "text", "text": "12"}]},
    {"type": "element", "tag": "entry", "children": [
      {"type": "element", "tag": "title", "children": [{"type": "text", "text": " Lunch? "}]},
      {"type": "element", "tag": "issued", "children": [{"type": "text", "text": "2026-12-02T20:15:00Z"}]},
      {"type": "element", "tag": "author", "children": [
        {"type": "element", "tag": "name", "children": [{"type": "text", "text": "Jane"}]},
        {"type": "element", "tag": "email", "children": [{"type": "text", "text": "jane@example.com"}]}]}]},
    {"type": "element", "tag": "entry", "children": [
      {"type": "element", "tag": "title", "children": [{"type": "cdata", "text": "Invoice"}]},
      {"type": "element", "tag": "author", "children": [
        {"type": "element", "tag": "email", "children": [{"type": "text", "text": "billing@example.com"}]}]}]},
    {"type": "element", "tag": "entry", "children": []}]})", base::JSON_PARSE_RFC);
  ASSERT_TRUE(feed);
  const auto summary = ParseGmailFeed(*feed, 2);
  ASSERT_TRUE(summary);
  EXPECT_EQ(summary->unread, 12);
  ASSERT_EQ(summary->latest.size(), 2u);
  EXPECT_EQ(summary->latest[0], (MailMessage{"Jane", "Lunch?", Utc(2026, 12, 2, 20, 15)}));
  EXPECT_EQ(summary->latest[1].sender, "billing@example.com");
  EXPECT_FALSE(ParseGmailFeed(base::Value(base::DictValue().Set("type", "element").Set("tag", "html")), 3));
  EXPECT_EQ(GmailFeedUrl(1), GURL("https://mail.google.com/mail/u/1/feed/atom"));
}

TEST(AuxAppPreviewModelTest, ReadsTheCalendarsName) {
  EXPECT_EQ(CalendarName(Calendar("", "Team\\, shared")), "Team, shared");
  EXPECT_EQ(CalendarName("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n"), "");
}

TEST(AuxAppPreviewModelTest, ReadsUnreadCountsFromTitles) {
  EXPECT_EQ(UnreadFromTitle(u"Inbox (12) - me@example.com - Gmail"), 12);
  EXPECT_EQ(UnreadFromTitle(u"(3) Inbox | me | Proton Mail"), 3);
  EXPECT_EQ(UnreadFromTitle(u"Mail (beta) (0) - Fastmail"), 0);
  EXPECT_EQ(UnreadFromTitle(u"Mail - Outlook"), std::nullopt);
  EXPECT_EQ(UnreadFromTitle(u"Inbox (12"), std::nullopt);
}

TEST(AuxAppPreviewModelTest, AcceptsCalendarAddressesOverHttpsOnly) {
  EXPECT_EQ(CalendarFeedUrl("  webcal://p01-caldav.icloud.com/published/2/abc "),
            GURL("https://p01-caldav.icloud.com/published/2/abc"));
  EXPECT_EQ(CalendarFeedUrl("https://calendar.google.com/calendar/ical/x/private-y/basic.ics"),
            GURL("https://calendar.google.com/calendar/ical/x/private-y/basic.ics"));
  EXPECT_FALSE(CalendarFeedUrl("http://example.com/a.ics"));
  EXPECT_FALSE(CalendarFeedUrl("file:///Users/fixture/a.ics"));
  EXPECT_FALSE(CalendarFeedUrl("not a url"));
}

}  // namespace
}  // namespace aux::app_preview
