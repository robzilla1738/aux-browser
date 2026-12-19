// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_app_preview_model.h"

#include <algorithm>
#include <array>
#include <cstdint>
#include <iterator>
#include <map>
#include <memory>
#include <set>
#include <tuple>
#include <utility>

#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "third_party/icu/source/common/unicode/unistr.h"
#include "third_party/icu/source/i18n/unicode/gregocal.h"
#include "third_party/icu/source/i18n/unicode/timezone.h"

namespace aux::app_preview {
namespace {

// --- Web apps -------------------------------------------------------------

bool PathIs(const GURL& url, std::string_view prefix) {
  const std::string_view path = url.path();
  return path == prefix || (path.starts_with(prefix) && path.size() > prefix.size() &&
                            path[prefix.size()] == '/');
}

// --- Meeting addresses ----------------------------------------------------

bool IsMeetCode(std::string_view segment) {
  // Meet's codes are three, four and three lowercase letters: abc-defg-hij.
  if (segment.size() != 12 || segment[3] != '-' || segment[8] != '-') return false;
  for (size_t i = 0; i < segment.size(); ++i) {
    if (i == 3 || i == 8) continue;
    if (!base::IsAsciiLower(segment[i])) return false;
  }
  return true;
}

bool HostIsOrUnder(const GURL& url, std::string_view domain) {
  const std::string_view host = url.host();
  return host == domain ||
         (host.size() > domain.size() && host.ends_with(domain) &&
          host[host.size() - domain.size() - 1] == '.');
}

// Where an address in free text ends: whitespace, or the brackets and quotes
// that wrap one ("<https://…>", "(https://…)"), and trailing punctuation.
bool EndsAddress(char c) {
  return base::IsAsciiWhitespace(c) || c == '<' || c == '>' || c == '"' || c == '\'' ||
         c == '(' || c == ')' || c == '[' || c == ']' || c == '{' || c == '}' || c == '\\';
}

// --- Civil time -------------------------------------------------------------

struct Civil {
  int year = 1970, month = 1, day = 1, hour = 0, minute = 0, second = 0;
  auto Tie() const { return std::tie(year, month, day, hour, minute, second); }
  bool operator<(const Civil& other) const { return Tie() < other.Tie(); }
  bool operator==(const Civil& other) const { return Tie() == other.Tie(); }
};

// Days since 1970-01-01 of a proleptic Gregorian date (Howard Hinnant's
// days_from_civil), and back.
int64_t DaysFromCivil(int64_t y, int m, int d) {
  y -= m <= 2;
  const int64_t era = (y >= 0 ? y : y - 399) / 400;
  const int64_t yoe = y - era * 400;
  const int64_t doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
  const int64_t doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  return era * 146097 + doe - 719468;
}
void CivilFromDays(int64_t z, int& year, int& month, int& day) {
  z += 719468;
  const int64_t era = (z >= 0 ? z : z - 146096) / 146097;
  const int64_t doe = z - era * 146097;
  const int64_t yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
  const int64_t doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  const int64_t mp = (5 * doy + 2) / 153;
  day = static_cast<int>(doy - (153 * mp + 2) / 5 + 1);
  month = static_cast<int>(mp < 10 ? mp + 3 : mp - 9);
  year = static_cast<int>(yoe + era * 400 + (month <= 2));
}
// 0 is Sunday, as iCalendar's SU.
int Weekday(int64_t days) {
  return static_cast<int>(((days % 7) + 7 + 4) % 7);
}
int DaysInMonth(int64_t year, int month) {
  return static_cast<int>(DaysFromCivil(month == 12 ? year + 1 : year, month == 12 ? 1 : month + 1, 1) -
                          DaysFromCivil(year, month, 1));
}

// --- iCalendar --------------------------------------------------------------

struct Property {
  std::string name;
  std::map<std::string, std::string> params;
  std::string value;
};

// A content line: NAME *(";" PARAM "=" VALUE) ":" VALUE, with quoted
// parameter values that may hold ':' and ';'.
std::optional<Property> ParseContentLine(std::string_view line) {
  Property property;
  size_t i = 0;
  while (i < line.size() && line[i] != ';' && line[i] != ':') ++i;
  if (i == 0 || i == line.size()) return std::nullopt;
  property.name = base::ToUpperASCII(line.substr(0, i));
  while (i < line.size() && line[i] == ';') {
    const size_t key_start = ++i;
    while (i < line.size() && line[i] != '=' && line[i] != ';' && line[i] != ':') ++i;
    if (i == line.size() || line[i] != '=') return std::nullopt;
    std::string key = base::ToUpperASCII(line.substr(key_start, i - key_start));
    ++i;
    std::string value;
    // A list of values, each quoted or not; only the whole is kept.
    while (i < line.size()) {
      if (line[i] == '"') {
        const size_t close = line.find('"', i + 1);
        if (close == std::string_view::npos) return std::nullopt;
        value.append(line.substr(i + 1, close - i - 1));
        i = close + 1;
      } else {
        const size_t start = i;
        while (i < line.size() && line[i] != ',' && line[i] != ';' && line[i] != ':') ++i;
        value.append(line.substr(start, i - start));
      }
      if (i < line.size() && line[i] == ',') {
        value.push_back(',');
        ++i;
        continue;
      }
      break;
    }
    property.params[std::move(key)] = std::move(value);
  }
  if (i == line.size() || line[i] != ':') return std::nullopt;
  property.value = std::string(line.substr(i + 1));
  return property;
}

// TEXT values escape their commas, semicolons, backslashes and new lines.
std::string UnescapeText(std::string_view text) {
  std::string out;
  out.reserve(text.size());
  for (size_t i = 0; i < text.size(); ++i) {
    if (text[i] != '\\' || i + 1 == text.size()) {
      out.push_back(text[i]);
      continue;
    }
    const char next = text[++i];
    out.push_back(next == 'n' || next == 'N' ? '\n' : next);
  }
  return out;
}

bool ParseDigits(std::string_view text, int& out) {
  if (text.empty() || !std::ranges::all_of(text, base::IsAsciiDigit<char>)) return false;
  return base::StringToInt(text, &out);
}

// A DATE (YYYYMMDD) or DATE-TIME (YYYYMMDDTHHMMSS, Z for UTC) value.
struct DateValue {
  Civil local;
  std::string tzid;
  bool utc = false;
  bool date_only = false;
};
std::optional<DateValue> ParseDateValue(std::string_view text, const Property& property) {
  DateValue value;
  const auto tzid = property.params.find("TZID");
  if (tzid != property.params.end()) value.tzid = tzid->second;
  if (text.size() == 8) {
    value.date_only = true;
  } else if (text.size() == 15 || (text.size() == 16 && text.back() == 'Z')) {
    if (text[8] != 'T') return std::nullopt;
    value.utc = text.size() == 16;
    if (!ParseDigits(text.substr(9, 2), value.local.hour) ||
        !ParseDigits(text.substr(11, 2), value.local.minute) ||
        !ParseDigits(text.substr(13, 2), value.local.second)) {
      return std::nullopt;
    }
  } else {
    return std::nullopt;
  }
  if (!ParseDigits(text.substr(0, 4), value.local.year) ||
      !ParseDigits(text.substr(4, 2), value.local.month) ||
      !ParseDigits(text.substr(6, 2), value.local.day)) {
    return std::nullopt;
  }
  const Civil& c = value.local;
  if (c.month < 1 || c.month > 12 || c.day < 1 || c.day > DaysInMonth(c.year, c.month) ||
      c.hour > 23 || c.minute > 59 || c.second > 60) {
    return std::nullopt;
  }
  return value;
}
std::vector<DateValue> ParseDateList(const Property& property) {
  std::vector<DateValue> values;
  for (std::string_view item : base::SplitStringPiece(property.value, ",", base::TRIM_WHITESPACE,
                                                      base::SPLIT_WANT_NONEMPTY)) {
    if (auto value = ParseDateValue(item, property)) values.push_back(*value);
  }
  return values;
}

// A DURATION value: [+]P(nW | nDTnHnMnS), as an event's length.
std::optional<base::TimeDelta> ParseDuration(std::string_view text) {
  if (!text.empty() && text.front() == '+') text.remove_prefix(1);
  if (text.empty() || text.front() != 'P') return std::nullopt;
  text.remove_prefix(1);
  base::TimeDelta total;
  bool in_time = false, any = false;
  int number = -1;
  for (char c : text) {
    if (base::IsAsciiDigit(c)) {
      number = (number < 0 ? 0 : number) * 10 + (c - '0');
      if (number > 1000000) return std::nullopt;
      continue;
    }
    if (c == 'T') { in_time = true; continue; }
    if (number < 0) return std::nullopt;
    if (c == 'W' && !in_time) total += base::Days(7 * number);
    else if (c == 'D' && !in_time) total += base::Days(number);
    else if (c == 'H' && in_time) total += base::Hours(number);
    else if (c == 'M' && in_time) total += base::Minutes(number);
    else if (c == 'S' && in_time) total += base::Seconds(number);
    else return std::nullopt;
    number = -1;
    any = true;
  }
  return any && number < 0 ? std::make_optional(total) : std::nullopt;
}

// Time zones by TZID: IANA names, Windows names (as Outlook writes them), and
// none for floating times, which are the Mac's own.
class Zones {
 public:
  std::optional<base::Time> ToUtc(const Civil& local, const std::string& tzid, bool utc) {
    if (utc) {
      base::Time::Exploded exploded = {};
      exploded.year = local.year;
      exploded.month = local.month;
      exploded.day_of_month = local.day;
      exploded.hour = local.hour;
      exploded.minute = local.minute;
      exploded.second = std::min(local.second, 59);
      base::Time time;
      if (!base::Time::FromUTCExploded(exploded, &time)) return std::nullopt;
      return time;
    }
    icu::Calendar* calendar = CalendarFor(tzid);
    if (!calendar) return std::nullopt;
    UErrorCode status = U_ZERO_ERROR;
    calendar->clear();
    calendar->set(local.year, local.month - 1, local.day, local.hour, local.minute,
                  std::min(local.second, 59));
    const UDate millis = calendar->getTime(status);
    if (U_FAILURE(status)) return std::nullopt;
    return base::Time::FromMillisecondsSinceUnixEpoch(millis);
  }

