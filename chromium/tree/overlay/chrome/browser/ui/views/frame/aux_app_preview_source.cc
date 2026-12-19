// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_app_preview_source.h"

#include <algorithm>
#include <iterator>
#include <utility>

#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/strings/string_util.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "base/uuid.h"
#include "base/values.h"
#include "chrome/browser/profiles/profile.h"
#include "components/prefs/pref_service.h"
#include "components/prefs/scoped_user_pref_update.h"
#include "content/public/browser/storage_partition.h"
#include "net/base/isolation_info.h"
#include "net/base/net_errors.h"
#include "net/cookies/site_for_cookies.h"
#include "net/http/http_response_headers.h"
#include "net/http/http_status_code.h"
#include "net/url_request/redirect_info.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/data_decoder/public/cpp/data_decoder.h"
#include "services/data_decoder/public/mojom/xml_parser.mojom.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "services/network/public/cpp/simple_url_loader_stream_consumer.h"
#include "services/network/public/mojom/url_response_head.mojom.h"
#include "url/origin.h"

namespace aux {
namespace {

// A distinct string: zero-valued keys are merged into one address.
const char kSourceKey[] = "aux.AppPreviewSource";
// Gmail's feed is a few kilobytes; this only stops a runaway answer.
constexpr size_t kMaxFeedBytes = 2 * 1024 * 1024;
// Three senders and subjects fit the card without crowding the picture.
constexpr size_t kLatestMail = 3;
// The span a calendar is read for: a meeting just started, through tomorrow.
constexpr base::TimeDelta kMeetingsBefore = base::Hours(1);
constexpr base::TimeDelta kMeetingsAhead = base::Days(2);
// A calendar address that hasn't answered by then is read again later.
constexpr base::TimeDelta kCalendarTimeout = base::Minutes(1);

constexpr auto kMailTraffic = net::DefineNetworkTrafficAnnotation("aux_app_preview_mail", R"(
  semantics {
    sender: "Aux web app previews"
    description:
      "Reads Gmail's feed of unread Inbox mail (the unread count and the "
      "latest senders and subjects) for the card shown while the pointer "
      "rests on a pinned Gmail tab, so the card shows the inbox even while "
      "the tab is asleep. The answer stays in this Mac's memory."
    trigger:
      "The pointer rests on a pinned Gmail tab in the sidebar, at most once "
      "every two minutes."
    data: "Google's sign-in cookies for mail.google.com, as the tab sends them."
    destination: GOOGLE_OWNED_SERVICE
  }
  policy {
    cookies_allowed: YES
    cookies_store: "user"
    setting: "Settings > Appearance > Web app previews."
    policy_exception_justification: "Shows the person's own mail to them."
  })");

constexpr auto kCalendarTraffic = net::DefineNetworkTrafficAnnotation("aux_app_preview_calendar", R"(
  semantics {
    sender: "Aux web app previews"
    description:
      "Reads the private iCalendar addresses the person added in Settings, "
      "so the card on a pinned calendar shows the next meetings with their "
      "Join links. The events stay in this Mac's memory."
    trigger:
      "While a pinned calendar is in the sidebar, at most every five "
      "minutes."
    data: "None beyond the address the person added."
    destination: OTHER
    destination_other: "The calendar service the address belongs to."
  }
  policy {
    cookies_allowed: NO
    setting: "Settings > Appearance > Web app previews."
    policy_exception_justification: "Shows the person's own calendar to them."
  })");

const std::string* Field(const base::Value& entry, std::string_view key) {
  return entry.is_dict() ? entry.GetDict().FindString(key) : nullptr;
}

}  // namespace

// Reads one calendar into memory as it arrives, up to the reader's limit.
class AuxAppPreviewSource::StreamReader final
    : public network::SimpleURLLoaderStreamConsumer {
 public:
  using Done = base::OnceCallback<void(std::optional<std::string>)>;
  StreamReader(const GURL& url, network::mojom::URLLoaderFactory* factory,
               Done done)
      : done_(std::move(done)) {
    auto request = std::make_unique<network::ResourceRequest>();
    request->url = url;
    request->credentials_mode = network::mojom::CredentialsMode::kOmit;
    loader_ = network::SimpleURLLoader::Create(std::move(request), kCalendarTraffic);
    loader_->SetRetryOptions(1, network::SimpleURLLoader::RETRY_ON_NETWORK_CHANGE);
    loader_->SetTimeoutDuration(kCalendarTimeout);
    loader_->DownloadAsStream(factory, this);
  }

 private:
  void OnDataReceived(std::string_view data, base::OnceClosure resume) override {
    if (body_.size() + data.size() > app_preview::kMaxCalendarBytes) {
      // Left out whole: part of a calendar would show the wrong next meeting.
      base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
          FROM_HERE, base::BindOnce(&StreamReader::Finish,
                                    weak_.GetWeakPtr(), false));
      return;
    }
    body_.append(data);
    std::move(resume).Run();
  }
  void OnComplete(bool success) override {
    const auto* head = loader_->ResponseInfo();
    Finish(success && head && head->headers &&
           head->headers->response_code() == net::HTTP_OK);
  }
  void OnRetry(base::OnceClosure start_retry) override {
    body_.clear();
    std::move(start_retry).Run();
  }
  void Finish(bool ok) {
    if (!done_)
      return;
    // May delete this.
    std::move(done_).Run(ok ? std::make_optional(std::move(body_)) : std::nullopt);
  }

