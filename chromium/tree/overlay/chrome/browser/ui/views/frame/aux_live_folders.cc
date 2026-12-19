// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_live_folders.h"

#include <algorithm>
#include <limits>
#include <utility>

#include "base/functional/bind.h"
#include "base/location.h"
#include "base/logging.h"
#include "base/strings/escape.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "chrome/browser/aux/aux_experiments.h"
#include "chrome/browser/aux/organization/organization_model.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "chrome/common/chrome_isolated_world_ids.h"
#include "chrome/grit/generated_resources.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/l10n/time_format.h"

namespace aux {
namespace {
const char kUserDataKey[] = "aux.live_folders";
// How long a call waits for the daemon to bind this profile's account.
constexpr base::TimeDelta kBindDeadline = base::Seconds(15);
// The organization settles this long before the marks are read again.
constexpr base::TimeDelta kOrganizationSettle = base::Seconds(1);
constexpr base::TimeDelta kActivationInterval = base::Minutes(1);
// Links opened one after another reach the daemon together; those it
// couldn't take are told again, waiting twice as long each time up to a minute.
constexpr base::TimeDelta kSeenBatch = base::Seconds(1);
constexpr base::TimeDelta kSeenRetryMost = base::Minutes(1);

// The page's feeds, in its order, each once: every <link rel="alternate"> of
// a feed type, as the daemon's own finder reads a page (live-folder.ts), and
// the page itself when it is a feed shown as it is. Only what the page holds
// now: nothing is fetched.
constexpr char16_t kFindFeeds[] = uR"JS((() => {
  const types = new Set(['application/rss+xml', 'application/atom+xml',
                         'application/feed+json', 'application/json']);
  const pageTitle = (document.title || '').replace(/\s+/g, ' ').trim();
  const seen = new Set(), found = [];
  const add = (href, title) => {
    let url;
    try { url = new URL(href, document.baseURI); } catch { return; }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname ||
        url.username || url.password || seen.has(url.href)) return;
    seen.add(url.href);
    const name = (title || '').replace(/\s+/g, ' ').trim() || pageTitle || url.hostname;
    found.push({url: url.href, title: name.slice(0, 1000)});
  };
  const own = (document.contentType || '').toLowerCase();
  const root = document.documentElement ? document.documentElement.localName : '';
  if (/(?:rss|atom)\+xml$|feed\+json$/.test(own) ||
      (/xml$/.test(own) && ['rss', 'feed', 'RDF'].includes(root))) add(location.href, '');
  for (const link of document.querySelectorAll('link[rel][href]')) {
    const rel = (link.getAttribute('rel') || '').toLowerCase().split(/\s+/);
    const type = (link.getAttribute('type') || '').split(';')[0].trim().toLowerCase();
    if (rel.includes('alternate') && types.has(type))
      add((link.getAttribute('href') || '').trim(), link.getAttribute('title'));
  }
  return found;
})())JS";

void FeedsFound(AuxLiveFolders::FeedsCallback done, base::Value reply) {
  std::vector<AuxLiveFolders::FoundFeed> feeds;
  if (const auto* list = reply.GetIfList()) {
    for (const auto& value : *list) {
      const auto* row = value.GetIfDict();
      const auto* url = row ? row->FindString("url") : nullptr;
      const auto* title = row ? row->FindString("title") : nullptr;
      // The page's answer is checked as any page's would be.
      const GURL parsed(url ? *url : std::string());
      if (!parsed.is_valid() || !parsed.SchemeIsHTTPOrHTTPS() || parsed.has_username() ||
          parsed.has_password() ||
          std::ranges::any_of(feeds, [&](const auto& feed) { return feed.url == parsed; }))
        continue;
      feeds.push_back({parsed, title ? base::UTF8ToUTF16(*title) : std::u16string()});
    }
  }
  std::move(done).Run(std::move(feeds));
}

std::optional<AuxLiveFolders::Kind> ParseKind(const std::string* kind) {
  if (kind && *kind == "feed") return AuxLiveFolders::Kind::kFeed;
  if (kind && *kind == "github") return AuxLiveFolders::Kind::kGitHub;
  return std::nullopt;
}