 private:
  icu::Calendar* CalendarFor(const std::string& tzid) {
    auto found = calendars_.find(tzid);
    if (found != calendars_.end()) return found->second.get();
    std::unique_ptr<icu::TimeZone> zone;
    if (tzid.empty()) {
      zone.reset(icu::TimeZone::createDefault());
    } else {
      const icu::UnicodeString id = icu::UnicodeString::fromUTF8(tzid);
      zone.reset(icu::TimeZone::createTimeZone(id));
      if (*zone == icu::TimeZone::getUnknown()) {
        UErrorCode status = U_ZERO_ERROR;
        icu::UnicodeString mapped;
        icu::TimeZone::getIDForWindowsID(id, nullptr, mapped, status);
        zone.reset(U_SUCCESS(status) && !mapped.isEmpty() ? icu::TimeZone::createTimeZone(mapped)
                                                          : nullptr);
        if (zone && *zone == icu::TimeZone::getUnknown()) zone.reset();
      }
    }
    std::unique_ptr<icu::Calendar> calendar;
    if (zone) {
      UErrorCode status = U_ZERO_ERROR;
      calendar = std::make_unique<icu::GregorianCalendar>(zone.release(), status);
      if (U_FAILURE(status)) calendar.reset();
    }
    // An unknown zone is remembered as one, so its events are left out once.
    return (calendars_[tzid] = std::move(calendar)).get();
  }
  std::map<std::string, std::unique_ptr<icu::Calendar>> calendars_;
};

enum class Frequency { kDaily, kWeekly, kMonthly, kYearly };
struct ByDay {
  int weekday;  // 0 is Sunday.
  int ordinal;  // 0 for every one; -1 for the last, 2 for the second.
};
struct Rule {
  Frequency frequency = Frequency::kDaily;
  int interval = 1;
  std::optional<int> count;
  std::optional<DateValue> until;
  std::vector<ByDay> by_day;
  std::vector<int> by_month_day;
  std::vector<int> by_month;
  std::vector<int> by_set_pos;
  int week_start = 1;  // Monday.
};

int WeekdayCode(std::string_view code) {
  static constexpr std::array<std::string_view, 7> kCodes = {"SU", "MO", "TU", "WE", "TH", "FR", "SA"};
  const auto found = std::ranges::find(kCodes, code);
  return found == kCodes.end() ? -1 : static_cast<int>(found - kCodes.begin());
}

bool ParseIntList(std::string_view text, int low, int high, std::vector<int>& out) {
  for (std::string_view item : base::SplitStringPiece(text, ",", base::TRIM_WHITESPACE,
                                                      base::SPLIT_WANT_ALL)) {
    int number = 0;
    if (!base::StringToInt(item, &number) || number == 0 || number < low || number > high) return false;
    out.push_back(number);
  }
  return !out.empty();
}

// Null for a rule this reader can't expand exactly: its series is left out.
std::optional<Rule> ParseRule(std::string_view text, const Property& property) {
  Rule rule;
  bool has_frequency = false;
  for (std::string_view part : base::SplitStringPiece(text, ";", base::TRIM_WHITESPACE,
                                                      base::SPLIT_WANT_NONEMPTY)) {
    const size_t equals = part.find('=');
    if (equals == std::string_view::npos) return std::nullopt;
    const std::string key = base::ToUpperASCII(part.substr(0, equals));
    const std::string value = base::ToUpperASCII(part.substr(equals + 1));
    if (key == "FREQ") {
      has_frequency = true;
      if (value == "DAILY") rule.frequency = Frequency::kDaily;
      else if (value == "WEEKLY") rule.frequency = Frequency::kWeekly;
      else if (value == "MONTHLY") rule.frequency = Frequency::kMonthly;
      else if (value == "YEARLY") rule.frequency = Frequency::kYearly;
      else return std::nullopt;  // Hourly and finer: never a meeting series.
    } else if (key == "INTERVAL") {
      if (!base::StringToInt(value, &rule.interval) || rule.interval < 1 ||
          rule.interval > kMaxRuleInterval) {
        return std::nullopt;
      }
    } else if (key == "COUNT") {
      int count = 0;
      if (!base::StringToInt(value, &count) || count < 1) return std::nullopt;
      rule.count = count;
    } else if (key == "UNTIL") {
      Property until_property;
      // UNTIL is in the same zone as DTSTART, or UTC.
      until_property.params = property.params;
      rule.until = ParseDateValue(value, until_property);
      if (!rule.until) return std::nullopt;
    } else if (key == "BYDAY") {
      for (std::string_view item : base::SplitStringPiece(value, ",", base::TRIM_WHITESPACE,
                                                          base::SPLIT_WANT_ALL)) {
        if (item.size() < 2) return std::nullopt;
        const int weekday = WeekdayCode(item.substr(item.size() - 2));
        int ordinal = 0;
        const std::string_view number = item.substr(0, item.size() - 2);
        if (weekday < 0 || (!number.empty() && (!base::StringToInt(number, &ordinal) ||
                                                ordinal == 0 || ordinal < -53 || ordinal > 53))) {
          return std::nullopt;
        }
        rule.by_day.push_back({weekday, ordinal});
      }
    } else if (key == "BYMONTHDAY") {
      if (!ParseIntList(value, -31, 31, rule.by_month_day)) return std::nullopt;
    } else if (key == "BYMONTH") {
      if (!ParseIntList(value, 1, 12, rule.by_month)) return std::nullopt;
    } else if (key == "BYSETPOS") {
      if (!ParseIntList(value, -366, 366, rule.by_set_pos)) return std::nullopt;
    } else if (key == "WKST") {
      rule.week_start = WeekdayCode(value);
      if (rule.week_start < 0) return std::nullopt;
    } else {
      // BYHOUR, BYMINUTE, BYSECOND, BYYEARDAY, BYWEEKNO and anything newer.
      return std::nullopt;
    }
  }
  if (!has_frequency) return std::nullopt;
  const bool ordinals = std::ranges::any_of(rule.by_day, [](const ByDay& d) { return d.ordinal != 0; });
  // Ordinal weekdays count within a month: monthly, or yearly by month.
  if (ordinals && !(rule.frequency == Frequency::kMonthly ||
                    (rule.frequency == Frequency::kYearly && !rule.by_month.empty()))) {
    return std::nullopt;
  }
  if (rule.frequency == Frequency::kWeekly && !rule.by_month_day.empty()) return std::nullopt;
  return rule;
}

// The days of one month a monthly (or yearly-by-month) rule picks, ascending.
std::vector<int64_t> MonthDays(const Rule& rule, int64_t year, int month, int start_day_of_month) {
  const int length = DaysInMonth(year, month);
  const int64_t first = DaysFromCivil(year, month, 1);
  std::set<int64_t> by_month_day;
  for (int day : rule.by_month_day) {
    const int resolved = day > 0 ? day : length + day + 1;
    if (resolved >= 1 && resolved <= length) by_month_day.insert(first + resolved - 1);
  }
  std::set<int64_t> by_day;
  for (const ByDay& d : rule.by_day) {
    const int first_weekday = (d.weekday - Weekday(first) + 7) % 7;
    std::vector<int64_t> all;
    for (int offset = first_weekday; offset < length; offset += 7) all.push_back(first + offset);
    if (d.ordinal == 0) {
      by_day.insert(all.begin(), all.end());
    } else {
      const int index = d.ordinal > 0 ? d.ordinal - 1 : static_cast<int>(all.size()) + d.ordinal;
      if (index >= 0 && index < static_cast<int>(all.size())) by_day.insert(all[index]);
    }
  }
  std::vector<int64_t> days;
  if (!rule.by_month_day.empty() && !rule.by_day.empty()) {
    std::ranges::set_intersection(by_month_day, by_day, std::back_inserter(days));
  } else if (!rule.by_month_day.empty()) {
    days.assign(by_month_day.begin(), by_month_day.end());
  } else if (!rule.by_day.empty()) {
    days.assign(by_day.begin(), by_day.end());
  } else if (start_day_of_month <= length) {
    days.push_back(first + start_day_of_month - 1);
  }
  return days;
}

std::vector<int64_t> ApplySetPos(const Rule& rule, std::vector<int64_t> days) {
  if (rule.by_set_pos.empty()) return days;
  std::set<int64_t> picked;
  const int size = static_cast<int>(days.size());
  for (int position : rule.by_set_pos) {
    const int index = position > 0 ? position - 1 : size + position;
    if (index >= 0 && index < size) picked.insert(days[index]);
  }
  return {picked.begin(), picked.end()};
}

bool MonthAllowed(const Rule& rule, int month) {
  return rule.by_month.empty() || std::ranges::contains(rule.by_month, month);
}

// The first day of a period: none of the days it yields comes before it.
int64_t PeriodStart(const Rule& rule, int64_t period, int64_t start_days, const Civil& start) {
  switch (rule.frequency) {
    case Frequency::kDaily:
      return start_days + period * rule.interval;
    case Frequency::kWeekly:
      return start_days - (Weekday(start_days) - rule.week_start + 7) % 7 +
             period * 7 * rule.interval;
    case Frequency::kMonthly: {
      const int64_t index = (int64_t{start.year} * 12 + start.month - 1) + period * rule.interval;
      return DaysFromCivil(index / 12, static_cast<int>(index % 12) + 1, 1);
    }
    case Frequency::kYearly:
      return DaysFromCivil(start.year + period * rule.interval, 1, 1);
  }
}

// For a series without COUNT, a period a little before the one holding
// `day`: the periods before it end before `day`, and none needs counting.
int64_t PeriodBefore(const Rule& rule, int64_t day, int64_t start_days, const Civil& start) {
  if (day <= start_days) return 0;
  int year, month, day_of_month;
  CivilFromDays(day, year, month, day_of_month);
  int64_t periods = 0;
  switch (rule.frequency) {
    case Frequency::kDaily:
      periods = (day - start_days) / rule.interval;
      break;
    case Frequency::kWeekly:
      periods = (day - start_days) / (int64_t{7} * rule.interval);
      break;
    case Frequency::kMonthly:
      periods = ((int64_t{year} - start.year) * 12 + month - start.month) / rule.interval;
      break;
    case Frequency::kYearly:
      periods = (int64_t{year} - start.year) / rule.interval;
      break;
  }
  return std::max<int64_t>(0, periods - 1);
}

// One period's candidate days, ascending: a day, a week, a month or a year.
std::vector<int64_t> PeriodDays(const Rule& rule, int64_t period, int64_t start_days,
                                const Civil& start) {
  std::vector<int64_t> days;
  switch (rule.frequency) {
    case Frequency::kDaily: {
      const int64_t day = start_days + period * rule.interval;
      int y, m, d;
      CivilFromDays(day, y, m, d);
      const bool weekday_ok = rule.by_day.empty() ||
          std::ranges::any_of(rule.by_day, [&](const ByDay& b) { return b.weekday == Weekday(day); });
      const bool month_day_ok = rule.by_month_day.empty() ||
          std::ranges::any_of(rule.by_month_day, [&](int md) {
            return md == d || md == d - DaysInMonth(y, m) - 1;
          });
      if (weekday_ok && month_day_ok && MonthAllowed(rule, m)) days.push_back(day);
      break;
    }
    case Frequency::kWeekly: {
      const int64_t week = start_days - (Weekday(start_days) - rule.week_start + 7) % 7 +
                           period * 7 * rule.interval;
      std::set<int64_t> set;
      if (rule.by_day.empty()) {
        set.insert(week + (Weekday(start_days) - rule.week_start + 7) % 7);
      } else {
        for (const ByDay& b : rule.by_day) set.insert(week + (b.weekday - rule.week_start + 7) % 7);
      }
      for (int64_t day : set) {
        int y, m, d;
        CivilFromDays(day, y, m, d);
        if (MonthAllowed(rule, m)) days.push_back(day);
      }
      days = ApplySetPos(rule, std::move(days));
      break;
    }
    case Frequency::kMonthly: {
      const int64_t index = (int64_t{start.year} * 12 + start.month - 1) + period * rule.interval;
      const int64_t year = index / 12;
      const int month = static_cast<int>(index % 12) + 1;
      if (MonthAllowed(rule, month)) days = ApplySetPos(rule, MonthDays(rule, year, month, start.day));
      break;
    }
    case Frequency::kYearly: {
      const int64_t year = start.year + period * rule.interval;
      std::vector<int> months = rule.by_month;
      if (months.empty()) months.push_back(start.month);
      std::ranges::sort(months);
      for (int month : months) {
        // A yearly rule with no day parts repeats on DTSTART's day.
        for (int64_t day : MonthDays(rule, year, month, start.day)) days.push_back(day);
      }
      days = ApplySetPos(rule, std::move(days));
      break;
    }
  }
  return days;
}

struct RawEvent {
  std::string uid;
  std::string title;
  std::optional<DateValue> start;
  std::optional<DateValue> end;
  std::optional<base::TimeDelta> duration;
  std::optional<Rule> rule;
  bool unsupported_rule = false;
  std::vector<DateValue> exdates;
  std::vector<DateValue> rdates;
  std::optional<DateValue> recurrence_id;
  bool cancelled = false;
  bool declined_by_owner = false;
  std::vector<std::string> attendees;
  std::vector<std::string> attendees_declined;
  std::optional<MeetingLink> conference;
  std::string url, location, description;
};

std::optional<MeetingLink> JoinLinkOf(const RawEvent& event) {
  if (event.conference) return event.conference;
  for (const std::string* text : {&event.url, &event.location, &event.description}) {
    if (auto link = FindMeetingLink(*text)) return link;
  }
  return std::nullopt;
}

void ReadProperty(const Property& property, RawEvent& event) {
  const std::string& name = property.name;
  if (name == "UID") {
    event.uid = property.value;
  } else if (name == "SUMMARY") {
    event.title = UnescapeText(property.value);
  } else if (name == "DTSTART") {
    event.start = ParseDateValue(property.value, property);
  } else if (name == "DTEND") {
    event.end = ParseDateValue(property.value, property);
  } else if (name == "DURATION") {
    event.duration = ParseDuration(property.value);
  } else if (name == "RRULE") {
    // UNTIL without a zone takes DTSTART's, set once the event is read whole.
    event.rule = ParseRule(property.value, property);
    event.unsupported_rule = !event.rule;
  } else if (name == "EXDATE") {
    for (auto& value : ParseDateList(property)) event.exdates.push_back(value);
  } else if (name == "RDATE") {
    const auto type = property.params.find("VALUE");
    if (type == property.params.end() || type->second != "PERIOD") {
      for (auto& value : ParseDateList(property)) event.rdates.push_back(value);
    }
  } else if (name == "RECURRENCE-ID") {
    event.recurrence_id = ParseDateValue(property.value, property);
  } else if (name == "STATUS") {
    event.cancelled = base::EqualsCaseInsensitiveASCII(property.value, "CANCELLED");
  } else if (name == "ATTENDEE") {
    std::string address = property.value;
    if (base::StartsWith(address, "mailto:", base::CompareCase::INSENSITIVE_ASCII))
      address.erase(0, 7);
    const std::string lower_address = base::ToLowerASCII(address);
    const auto status = property.params.find("PARTSTAT");
    const bool declined =
        status != property.params.end() && base::EqualsCaseInsensitiveASCII(status->second, "DECLINED");
    if (declined) {
      event.attendees_declined.push_back(lower_address);
    } else if (event.attendees.size() < 50) {
      const auto cutype = property.params.find("CUTYPE");
      const bool is_resource =
          cutype != property.params.end() &&
          (base::EqualsCaseInsensitiveASCII(cutype->second, "ROOM") ||
           base::EqualsCaseInsensitiveASCII(cutype->second, "RESOURCE"));
      if (!is_resource) {
        const auto cn = property.params.find("CN");
        std::string label;
        if (cn != property.params.end() && !cn->second.empty()) {
          label = UnescapeText(cn->second);
          if (!address.empty() && !base::EqualsCaseInsensitiveASCII(label, address) &&
              label.find('@') == std::string::npos) {
            label += " <" + address + ">";
          }
        } else {
          label = address;
        }
        if (!label.empty() && !std::ranges::contains(event.attendees, label)) {
          event.attendees.push_back(std::move(label));
        }
      }
    }
  } else if (name == "CONFERENCE" || name == "X-GOOGLE-CONFERENCE" ||
             name == "X-MICROSOFT-SKYPETEAMSMEETINGURL" ||
             name == "X-MICROSOFT-ONLINEMEETINGEXTERNALLINK") {
    if (!event.conference) {
      const GURL url(property.value);
      if (auto service = url.is_valid() ? MeetingServiceOf(url) : std::nullopt) {
        event.conference = MeetingLink{*service, url};
      }
    }
  } else if (name == "URL") {
    event.url = property.value;
  } else if (name == "LOCATION") {
    event.location = UnescapeText(property.value);
  } else if (name == "DESCRIPTION") {
    event.description = UnescapeText(property.value);
  }
}

class Expander {
 public:
  Expander(base::Time from, base::Time to) : from_(from), to_(to) {}