  std::unique_ptr<network::SimpleURLLoader> loader_;
  std::string body_;
  Done done_;
  base::WeakPtrFactory<StreamReader> weak_{this};
};

// static
std::set<std::string> AuxAppPreviewSource::MacCalendarsOff(const PrefService& prefs) {
  std::set<std::string> off;
  for (const auto& id : prefs.GetList(kMacCalendarsOffPref)) {
    if (id.is_string())
      off.insert(id.GetString());
  }
  return off;
}

// static
void AuxAppPreviewSource::SetMacCalendarOn(PrefService& prefs, std::string_view id, bool on) {
  if (id.empty())
    return;
  ScopedListPrefUpdate update(&prefs, kMacCalendarsOffPref);
  update->EraseIf([&](const base::Value& known) { return known.is_string() && known.GetString() == id; });
  if (!on)
    update->Append(std::string(id));
}

// static
std::vector<AuxAppPreviewSource::CalendarInfo> AuxAppPreviewSource::Calendars(
    const PrefService& prefs) {
  std::vector<CalendarInfo> calendars;
  for (const auto& entry : prefs.GetList(kCalendarsPref)) {
    const auto* id = Field(entry, "id");
    const auto* url = Field(entry, "url");
    if (!id || !url)
      continue;
    const auto* name = Field(entry, "name");
    calendars.push_back({*id, std::string(GURL(*url).host()), name ? *name : std::string()});
  }
  return calendars;
}

// static
std::optional<std::string> AuxAppPreviewSource::AddCalendar(PrefService& prefs,
                                                            std::string_view address) {
  const auto url = app_preview::CalendarFeedUrl(address);
  if (!url)
    return std::nullopt;
  ScopedListPrefUpdate update(&prefs, kCalendarsPref);
  if (std::ranges::any_of(*update, [&](const base::Value& entry) {
        const auto* known = Field(entry, "url");
        return known && *known == url->spec();
      })) {
    return std::nullopt;
  }
  std::string id = base::Uuid::GenerateRandomV4().AsLowercaseString();
  update->Append(base::DictValue().Set("id", id).Set("url", url->spec()).Set("name", ""));
  return id;
}

// static
void AuxAppPreviewSource::RemoveCalendar(PrefService& prefs, std::string_view id) {
  ScopedListPrefUpdate update(&prefs, kCalendarsPref);
  update->EraseIf([&](const base::Value& entry) {
    const auto* known = Field(entry, "id");
    return known && *known == id;
  });
}

// static
AuxAppPreviewSource& AuxAppPreviewSource::For(Profile& profile) {
  auto* source = static_cast<AuxAppPreviewSource*>(profile.GetUserData(kSourceKey));
  if (!source) {
    auto owned = std::make_unique<AuxAppPreviewSource>(profile);
    source = owned.get();
    profile.SetUserData(kSourceKey, std::move(owned));
  }
  return *source;
}