std::optional<AuxLiveFolders::State> ParseState(const std::string* state) {
  if (!state) return std::nullopt;
  if (*state == "ready") return AuxLiveFolders::State::kReady;
  if (*state == "checking") return AuxLiveFolders::State::kChecking;
  if (*state == "error") return AuxLiveFolders::State::kError;
  if (*state == "waiting") return AuxLiveFolders::State::kWaiting;
  return std::nullopt;
}

int64_t NowMs() {
  return base::Time::Now().InMillisecondsSinceUnixEpoch();
}

organization::OrganizationService* OrganizationOf(Profile* profile) {
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(profile);
  return owner ? owner->model() : nullptr;
}
static_assert(live_folders::kMaxDepth == organization::kMaxDepth);
}  // namespace

AuxLiveFolders::Call::Call(std::string method, bool mutation, base::DictValue input,
                           AuxNativeTaskFeed::RpcCallback done)
    : method(std::move(method)), mutation(mutation), input(std::move(input)),
      done(std::move(done)) {}
AuxLiveFolders::Call::Call(Call&&) = default;
AuxLiveFolders::Call& AuxLiveFolders::Call::operator=(Call&&) = default;
AuxLiveFolders::Call::~Call() = default;

// static
AuxLiveFolders* AuxLiveFolders::For(Profile* profile) {
  if (!profile || profile->IsOffTheRecord() ||
      !experiments::IsOn(profile, experiments::Experiment::kLiveFolders))
    return nullptr;
  auto* client = static_cast<AuxLiveFolders*>(profile->GetUserData(kUserDataKey));
  if (client) return client;
  auto created = std::make_unique<AuxLiveFolders>(*profile);
  client = created.get();
  profile->SetUserData(kUserDataKey, std::move(created));
  return client;
}

// static
AuxLiveFolders* AuxLiveFolders::IfExists(Profile* profile) {
  if (!profile || profile->IsOffTheRecord()) return nullptr;
  return static_cast<AuxLiveFolders*>(profile->GetUserData(kUserDataKey));
}

// static
void AuxLiveFolders::FindFeeds(content::WebContents& contents, FeedsCallback done) {
  auto* frame = contents.GetPrimaryMainFrame();
  if (!contents.GetLastCommittedURL().SchemeIsHTTPOrHTTPS() || !frame ||
      !frame->IsRenderFrameLive()) {
    std::move(done).Run({});
    return;
  }
  frame->ExecuteJavaScriptInIsolatedWorld(kFindFeeds, base::BindOnce(&FeedsFound, std::move(done)),
                                          ISOLATED_WORLD_ID_CHROME_INTERNAL);
}

// static
std::string AuxLiveFolders::NewRoute(std::string_view space_id, const GURL& url) {
  std::string route = "/settings/live-folders?new=1";
  if (!space_id.empty()) route += "&space=" + base::EscapeQueryParamValue(space_id, false);
  if (url.is_valid() && url.SchemeIsHTTPOrHTTPS() && !url.has_username() && !url.has_password())
    route += "&url=" + base::EscapeQueryParamValue(url.spec(), false);
  return route;
}

// static
std::string AuxLiveFolders::EditRoute(std::string_view id) {
  return "/settings/live-folders?edit=" + base::EscapeQueryParamValue(id, false);
}

// static
void AuxLiveFolders::Opened(Profile* profile, std::string_view entry_id) {
  // Only a profile whose sidebar asked for the marks has any dots.
  auto* client =
      profile ? static_cast<AuxLiveFolders*>(profile->GetUserData(kUserDataKey)) : nullptr;
  if (client && !entry_id.empty()) client->Seen({std::string(entry_id)});
}