  // The file walked more periods than kMaxCalendarSteps: what it holds is
  // left out whole, as a read that failed.
  bool exhausted() const { return exhausted_; }

  void Add(const RawEvent& event, std::vector<CalendarEvent>& out,
           const std::set<base::Time>& moved) {
    if (exhausted_ || !event.start || event.start->date_only || event.cancelled || event.declined_by_owner) return;
    const auto first = zones_.ToUtc(event.start->local, event.start->tzid, event.start->utc);
    if (!first) return;
    base::TimeDelta length;
    if (event.end && !event.end->date_only) {
      const auto end = zones_.ToUtc(event.end->local, event.end->tzid, event.end->utc);
      if (!end) return;
      length = *end - *first;
    } else if (event.duration) {
      length = *event.duration;
    }
    if (length.is_negative()) return;
    const std::optional<MeetingLink> join = JoinLinkOf(event);
    std::set<base::Time> excluded = moved;
    std::set<int64_t> excluded_days;
    for (const DateValue& ex : event.exdates) {
      if (ex.date_only) {
        excluded_days.insert(DaysFromCivil(ex.local.year, ex.local.month, ex.local.day));
      } else if (auto time = zones_.ToUtc(ex.local, ex.tzid.empty() ? event.start->tzid : ex.tzid, ex.utc)) {
        excluded.insert(*time);
      }
    }
    const std::string series_id = (event.rule || event.recurrence_id) ? event.uid : std::string();
    const auto emit = [&](const Civil& local, base::Time start) {
      if (excluded.contains(start) ||
          excluded_days.contains(DaysFromCivil(local.year, local.month, local.day))) {
        return;
      }
      if (start < to_ && start + length > from_) {
        out.push_back({event.uid, event.title, start, start + length, join,
                       event.attendees, series_id});
      }
    };
    // A moved occurrence stands alone: its RECURRENCE-ID names the one it replaces.
    if (event.recurrence_id || !event.rule) {
      emit(event.start->local, *first);
      if (!event.recurrence_id) {
        for (const DateValue& extra : event.rdates) {
          if (auto time = zones_.ToUtc(extra.local, extra.tzid.empty() ? event.start->tzid : extra.tzid, extra.utc)) {
            emit(extra.local, *time);
          }
        }
      }
      return;
    }
    ExpandSeries(event, *event.rule, *first, length, emit);
    for (const DateValue& extra : event.rdates) {
      if (auto time = zones_.ToUtc(extra.local, extra.tzid.empty() ? event.start->tzid : extra.tzid, extra.utc)) {
        emit(extra.local, *time);
      }
    }
  }