AuxAppPreviewSource::AuxAppPreviewSource(Profile& profile) : profile_(profile) {
  profile_observation_.Observe(&profile);
  profile_changes_.Init(profile.GetPrefs());
  profile_changes_.Add(kEnabledPref, base::BindRepeating(&AuxAppPreviewSource::EnabledChanged,
                                                         base::Unretained(this)));
  profile_changes_.Add(kCalendarsPref, base::BindRepeating(&AuxAppPreviewSource::CalendarsChanged,
                                                           base::Unretained(this)));
  profile_changes_.Add(kMacCalendarsOffPref, base::BindRepeating(&AuxAppPreviewSource::MacChanged,
                                                                 base::Unretained(this)));
  mac_changed_ = AuxMacCalendar::Get().AddChangedCallback(
      base::BindRepeating(&AuxAppPreviewSource::MacChanged, base::Unretained(this)));
  meetings_.mac_access = AuxMacCalendar::Get().access();
  CalendarsChanged();
}

AuxAppPreviewSource::~AuxAppPreviewSource() = default;

void AuxAppPreviewSource::OnProfileWillBeDestroyed(Profile*) {
  profile_changes_.RemoveAll();
  profile_observation_.Reset();
}

void AuxAppPreviewSource::Want(const app_preview::WebApp& app, base::TimeDelta max_age) {
  if (!Enabled())
    return;
  if (app.kind == app_preview::AppKind::kCalendar) {
    WantMeetings(max_age);
    return;
  }
  if (app.provider != app_preview::Provider::kGmail || mail_loaders_.contains(app.account))
    return;
  const auto held = mail_.find(app.account);
  if (held != mail_.end() && base::Time::Now() - held->second.tried < max_age)
    return;
  ReadMail(app.account);
}

void AuxAppPreviewSource::WantMeetings(base::TimeDelta max_age) {
  if (!Enabled())
    return;
  wanted_ = true;
  // The person may have changed Calendar's permission in System Settings:
  // that reads macOS Calendar now when it is allowed.
  if (AuxMacCalendar::Get().access() != meetings_.mac_access)
    MacChanged();
  ReadAddresses(max_age);
  if (meetings_.mac_access == AuxMacCalendar::Access::kGranted && !mac_reading_ &&
      base::Time::Now() - mac_read_.tried >= max_age) {
    ReadMac();
  }
}

void AuxAppPreviewSource::RequestMacCalendar() {
  if (!Enabled())
    return;
  wanted_ = true;
  // Its answer comes as a change (MacChanged), which reads.
  AuxMacCalendar::Get().RequestAccess(base::DoNothing());
}

const AuxAppPreviewSource::Mail* AuxAppPreviewSource::MailFor(int account) const {
  const auto held = mail_.find(account);
  return held == mail_.end() ? nullptr : &held->second;
}

base::CallbackListSubscription AuxAppPreviewSource::AddChangedCallback(
    base::RepeatingClosure changed) {
  return changed_.Add(std::move(changed));
}

void AuxAppPreviewSource::ReadMail(int account) {
  const GURL url = app_preview::GmailFeedUrl(account);
  const url::Origin origin = url::Origin::Create(url);
  auto request = std::make_unique<network::ResourceRequest>();
  request->url = url;
  // As the Gmail tab reads its own mail: first-party, with its cookies.
  request->credentials_mode = network::mojom::CredentialsMode::kInclude;
  request->site_for_cookies = net::SiteForCookies::FromOrigin(origin);
  request->request_initiator = origin;
  request->trusted_params = network::ResourceRequest::TrustedParams();
  request->trusted_params->isolation_info =
      net::IsolationInfo::CreateForInternalRequest(origin);
  auto loader = network::SimpleURLLoader::Create(std::move(request), kMailTraffic);
  auto* raw = loader.get();
  // Signed out, Gmail sends the feed's request on to its sign-in page. It is
  // never followed, so no other site's cookies go with it: the read fails.
  raw->SetOnRedirectCallback(base::BindRepeating(
      [](base::WeakPtr<AuxAppPreviewSource> source, int account, const GURL&,
         const net::RedirectInfo&, const network::mojom::URLResponseHead&,
         std::vector<std::string>*) {
        // Deleting the loader here stops it.
        if (source && source->mail_loaders_.erase(account))
          source->MailParsed(account, std::nullopt);
      },
      weak_.GetWeakPtr(), account));
  mail_loaders_[account] = std::move(loader);
  raw->DownloadToString(
      profile_->GetDefaultStoragePartition()->GetURLLoaderFactoryForBrowserProcess().get(),
      base::BindOnce(
          [](base::WeakPtr<AuxAppPreviewSource> source, int account,
             std::optional<std::string> body) {
            if (!source)
              return;
            auto node = source->mail_loaders_.extract(account);
            if (node)
              source->MailRead(account, std::move(node.mapped()), std::move(body));
          },
          weak_.GetWeakPtr(), account),
      kMaxFeedBytes);
}