AuxLiveFolders::AuxLiveFolders(Profile& profile) : profile_(&profile), seen_retry_(kSeenBatch) {
  if (auto* owner = organization::OrganizationProfileServiceFactory::GetForProfile(&profile)) {
    organization_ready_ = owner->ObserveReady(base::BindRepeating(
        [](base::WeakPtr<AuxLiveFolders> self) {
          // Not from inside the notification that holds the subscription list.
          if (self)
            base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
                FROM_HERE, base::BindOnce(&AuxLiveFolders::BindOrganization, self));
        },
        weak_.GetWeakPtr()));
  }
  BindOrganization();
  // Switched off in Settings › Experiments, this goes with its feed, so the
  // daemon is no longer asked for marks; the folders and their links stay.
  live_switch_.Init(profile.GetPrefs());
  live_switch_.Add(experiments::kLiveFoldersPref,
                   base::BindRepeating(
                       [](AuxLiveFolders* self) {
                         if (experiments::IsOn(self->profile_, experiments::Experiment::kLiveFolders))
                           return;
                         // Not from inside the pref's own notification.
                         base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
                             FROM_HERE, base::BindOnce(
                                            [](base::WeakPtr<AuxLiveFolders> self) {
                                              if (self) self->profile_->RemoveUserData(kUserDataKey);
                                            },
                                            self->weak_.GetWeakPtr()));
                       },
                       base::Unretained(this)));
}

AuxLiveFolders::~AuxLiveFolders() = default;

void AuxLiveFolders::BindOrganization() {
  organization_changes_ = {};
  auto* model = OrganizationOf(profile_);
  if (!model) return;
  organization_changes_ = model->Observe(base::BindRepeating(
      [](base::WeakPtr<AuxLiveFolders> self, const organization::Delta& delta) {
        if (self) self->OrganizationChanged(delta);
      },
      weak_.GetWeakPtr()));
}

void AuxLiveFolders::OrganizationChanged(const organization::Delta& delta) {
  if (delta.empty()) return;
  // A tab comes forward and is marked active: an unread link that is now
  // later than it was when the marks came has been opened.
  if (!unread_.empty()) {
    std::vector<std::string> opened;
    for (const auto& id : delta.changed_entries) {
      const auto found = unread_.find(id);
      if (found != unread_.end() && LastActive(id) > found->second) opened.push_back(id);
    }
    if (!opened.empty()) Seen(opened);
  }
  if (delta.activity_only || observers_.empty()) return;
  // The daemon's fills arrive as remote changes; a folder came, went or
  // changed. A tab's own title or address changes no mark.
  bool structural = delta.origin == organization::Origin::kRemote || delta.sections_changed ||
                    !delta.changed_spaces.empty();
  const auto* model = OrganizationOf(profile_);
  for (const auto& id : delta.changed_entries) {
    if (structural || !model) break;
    const auto found = model->snapshot().entries.find(id);
    structural = found == model->snapshot().entries.end() ||
                 found->second.kind == organization::EntryKind::kFolder;
  }
  if (structural || !model)
    organization_settle_.Start(FROM_HERE, kOrganizationSettle,
                               base::BindOnce(&AuxLiveFolders::Refresh, weak_.GetWeakPtr()));
}

uint64_t AuxLiveFolders::LastActive(std::string_view entry_id) const {
  const auto* model = OrganizationOf(profile_);
  if (!model) return 0;
  const auto found = model->snapshot().entries.find(std::string(entry_id));
  return found == model->snapshot().entries.end() ? 0 : found->second.last_active_unix_ms;
}

void AuxLiveFolders::LayPending(std::vector<Mark>& marks, live_folders::Unread& unread) const {
  const auto* model = OrganizationOf(profile_);
  live_folders::ApplyPending(pending_, marks, unread, [model](std::string_view id) -> std::string_view {
    if (!model) return {};
    const auto found = model->snapshot().entries.find(std::string(id));
    return found == model->snapshot().entries.end() ? std::string_view()
                                                    : std::string_view(found->second.parent_id);
  });
}

const AuxLiveFolders::Mark* AuxLiveFolders::FolderMark(std::string_view entry_id) const {
  if (entry_id.empty()) return nullptr;
  const auto found = std::ranges::find(marks_, entry_id, &Mark::entry_id);
  return found == marks_.end() ? nullptr : &*found;
}

bool AuxLiveFolders::IsUnread(std::string_view entry_id) const {
  return unread_.contains(entry_id);
}

bool AuxLiveFolders::FolderHasUnread(std::string_view entry_id) const {
  const auto* mark = FolderMark(entry_id);
  return mark && mark->unread > 0;
}