  Zones& zones() { return zones_; }

 private:
  template <typename Emit>
  void ExpandSeries(const RawEvent& event,
                    const Rule& rule,
                    base::Time first,
                    base::TimeDelta length,
                    Emit& emit) {
    const Civil& start = event.start->local;
    const int64_t start_days = DaysFromCivil(start.year, start.month, start.day);
    const auto zone_of = [&](const DateValue& value) {
      return value.tzid.empty() ? event.start->tzid : value.tzid;
    };
    std::optional<base::Time> until_time;
    std::optional<int64_t> until_day;
    if (rule.until) {
      if (rule.until->date_only) {
        until_day = DaysFromCivil(rule.until->local.year, rule.until->local.month, rule.until->local.day);
      } else {
        until_time = zones_.ToUtc(rule.until->local, zone_of(*rule.until), rule.until->utc);
        if (!until_time) return;
      }
    }
    // Days before this need no time zone: what starts on them ends before
    // the window, even a day's offset away and however long it lasts
    // (counted still, for COUNT).
    const int64_t window_first_day = (from_ - base::Time::UnixEpoch()).InDays() - 2 -
                                     length.InDaysFloored() - 1;
    const int64_t window_last_day = (to_ - base::Time::UnixEpoch()).InDays() + 2;
    int emitted = 0;
    // DTSTART is the first occurrence, whatever the rule says.
    emit(start, first);
    ++emitted;
    // Without COUNT nothing before the window needs walking.
    int64_t period = rule.count ? 0 : PeriodBefore(rule, window_first_day, start_days, start);
    for (size_t steps = 0; steps < kMaxSeriesSteps; ++steps, ++period) {
      // Every period from here begins after the window, so a rule that never
      // matches ends here too.
      if (PeriodStart(rule, period, start_days, start) > window_last_day) return;
      if (!steps_left_) {
        exhausted_ = true;
        return;
      }
      --steps_left_;
      for (int64_t day : PeriodDays(rule, period, start_days, start)) {
        if (day <= start_days) continue;
        if (rule.count && emitted >= *rule.count) return;
        if (until_day && day > *until_day) return;
        Civil local = start;
        CivilFromDays(day, local.year, local.month, local.day);
        if (day < window_first_day && !until_time) {
          ++emitted;
          continue;
        }
        const auto time = zones_.ToUtc(local, event.start->tzid, event.start->utc);
        if (!time) return;
        if (until_time && *time > *until_time) return;
        if (*time >= to_) return;
        ++emitted;
        emit(local, *time);
      }
    }
  }