void AuxAppPreviewSource::MailRead(int account,
                                   std::unique_ptr<network::SimpleURLLoader> loader,
                                   std::optional<std::string> body) {
  const auto* head = loader->ResponseInfo();
  if (!body || !head || !head->headers || head->headers->response_code() != net::HTTP_OK) {
    MailParsed(account, std::nullopt);
    return;
  }
  data_decoder::DataDecoder::ParseXmlIsolated(
      *body, data_decoder::mojom::XmlParser::WhitespaceBehavior::kIgnore,
      base::BindOnce(
          [](base::WeakPtr<AuxAppPreviewSource> source, int account,
             data_decoder::DataDecoder::ValueOrError feed) {
            if (source) {
              source->MailParsed(account,
                                 feed.has_value()
                                     ? app_preview::ParseGmailFeed(*feed, kLatestMail)
                                     : std::nullopt);
            }
          },
          weak_.GetWeakPtr(), account));
}

void AuxAppPreviewSource::MailParsed(int account,
                                     std::optional<app_preview::MailSummary> summary) {
  if (!Enabled())
    return;  // Turned off while the feed was parsed: nothing is kept.
  Mail& mail = mail_[account];
  mail.tried = base::Time::Now();
  mail.failed = !summary;
  if (summary) {
    // What was read last stays on the card, aged, when a read fails.
    mail.summary = std::move(summary);
    mail.read = base::Time::Now();
  }
  changed_.Notify();
}

bool AuxAppPreviewSource::Enabled() const {
  return profile_->GetPrefs()->GetBoolean(kEnabledPref);
}

void AuxAppPreviewSource::EnabledChanged() {
  if (Enabled())
    return;  // Nothing is read until a card or a hint asks.
  wanted_ = false;
  mail_loaders_.clear();
  mail_.clear();
  for (auto& [id, address] : addresses_) {
    address.reader.reset();
    address.parsing = false;
    ++address.serial;
    address.read = Read();
  }
  ++mac_round_;
  mac_reading_ = false;
  mac_read_ = Read();
  mac_calendars_.reset();
  Compose();
}

void AuxAppPreviewSource::CalendarsChanged() {
  std::map<std::string, GURL> listed;
  for (const auto& entry : profile_->GetPrefs()->GetList(kCalendarsPref)) {
    const auto* id = Field(entry, "id");
    const auto* address = Field(entry, "url");
    if (auto url = address ? app_preview::CalendarFeedUrl(*address) : std::nullopt; id && url)
      listed.emplace(*id, std::move(*url));
  }
  if (std::ranges::equal(listed, addresses_, [](const auto& want, const auto& held) {
        return want.first == held.first && want.second == held.second.url;
      })) {
    return;  // Only a name changed: Settings shows it; the events are the same.
  }
  std::map<std::string, Address> addresses;
  for (auto& [id, url] : listed) {
    // A calendar still listed keeps its last read, and the read in flight.
    if (auto held = addresses_.extract(id); held && held.mapped().url == url)
      addresses.insert(std::move(held));
    else
      addresses[id].url = std::move(url);
  }
  // Those left were removed: their reads stop with them.
  addresses_ = std::move(addresses);
  Compose();
  if (wanted_)
    ReadAddresses(base::TimeDelta::Max());
}

void AuxAppPreviewSource::ReadAddresses(base::TimeDelta max_age) {
  const base::Time now = base::Time::Now();
  network::mojom::URLLoaderFactory* factory = nullptr;
  for (auto& [id, address] : addresses_) {
    if (address.reader || address.parsing ||
        (!address.read.tried.is_null() && now - address.read.tried < max_age)) {
      continue;
    }
    if (!factory) {
      factory =
          profile_->GetDefaultStoragePartition()->GetURLLoaderFactoryForBrowserProcess().get();
    }
    address.read.tried = now;
    address.reader = std::make_unique<StreamReader>(
        address.url, factory,
        base::BindOnce(&AuxAppPreviewSource::CalendarRead, weak_.GetWeakPtr(), id,
                       ++address.serial));
  }
}