// static
std::u16string AuxLiveFolders::StatusText(const Mark& mark) {
  switch (mark.state) {
    case State::kChecking:
      return l10n_util::GetStringUTF16(IDS_AUX_LIVE_FOLDER_UPDATING);
    case State::kWaiting:
      return l10n_util::GetStringUTF16(IDS_AUX_LIVE_FOLDER_WAITING);
    case State::kError:
      return mark.message.empty()
                 ? l10n_util::GetStringUTF16(IDS_AUX_LIVE_FOLDER_FAILED)
                 : l10n_util::GetStringFUTF16(IDS_AUX_LIVE_FOLDER_FAILED_WHY,
                                              base::UTF8ToUTF16(mark.message));
    case State::kReady:
      break;
  }
  if (!mark.checked_at) return l10n_util::GetStringUTF16(IDS_AUX_LIVE_FOLDER_MARK);
  // A clock that moved back reads as just now, never as the future.
  const base::TimeDelta ago = std::max(base::Time::Now() - *mark.checked_at, base::TimeDelta());
  if (ago < base::Minutes(1)) return l10n_util::GetStringUTF16(IDS_AUX_LIVE_FOLDER_UPDATED_NOW);
  return l10n_util::GetStringFUTF16(
      IDS_AUX_LIVE_FOLDER_UPDATED,
      ui::TimeFormat::Simple(ui::TimeFormat::FORMAT_ELAPSED, ui::TimeFormat::LENGTH_LONG, ago));
}

base::CallbackListSubscription AuxLiveFolders::Observe(base::RepeatingClosure changed) {
  if (!read_posted_) {
    read_posted_ = true;
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(
                       [](base::WeakPtr<AuxLiveFolders> self) {
                         if (!self) return;
                         self->read_posted_ = false;
                         self->Refresh();
                       },
                       weak_.GetWeakPtr()));
  }
  return observers_.Add(std::move(changed));
}

void AuxLiveFolders::WindowActivated() {
  const auto now = base::TimeTicks::Now();
  if (observers_.empty() ||
      (!activation_read_.is_null() && now - activation_read_ < kActivationInterval))
    return;
  activation_read_ = now;
  Refresh();
}

void AuxLiveFolders::Refresh() {
  organization_settle_.Stop();
  // One read at a time; a request meanwhile reads once more after it.
  if (reading_) {
    read_again_ = true;
    return;
  }
  reading_ = true;
  read_again_ = false;
  Rpc("liveFolders.marks", false, base::DictValue(),
      base::BindOnce(&AuxLiveFolders::MarksRead, weak_.GetWeakPtr(), reads_.Asked(), NowMs()));
}

void AuxLiveFolders::MarksRead(uint64_t asked, int64_t asked_ms,
                               base::expected<base::Value, std::string> reply) {
  reading_ = false;
  const auto* answer = reply.has_value() ? reply->GetIfDict() : nullptr;
  const auto* folders = answer ? answer->FindList("folders") : nullptr;
  const auto* unread = answer ? answer->FindList("unread") : nullptr;
  // A read asked before an action began, or before the daemon answered it,
  // may show it undone: the read after it counts instead (each action reads
  // again once answered). Actions still under way are laid over the answer.
  // An unreadable answer keeps the marks shown, rather than flicker them off.
  if (folders && unread && reads_.Holds(asked)) {
    std::vector<Mark> next;
    for (const auto& value : *folders) {
      const auto* row = value.GetIfDict();
      const auto* id = row ? row->FindString("id") : nullptr;
      const auto* entry = row ? row->FindString("entryId") : nullptr;
      const auto kind = row ? ParseKind(row->FindString("kind")) : std::nullopt;
      const auto state = row ? ParseState(row->FindString("state")) : std::nullopt;
      if (!id || !entry || id->empty() || entry->empty() || !kind || !state) continue;
      Mark mark{*id, *entry, *kind, *state};
      if (const auto* message = row->FindString("message")) mark.message = *message;
      if (const auto checked = row->FindDouble("checkedAt"); checked && *checked > 0)
        mark.checked_at = base::Time::FromMillisecondsSinceUnixEpoch(*checked);
      if (const auto count = row->FindDouble("unread"); count && *count > 0)
        mark.unread = static_cast<int>(std::min<double>(*count, std::numeric_limits<int>::max()));
      next.push_back(std::move(mark));
    }
    live_folders::Unread next_unread;
    std::vector<std::string> opened;
    for (const auto& value : *unread) {
      const auto* id = value.GetIfString();
      if (!id || id->empty()) continue;
      const uint64_t active = LastActive(*id);
      next_unread[*id] = active;
      // Opened while the daemon was answering.
      if (asked_ms > 0 && active >= static_cast<uint64_t>(asked_ms)) opened.push_back(*id);
    }
    LayPending(next, next_unread);
    const bool changed = next != marks_ || !std::ranges::equal(next_unread, unread_, [](
        const auto& a, const auto& b) { return a.first == b.first; });
    marks_ = std::move(next);
    unread_ = std::move(next_unread);
    has_loaded_marks_ = true;
    auto self = weak_.GetWeakPtr();
    if (changed) observers_.Notify();
    if (!self) return;
    if (!opened.empty()) Seen(opened);
  } else if (!reply.has_value()) {
    VLOG(1) << "Aux live folders: marks unavailable: " << reply.error();
  }
  if (read_again_) Refresh();
}