  const base::Time from_, to_;
  Zones zones_;
  size_t steps_left_ = kMaxCalendarSteps;
  bool exhausted_ = false;
};

// --- Feeds ------------------------------------------------------------------

const base::ListValue* Children(const base::Value& element) {
  const base::DictValue* dict = element.GetIfDict();
  return dict ? dict->FindList("children") : nullptr;
}
bool IsElement(const base::Value& node, std::string_view tag) {
  const base::DictValue* dict = node.GetIfDict();
  const std::string* type = dict ? dict->FindString("type") : nullptr;
  const std::string* name = dict ? dict->FindString("tag") : nullptr;
  return type && *type == "element" && name && *name == tag;
}
const base::Value* Child(const base::Value& element, std::string_view tag) {
  const base::ListValue* children = Children(element);
  if (!children) return nullptr;
  for (const base::Value& child : *children) {
    if (IsElement(child, tag)) return &child;
  }
  return nullptr;
}
std::string TextOf(const base::Value* element) {
  std::string text;
  const base::ListValue* children = element ? Children(*element) : nullptr;
  if (!children) return text;
  for (const base::Value& child : *children) {
    const base::DictValue* dict = child.GetIfDict();
    const std::string* type = dict ? dict->FindString("type") : nullptr;
    const std::string* value = dict ? dict->FindString("text") : nullptr;
    if (type && value && (*type == "text" || *type == "cdata")) text += *value;
  }
  return std::string(base::TrimWhitespaceASCII(text, base::TRIM_ALL));
}

// RFC 3339 in UTC, as the feed writes it: 2026-12-02T20:15:00Z, perhaps with
// fractional seconds.
std::optional<base::Time> ParseUtcTimestamp(std::string_view text) {
  if (text.size() < 20 || text[4] != '-' || text[7] != '-' || text[10] != 'T' ||
      text[13] != ':' || text[16] != ':' || text.back() != 'Z') {
    return std::nullopt;
  }
  base::Time::Exploded exploded = {};
  if (!ParseDigits(text.substr(0, 4), exploded.year) ||
      !ParseDigits(text.substr(5, 2), exploded.month) ||
      !ParseDigits(text.substr(8, 2), exploded.day_of_month) ||
      !ParseDigits(text.substr(11, 2), exploded.hour) ||
      !ParseDigits(text.substr(14, 2), exploded.minute) ||
      !ParseDigits(text.substr(17, 2), exploded.second)) {
    return std::nullopt;
  }
  base::Time time;
  if (!base::Time::FromUTCExploded(exploded, &time)) return std::nullopt;
  return time;
}

}  // namespace

WebApp IdentifyWebApp(const GURL& url) {
  if (!url.is_valid() || !url.SchemeIs(url::kHttpsScheme)) return {};
  const std::string_view host = url.host();
  if (host == "mail.google.com" && PathIs(url, "/mail")) {
    WebApp app{AppKind::kMail, Provider::kGmail, 0};
    // /mail/u/<n>/: the n-th signed-in account.
    const std::vector<std::string_view> parts = base::SplitStringPiece(
        url.path(), "/", base::KEEP_WHITESPACE, base::SPLIT_WANT_NONEMPTY);
    int account = 0;
    if (parts.size() >= 3 && parts[1] == "u" && ParseDigits(parts[2], account) && account < 100) {
      app.account = account;
    }
    return app;
  }
  if (host == "calendar.google.com") return {AppKind::kCalendar, Provider::kGoogleCalendar};
  // Microsoft's Outlook on the web: Microsoft 365 (outlook.office.com, its
  // older outlook.office365.com, and its newer outlook.cloud.microsoft) and
  // Outlook.com (outlook.live.com).
  if (host == "outlook.office.com" || host == "outlook.office365.com" ||
      host == "outlook.cloud.microsoft" || host == "outlook.live.com") {
    return PathIs(url, "/calendar") ? WebApp{AppKind::kCalendar, Provider::kOutlookCalendar}
                                    : WebApp{AppKind::kMail, Provider::kOutlookMail};
  }
  if (host == "app.fastmail.com" || host == "www.fastmail.com") {
    if (PathIs(url, "/calendar")) return {AppKind::kCalendar, Provider::kFastmailCalendar};
    if (PathIs(url, "/mail")) return {AppKind::kMail, Provider::kFastmailMail};
    return {};
  }
  if (host == "mail.proton.me") return {AppKind::kMail, Provider::kProtonMail};
  if (host == "calendar.proton.me") return {AppKind::kCalendar, Provider::kProtonCalendar};
  if (host == "www.icloud.com") {
    if (PathIs(url, "/calendar")) return {AppKind::kCalendar, Provider::kICloudCalendar};
    if (PathIs(url, "/mail")) return {AppKind::kMail, Provider::kICloudMail};
  }
  return {};
}

std::string_view MeetingServiceName(MeetingService service) {
  switch (service) {
    case MeetingService::kGoogleMeet:
      return "Google Meet";
    case MeetingService::kZoom:
      return "Zoom";
    case MeetingService::kTeams:
      return "Microsoft Teams";
    case MeetingService::kWebex:
      return "Webex";
  }
}

std::optional<MeetingService> MeetingServiceOf(const GURL& url) {
  if (!url.is_valid() || !url.SchemeIs(url::kHttpsScheme)) return std::nullopt;
  const std::string_view path = url.path();
  if (url.host() == "meet.google.com") {
    const std::string_view rest = path.substr(1);
    const std::string_view first = rest.substr(0, rest.find('/'));
    if (IsMeetCode(first) || PathIs(url, "/lookup")) return MeetingService::kGoogleMeet;
    return std::nullopt;
  }
  if (HostIsOrUnder(url, "zoom.us") || HostIsOrUnder(url, "zoomgov.com")) {
    for (std::string_view prefix : {"/j/", "/my/", "/w/", "/s/", "/wc/join/"}) {
      if (path.starts_with(prefix) && path.size() > prefix.size()) return MeetingService::kZoom;
    }
    return std::nullopt;
  }
  if (url.host() == "teams.microsoft.com" || url.host() == "teams.live.com") {
    if (path.starts_with("/l/meetup-join/") || path.starts_with("/meet/")) return MeetingService::kTeams;
    return std::nullopt;
  }
  if (HostIsOrUnder(url, "webex.com")) {
    if (path.starts_with("/meet/") || path.starts_with("/join/") || path.ends_with("/j.php") ||
        path.starts_with("/wbxmjs/joinservice/")) {
      return MeetingService::kWebex;
    }
  }
  return std::nullopt;
}

std::optional<MeetingLink> FindMeetingLink(std::string_view text) {
  constexpr std::string_view kScheme = "https://";
  for (size_t at = 0; at + kScheme.size() <= text.size(); ++at) {
    if (!base::EqualsCaseInsensitiveASCII(text.substr(at, kScheme.size()), kScheme)) continue;
    size_t end = at + kScheme.size();
    while (end < text.size() && !EndsAddress(text[end])) ++end;
    std::string_view candidate = text.substr(at, end - at);
    while (!candidate.empty() && (candidate.back() == '.' || candidate.back() == ',' ||
                                  candidate.back() == ';' || candidate.back() == ':')) {
      candidate.remove_suffix(1);
    }
    const GURL url(candidate);
    if (auto service = MeetingServiceOf(url)) return MeetingLink{*service, url};
    at = end > at ? end - 1 : at;
  }
  return std::nullopt;
}

std::optional<std::vector<CalendarEvent>> ParseICalendar(std::string_view ics,
                                                         base::Time from,
                                                         base::Time to) {
  if (ics.size() > kMaxCalendarBytes) return std::nullopt;
  std::vector<CalendarEvent> out;
  if (to <= from) return out;
  // Unfold: a line that starts with a space or tab continues the one before.
  std::vector<std::string> lines;
  for (std::string_view raw : base::SplitStringPiece(ics, "\n", base::KEEP_WHITESPACE,
                                                     base::SPLIT_WANT_ALL)) {
    if (!raw.empty() && raw.back() == '\r') raw.remove_suffix(1);
    if (!raw.empty() && (raw.front() == ' ' || raw.front() == '\t') && !lines.empty()) {
      lines.back().append(raw.substr(1));
    } else if (!raw.empty()) {
      lines.emplace_back(raw);
    }
  }
  std::string owner;
  std::vector<RawEvent> events;
  std::vector<std::string> stack;
  for (const std::string& line : lines) {
    auto property = ParseContentLine(line);
    if (!property) continue;
    if (property->name == "BEGIN") {
      stack.push_back(base::ToUpperASCII(property->value));
      if (stack.back() == "VEVENT") events.emplace_back();
      continue;
    }
    if (property->name == "END") {
      if (!stack.empty()) stack.pop_back();
      continue;
    }
    if (stack.size() == 1 && stack.back() == "VCALENDAR" && property->name == "X-WR-CALNAME") {
      // A Google calendar is named for its owner's address.
      owner = base::ToLowerASCII(UnescapeText(property->value));
      continue;
    }
    if (stack.empty() || stack.back() != "VEVENT" || events.empty()) continue;
    ReadProperty(*property, events.back());
  }
  // UNTIL takes DTSTART's TZID, which the rule line didn't carry.
  for (RawEvent& event : events) {
    if (event.rule && event.rule->until && event.start && !event.rule->until->utc &&
        event.rule->until->tzid.empty()) {
      event.rule->until->tzid = event.start->tzid;
    }
    event.declined_by_owner = owner.find('@') != std::string::npos &&
                              std::ranges::contains(event.attendees_declined, owner);
  }
  Expander expander(from, to);
  // Moved occurrences, by series, as the UTC starts they replace.
  std::map<std::string, std::set<base::Time>> moved;
  for (const RawEvent& event : events) {
    if (!event.recurrence_id || event.uid.empty()) continue;
    const std::string& zone = event.recurrence_id->tzid.empty() && event.start
                                  ? event.start->tzid
                                  : event.recurrence_id->tzid;
    if (auto time = expander.zones().ToUtc(event.recurrence_id->local, zone, event.recurrence_id->utc)) {
      moved[event.uid].insert(*time);
    }
  }
  const std::set<base::Time> none;
  for (const RawEvent& event : events) {
    if (event.unsupported_rule) continue;
    const auto found = moved.find(event.uid);
    expander.Add(event, out,
                 event.recurrence_id || found == moved.end() ? none : found->second);
  }
  if (expander.exhausted()) return std::nullopt;
  std::ranges::sort(out, [](const CalendarEvent& a, const CalendarEvent& b) {
    return std::tie(a.start, a.title) < std::tie(b.start, b.title);
  });
  return out;
}

std::vector<CalendarEvent> UpcomingMeetings(std::vector<CalendarEvent> events, base::Time now,
                                            size_t limit) {
  std::erase_if(events, [now](const CalendarEvent& e) { return e.end <= now; });
  std::ranges::sort(events, [](const CalendarEvent& a, const CalendarEvent& b) {
    return std::tie(a.start, a.title, a.uid) < std::tie(b.start, b.title, b.uid);
  });
  // The same meeting in two calendars shows once.
  std::set<std::pair<std::string, base::Time>> seen;
  std::erase_if(events, [&seen](const CalendarEvent& e) {
    return !e.uid.empty() && !seen.insert({e.uid, e.start}).second;
  });
  if (events.size() > limit) events.resize(limit);
  return events;
}

std::optional<CalendarEvent> HintMeeting(const std::vector<CalendarEvent>& events,
                                         base::Time now) {
  const CalendarEvent* best = nullptr;
  for (const auto& event : events) {
    if (event.end <= now || event.start - now > kHintLead)
      continue;
    if (!best || (event.start - now).magnitude() < (best->start - now).magnitude() ||
        ((event.start - now).magnitude() == (best->start - now).magnitude() &&
         std::tie(event.start, event.title) < std::tie(best->start, best->title))) {
      best = &event;
    }
  }
  return best ? std::make_optional(*best) : std::nullopt;
}

std::vector<CalendarEvent> MeetingsFromMacEvents(const std::vector<MacEvent>& events,
                                                 base::Time from,
                                                 base::Time to) {
  std::vector<CalendarEvent> meetings;
  for (const auto& event : events) {
    if (event.all_day || event.cancelled || event.declined || event.end <= event.start ||
        event.end <= from || event.start >= to) {
      continue;
    }
    CalendarEvent meeting{event.uid, event.title, event.start, event.end,
                          std::nullopt, event.attendees, event.series_id};
    for (const std::string* field :
         {&event.url, &event.location, &event.structured_location, &event.notes}) {
      if ((meeting.join = FindMeetingLink(*field)))
        break;
    }
    meetings.push_back(std::move(meeting));
  }
  std::ranges::sort(meetings, [](const CalendarEvent& a, const CalendarEvent& b) {
    return std::tie(a.start, a.title) < std::tie(b.start, b.title);
  });
  return meetings;
}

Countdown CountdownTo(const CalendarEvent& event, base::Time now) {
  if (event.start <= now) return {When::kNow, 0};
  const base::TimeDelta until = event.start - now;
  if (until <= base::Hours(1)) {
    return {When::kMinutes, std::max(1, static_cast<int>((until.InSeconds() + 59) / 60))};
  }
  const base::Time today = now.LocalMidnight();
  const base::Time tomorrow = (today + base::Hours(36)).LocalMidnight();
  const base::Time day = event.start.LocalMidnight();
  if (day == today) return {When::kToday, 0};
  if (day == tomorrow) return {When::kTomorrow, 0};
  return {When::kLater, 0};
}

GURL GmailFeedUrl(int account) {
  return GURL("https://mail.google.com/mail/u/" + base::NumberToString(account) + "/feed/atom");
}

std::optional<MailSummary> ParseGmailFeed(const base::Value& feed, size_t limit) {
  if (!IsElement(feed, "feed")) return std::nullopt;
  const base::Value* count = Child(feed, "fullcount");
  MailSummary summary;
  if (!count || !base::StringToInt(TextOf(count), &summary.unread) || summary.unread < 0) {
    return std::nullopt;
  }
  const base::ListValue* children = Children(feed);
  for (const base::Value& entry : *children) {
    if (summary.latest.size() >= limit) break;
    if (!IsElement(entry, "entry")) continue;
    MailMessage message;
    message.subject = TextOf(Child(entry, "title"));
    if (const base::Value* author = Child(entry, "author")) {
      message.sender = TextOf(Child(*author, "name"));
      if (message.sender.empty()) message.sender = TextOf(Child(*author, "email"));
    }
    std::string stamp = TextOf(Child(entry, "issued"));
    if (stamp.empty()) stamp = TextOf(Child(entry, "modified"));
    message.time = ParseUtcTimestamp(stamp).value_or(base::Time());
    summary.latest.push_back(std::move(message));
  }
  return summary;
}

std::optional<int> UnreadFromTitle(std::u16string_view title) {
  for (size_t open = title.find(u'('); open != std::u16string_view::npos;
       open = title.find(u'(', open + 1)) {
    const size_t close = title.find(u')', open);
    if (close == std::u16string_view::npos)
      return std::nullopt;
    const auto digits = title.substr(open + 1, close - open - 1);
    int count = 0;
    if (!digits.empty() && digits.size() <= 7 &&
        std::ranges::all_of(digits, [](char16_t c) { return c >= u'0' && c <= u'9'; }) &&
        base::StringToInt(digits, &count)) {
      return count;
    }
  }
  return std::nullopt;
}

std::string CalendarName(std::string_view ics) {
  for (std::string_view line : base::SplitStringPiece(ics.substr(0, std::min(ics.size(), size_t{65536})),
                                                      "\n", base::TRIM_WHITESPACE,
                                                      base::SPLIT_WANT_NONEMPTY)) {
    auto property = ParseContentLine(line);
    if (!property) continue;
    if (property->name == "BEGIN" && base::EqualsCaseInsensitiveASCII(property->value, "VEVENT")) break;
    if (property->name == "X-WR-CALNAME") return UnescapeText(property->value);
  }
  return std::string();
}

std::optional<GURL> CalendarFeedUrl(std::string_view address) {
  std::string text(base::TrimWhitespaceASCII(address, base::TRIM_ALL));
  for (std::string_view scheme : {"webcals://", "webcal://"}) {
    if (base::StartsWith(text, scheme, base::CompareCase::INSENSITIVE_ASCII)) {
      text = "https://" + text.substr(scheme.size());
      break;
    }
  }
  const GURL url(text);
  if (!url.is_valid() || !url.SchemeIs(url::kHttpsScheme) || url.host().empty()) return std::nullopt;
  return url;
}

}  // namespace aux::app_preview