void AuxAppPreviewSource::CalendarRead(std::string id, int serial,
                                       std::optional<std::string> body) {
  const auto found = addresses_.find(id);
  if (found == addresses_.end() || found->second.serial != serial)
    return;
  Address& address = found->second;
  // The reader is done with its body: it goes after this task.
  base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE,
                                                             std::move(address.reader));
  if (!body) {
    CalendarParsed(std::move(id), serial, ParsedCalendar());
    return;
  }
  address.parsing = true;
  const base::Time now = base::Time::Now();
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE,
      {base::TaskPriority::USER_VISIBLE, base::TaskShutdownBehavior::SKIP_ON_SHUTDOWN},
      base::BindOnce(
          [](std::string ics, base::Time from, base::Time to) {
            return ParsedCalendar{app_preview::ParseICalendar(ics, from, to),
                                  app_preview::CalendarName(ics)};
          },
          std::move(*body), now - kMeetingsBefore, now + kMeetingsAhead),
      base::BindOnce(&AuxAppPreviewSource::CalendarParsed, weak_.GetWeakPtr(), std::move(id),
                     serial));
}

void AuxAppPreviewSource::CalendarParsed(std::string id, int serial,
                                         ParsedCalendar calendar) {
  const auto found = addresses_.find(id);
  if (found == addresses_.end() || found->second.serial != serial)
    return;  // Removed, or previews turned off, while it was read.
  Read& read = found->second.read;
  found->second.parsing = false;
  // A refused file fails this address alone; what it read last stays, aged.
  read.failed = !calendar.events;
  if (calendar.events) {
    read.events = std::move(*calendar.events);
    read.read = base::Time::Now();
  }
  Compose();
  if (!calendar.name.empty()) {
    // Settings names the calendar as the calendar names itself.
    ScopedListPrefUpdate update(profile_->GetPrefs(), kCalendarsPref);
    for (auto& entry : *update) {
      const auto* known = Field(entry, "id");
      const auto* name = Field(entry, "name");
      if (known && *known == id && (!name || *name != calendar.name))
        entry.GetDict().Set("name", calendar.name);
    }
  }
}

void AuxAppPreviewSource::MacChanged() {
  meetings_.mac_access = AuxMacCalendar::Get().access();
  if (meetings_.mac_access != AuxMacCalendar::Access::kGranted) {
    ++mac_round_;
    mac_reading_ = false;
    mac_read_ = Read();
    mac_calendars_.reset();
    Compose();
    return;
  }
  if (wanted_)
    ReadMac();
  else
    Compose();
}

void AuxAppPreviewSource::ReadMac() {
  const base::Time now = base::Time::Now();
  const base::Time from = now - kMeetingsBefore;
  const base::Time to = now + kMeetingsAhead;
  mac_reading_ = true;
  mac_read_.tried = now;
  AuxMacCalendar::Get().ReadEvents(
      from, to, MacCalendarsOff(*profile_->GetPrefs()),
      base::BindOnce(&AuxAppPreviewSource::MacRead, weak_.GetWeakPtr(), ++mac_round_, from, to));
}

void AuxAppPreviewSource::MacRead(int round,
                                  base::Time from,
                                  base::Time to,
                                  AuxMacCalendar::Events read) {
  if (round != mac_round_)
    return;  // Calendar changed again while it was read: a newer read follows.
  mac_reading_ = false;
  mac_read_.events = app_preview::MeetingsFromMacEvents(read.events, from, to);
  mac_read_.read = base::Time::Now();
  mac_calendars_ = read.calendars;
  Compose();
}

void AuxAppPreviewSource::Compose() {
  const bool mac_on = meetings_.mac_access == AuxMacCalendar::Access::kGranted &&
                      mac_calendars_.value_or(1) > 0;
  meetings_.configured = mac_on || !addresses_.empty();
  meetings_.events.clear();
  meetings_.read = base::Time();
  meetings_.failed = false;
  const auto add = [&](const Read& read) {
    std::ranges::copy(read.events, std::back_inserter(meetings_.events));
    // What is shown is as old as its oldest part.
    if (!read.read.is_null() && (meetings_.read.is_null() || read.read < meetings_.read))
      meetings_.read = read.read;
  };
  for (const auto& [id, address] : addresses_) {
    add(address.read);
    meetings_.failed |= address.read.failed;
  }
  if (mac_on)
    add(mac_read_);
  changed_.Notify();
}

}  // namespace aux