void AuxLiveFolders::Seen(const std::vector<std::string>& entry_ids) {
  bool changed = false;
  for (const auto& id : entry_ids) {
    if (!unread_.contains(id)) continue;
    pending_.opened.insert(id);
    changed = true;
  }
  if (!changed) return;
  reads_.Acted();
  LayPending(marks_, unread_);
  if (!seen_report_.IsRunning())
    seen_report_.Start(FROM_HERE, kSeenBatch,
                       base::BindOnce(&AuxLiveFolders::ReportSeen, weak_.GetWeakPtr()));
  observers_.Notify();
}

void AuxLiveFolders::ReportSeen() {
  std::vector<std::string> entry_ids;
  base::ListValue ids;
  for (const auto& id : pending_.opened) {
    if (!reporting_.insert(id).second) continue;
    entry_ids.push_back(id);
    ids.Append(id);
  }
  if (entry_ids.empty()) return;
  Mutate("liveFolders.markRead", base::DictValue().Set("entryIds", std::move(ids)),
         base::BindOnce(&AuxLiveFolders::SeenReported, weak_.GetWeakPtr(), std::move(entry_ids)));
}

void AuxLiveFolders::SeenReported(std::vector<std::string> entry_ids, bool done) {
  for (const auto& id : entry_ids) {
    reporting_.erase(id);
    if (done) pending_.opened.erase(id);
  }
  if (done) {
    seen_retry_ = kSeenBatch;
    return;
  }
  // Their dots stay gone; the daemon hears of them with the next report.
  if (!seen_report_.IsRunning())
    seen_report_.Start(FROM_HERE, seen_retry_,
                       base::BindOnce(&AuxLiveFolders::ReportSeen, weak_.GetWeakPtr()));
  seen_retry_ = std::min(seen_retry_ * 2, kSeenRetryMost);
}

void AuxLiveFolders::Act(Ids live_folders::Pending::* held, const std::string& id,
                         std::string method) {
  (pending_.*held).insert(id);
  LayPending(marks_, unread_);
  observers_.Notify();
  Mutate(std::move(method), base::DictValue().Set("id", id),
         base::BindOnce(
             [](base::WeakPtr<AuxLiveFolders> self, Ids live_folders::Pending::* held,
                std::string id, bool) {
               if (!self) return;
               auto& ids = self->pending_.*held;
               if (const auto found = ids.find(id); found != ids.end()) ids.erase(found);
             },
             weak_.GetWeakPtr(), held, id));
}

void AuxLiveFolders::Update(const std::string& id) {
  // "Updating…" until the daemon's answer says how it went.
  Act(&live_folders::Pending::updating, id, "liveFolders.refresh");
}

void AuxLiveFolders::MarkAllRead(const std::string& id) {
  // Every dot of the folder goes now.
  Act(&live_folders::Pending::cleared, id, "liveFolders.markRead");
}

void AuxLiveFolders::StopUpdating(const std::string& id) {
  // The folder is an ordinary one now: its marks and dots go at once.
  Act(&live_folders::Pending::stopped, id, "liveFolders.remove");
}

void AuxLiveFolders::Create(BrowserWindowInterface& browser, const std::string& space_id,
                            const GURL& feed) {
  if (!feed.is_valid() || !feed.SchemeIsHTTPOrHTTPS()) return;
  reads_.Acted();
  Rpc("liveFolders.create", true,
      base::DictValue()
          .Set("spaceId", space_id)
          .Set("source", base::DictValue().Set("kind", "feed").Set("url", feed.spec())),
      base::BindOnce(
          [](base::WeakPtr<AuxLiveFolders> self, base::WeakPtr<BrowserWindowInterface> browser,
             std::string space_id, GURL feed, base::expected<base::Value, std::string> reply) {
            const auto* answer = reply.has_value() ? reply->GetIfDict() : nullptr;
            const auto* id = answer ? answer->FindString("id") : nullptr;
            const bool created = id && !id->empty();
            if (self) self->Mutated("liveFolders.create", Settled(), std::move(reply));
            // Refused or unreachable: the New dialog, with the address, says why
            // and tries again.
            if (!created && browser) OpenAccountRoute(*browser, NewRoute(space_id, feed));
          },
          weak_.GetWeakPtr(), browser.GetWeakPtr(), space_id, feed));
}

void AuxLiveFolders::Mutate(std::string method, base::DictValue input, Settled settled) {
  reads_.Acted();
  const std::string name = method;
  Rpc(std::move(method), true, std::move(input),
      base::BindOnce(&AuxLiveFolders::Mutated, weak_.GetWeakPtr(), name, std::move(settled)));
}

void AuxLiveFolders::Mutated(const std::string& method, Settled settled,
                             base::expected<base::Value, std::string> reply) {
  reads_.Acted();
  if (settled) std::move(settled).Run(reply.has_value());
  if (!reply.has_value())
    LOG(WARNING) << "Aux live folders: " << method << " failed: " << reply.error();
  // The marks as the daemon has them now, whether it went or not.
  Refresh();
}

void AuxLiveFolders::Rpc(std::string method, bool mutation, base::DictValue input,
                         AuxNativeTaskFeed::RpcCallback done) {
  if (!feed_)
    feed_ = std::make_unique<AuxNativeTaskFeed>(
        profile_, base::BindRepeating(&AuxLiveFolders::FeedUpdated, weak_.GetWeakPtr()));
  if (feed_ready_ && feed_->snapshot().state == AuxNativeTaskFeed::State::kReady) {
    feed_->Rpc(method, mutation, std::move(input),
               base::BindOnce(
                   [](base::WeakPtr<AuxLiveFolders> self, AuxNativeTaskFeed::RpcCallback done,
                      base::expected<base::Value, std::string> reply) {
                     // A failure may be the binding changing: the next call
                     // binds again first.
                     if (self && !reply.has_value()) self->feed_ready_ = false;
                     std::move(done).Run(std::move(reply));
                   },
                   weak_.GetWeakPtr(), std::move(done)));
    return;
  }
  waiting_.emplace_back(std::move(method), mutation, std::move(input), std::move(done));
  if (!waiting_deadline_.IsRunning())
    waiting_deadline_.Start(FROM_HERE, kBindDeadline,
                            base::BindOnce(&AuxLiveFolders::FailWaiting, weak_.GetWeakPtr(),
                                           "daemon did not answer"));
  feed_->Refresh();
}

void AuxLiveFolders::FeedUpdated(const AuxNativeTaskFeed::Snapshot& snapshot) {
  using FeedState = AuxNativeTaskFeed::State;
  if (snapshot.state == FeedState::kConnecting) return;
  if (snapshot.state != FeedState::kReady) {
    feed_ready_ = false;
    FailWaiting(base::UTF16ToUTF8(snapshot.error));
    return;
  }
  feed_ready_ = true;
  waiting_deadline_.Stop();
  // Each call may queue another; this list is the ones waiting now.
  auto calls = std::exchange(waiting_, {});
  auto self = weak_.GetWeakPtr();
  for (auto& call : calls) {
    if (!self) return;
    Rpc(std::move(call.method), call.mutation, std::move(call.input), std::move(call.done));
  }
}

void AuxLiveFolders::FailWaiting(const std::string& why) {
  waiting_deadline_.Stop();
  auto calls = std::exchange(waiting_, {});
  auto self = weak_.GetWeakPtr();
  for (auto& call : calls) {
    if (!self) return;
    std::move(call.done).Run(base::unexpected(why.empty() ? std::string("unavailable") : why));
  }
}
}  // namespace aux
