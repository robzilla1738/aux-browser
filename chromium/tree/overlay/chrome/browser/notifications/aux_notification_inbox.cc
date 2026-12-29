// Copyright 2026 Aux Authors
// SPDX-License-Identifier: Apache-2.0

#include "chrome/browser/notifications/aux_notification_inbox.h"

#include <optional>
#include <string_view>
#include <utility>

#include "base/base64.h"
#include "base/check.h"
#include "base/containers/span.h"
#include "base/functional/bind.h"
#include "base/json/json_writer.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/thread_pool.h"
#include "base/time/time.h"
#include "base/unguessable_token.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/aux/installation_auth.h"
#include "chrome/browser/content_settings/host_content_settings_map_factory.h"
#include "chrome/browser/notifications/aux_inbox_codec.h"
#include "chrome/browser/profiles/profile.h"
#include "components/content_settings/core/browser/host_content_settings_map.h"
#include "components/content_settings/core/common/content_settings_pattern.h"
#include "components/prefs/pref_service.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/common/child_process_id.h"
#include "extensions/browser/api/messaging/channel_endpoint.h"
#include "extensions/browser/api/messaging/message_port.h"
#include "extensions/browser/api/messaging/message_service.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/common/api/messaging/message.h"
#include "extensions/common/api/messaging/messaging_endpoint.h"
#include "extensions/common/api/messaging/port_context.h"
#include "extensions/common/api/messaging/port_id.h"
#include "sql/database.h"
#include "sql/statement.h"
#include "third_party/blink/public/common/notifications/platform_notification_data.h"
#include "ui/gfx/codec/png_codec.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace aux {
namespace {

constexpr char kDeliveryModes[] =
    "persistent_notifications.ai_delivery_mode_by_origin";
constexpr char kInboxEvent[] = "aux.inboxNotification";
constexpr char kPermissionEvent[] = "aux.notificationPermissionChanged";
constexpr base::TimeDelta kRetention = base::Days(30);
constexpr int kKeepNewest = 1000;

class InboxMessagePort final : public extensions::MessagePort {
 public:
  using MessagePort::MessagePort;
  bool IsValidPort() override { return true; }
  // One-way message: no reply is read and the port closes once sent.
  void DispatchOnMessage(extensions::Message) override {}
};

void Send(Profile& profile, const char* event, base::DictValue payload) {
  auto* registry = extensions::ExtensionRegistry::Get(&profile);
  if (!registry || !registry->enabled_extensions().GetByID(kAgentExtensionId)) {
    return;
  }
  auto* service = extensions::MessageService::Get(&profile);
  if (!service) {
    return;
  }

  payload.Set("type", event);
  auto serialized = base::WriteJson(payload);
  if (!serialized) {
    return;
  }
  const extensions::PortId id(base::UnguessableToken::Create(), 1, true,
                              extensions::mojom::SerializationFormat::kJson);
  auto delegate = service->GetChannelDelegate();
  service->OpenChannelToExtension(
      extensions::ChannelEndpoint(&profile), id,
      extensions::MessagingEndpoint::ForNativeApp(event),
      std::make_unique<InboxMessagePort>(delegate, id), kAgentExtensionId,
      GURL(), extensions::mojom::ChannelType::kSendMessage, std::string());
  if (delegate) {
    delegate->PostMessage(
        id, extensions::Message(std::move(*serialized), false, false));
  }
  if (delegate) {
    delegate->ClosePort(id, content::ChildProcessId(),
                        extensions::PortContext::ForNativeHost(), true,
                        std::string());
  }
}

// Writes one sealed row and prunes old ones. No plaintext fallback: a failure
// reaches the Agent as inbox_save_failed.
std::optional<int64_t> SaveEntry(const base::FilePath& path,
                                 const base::DictValue& payload,
                                 bool persistent) {
  sql::Database database(sql::Database::Tag("PermissionAuditingLogs"));
  if (!database.Open(path) ||
      !database.Execute(
          "CREATE TABLE IF NOT EXISTS inbox_entries ("
          "id INTEGER PRIMARY KEY AUTOINCREMENT, "
          "created_at INTEGER NOT NULL, site_url TEXT NOT NULL, "
          "encrypted_payload BLOB NOT NULL, is_persistent INTEGER NOT NULL)")) {
    return std::nullopt;
  }
  auto json = base::WriteJson(payload);
  if (!json) {
    return std::nullopt;
  }
  const auto key = LoadAgentInboxV2MasterKey(StateHome());
  if (!key) {
    return std::nullopt;
  }
  auto sealed = SealInboxV2(*json, *key);
  if (!sealed) {
    return std::nullopt;
  }
  {
    sql::Statement insert(database.GetUniqueStatement(
        "INSERT INTO inbox_entries "
        "(created_at, site_url, encrypted_payload, is_persistent) "
        "VALUES (?, ?, ?, ?)"));
    if (!insert.is_valid()) {
      return std::nullopt;
    }
    insert.BindTime(0, base::Time::Now());
    const auto* site_url = payload.FindString("site_url");
    insert.BindString(1, site_url ? *site_url : "");
    insert.BindBlob(2, base::as_byte_span(*sealed));
    insert.BindBool(3, persistent);
    if (!insert.Run()) {
      return std::nullopt;
    }
  }
  const int64_t id = database.GetLastInsertRowId();
  // Keep 30 days, at most the newest 1000 rows; the saved row stands either way.
  sql::Statement prune(database.GetUniqueStatement(
      "DELETE FROM inbox_entries WHERE created_at < ? OR id <= ("
      "SELECT id FROM inbox_entries ORDER BY id DESC LIMIT 1 OFFSET ?)"));
  if (prune.is_valid()) {
    prune.BindTime(0, base::Time::Now() - kRetention);
    prune.BindInt(1, kKeepNewest);
    (void)prune.Run();
  }
  return id;
}

std::optional<std::string> PermissionOrigin(const GURL& url) {
  if (!url.is_valid() || !url.SchemeIsHTTPOrHTTPS()) {
    return std::nullopt;
  }
  return url::Origin::Create(url).Serialize();
}

std::optional<std::string> PermissionOrigin(
    const ContentSettingsPattern& pattern) {
  if (!pattern.IsValid() || pattern == ContentSettingsPattern::Wildcard()) {
    return std::nullopt;
  }
  return PermissionOrigin(GURL(pattern.ToString()));
}

}  // namespace

NotificationInbox::NotificationInbox(Profile& profile)
    : profile_(profile.GetWeakPtr()) {
  permission_prefs_.Init(profile.GetPrefs());
  permission_prefs_.Add(
      kDeliveryModes,
      base::BindRepeating(&NotificationInbox::OnDeliveryModesChanged,
                          weak_.GetWeakPtr()));
  for (const auto& origin : CollectPermissionOrigins()) {
    std::string permission = ReadPermission(GURL(origin));
    if (permission != "default") {
      permission_snapshot_.emplace(origin, std::move(permission));
    }
  }
}

NotificationInbox::~NotificationInbox() = default;

void NotificationInbox::Shutdown() {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  permission_prefs_.RemoveAll();
  weak_.InvalidateWeakPtrs();
  profile_.reset();
}

bool NotificationInbox::IsAiOnly(const GURL& origin) const {
  if (!profile_) {
    return false;
  }
  return profile_->GetPrefs()
             ->GetDict(kDeliveryModes)
             .FindInt(origin.DeprecatedGetOriginAsURL().spec()) == 1;
}

void NotificationInbox::SaveAndDispatch(
    const std::string& notification_id,
    const GURL& origin,
    const GURL& context_url,
    const blink::PlatformNotificationData& data,
    const SkBitmap& image,
    bool persistent) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (!profile_) {
    return;
  }
  base::DictValue payload =
      base::DictValue()
          .Set("notification_id", notification_id)
          .Set("site_url", origin.DeprecatedGetOriginAsURL().spec())
          .Set("title", base::UTF16ToUTF8(data.title))
          .Set("body", base::UTF16ToUTF8(data.body))
          .Set("click_payload_base64",
               base::Base64Encode(base::as_byte_span(data.data)))
          .Set("is_persistent", persistent);
  if (context_url.is_valid()) {
    payload.Set("context_url", context_url.spec());
  }
  if (data.data_json) {
    payload.Set("click_payload_json", *data.data_json);
  }
  auto save_task = base::BindOnce(&NotificationInbox::Save, profile_->GetPath(),
                                  payload.Clone(), image, persistent);
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
      std::move(save_task),
      base::BindOnce(&NotificationInbox::DidSave, weak_.GetWeakPtr(),
                     std::move(payload)));
}

NotificationInbox::SaveResult NotificationInbox::Save(
    const base::FilePath& profile_path,
    base::DictValue payload,
    SkBitmap image,
    bool persistent) {
  SaveResult result;
  if (!image.drawsNothing()) {
    if (auto png = gfx::PNGCodec::EncodeBGRASkBitmap(image, false)) {
      result.image_base64 = base::Base64Encode(*png);
      payload.Set("image_png_base64", *result.image_base64);
    }
  }

  const base::FilePath path = profile_path.AppendASCII("AuxInbox");
  auto id = SaveEntry(path, payload, persistent);
  // One retry with a fresh database handle at the same path.
  if (!id) {
    id = SaveEntry(path, payload, persistent);
  }
  if (id) {
    result.entry_id = *id;
    result.success = true;
  }
  return result;
}

void NotificationInbox::DidSave(base::DictValue payload, SaveResult result) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (!profile_) {
    return;
  }
  if (result.image_base64) {
    payload.Set("image_png_base64", std::move(*result.image_base64));
  }
  if (result.success) {
    payload.Set("inbox_entry_id", base::NumberToString(result.entry_id));
  } else {
    payload.Set("inbox_save_failed", true);
  }
  Send(*profile_, kInboxEvent, std::move(payload));
}

std::set<std::string> NotificationInbox::CollectPermissionOrigins() const {
  std::set<std::string> origins;
  if (!profile_) {
    return origins;
  }
  auto* settings = HostContentSettingsMapFactory::GetForProfile(profile_.get());
  for (const auto& entry :
       settings->GetSettingsForOneType(ContentSettingsType::NOTIFICATIONS)) {
    if (auto origin = PermissionOrigin(entry.primary_pattern)) {
      origins.insert(*origin);
    }
  }
  for (const auto [url, value] :
       profile_->GetPrefs()->GetDict(kDeliveryModes)) {
    if (auto origin = PermissionOrigin(GURL(url))) {
      origins.insert(*origin);
    }
  }
  return origins;
}

std::string NotificationInbox::ReadPermission(const GURL& origin) const {
  if (!profile_ || !origin.is_valid() || !origin.SchemeIsHTTPOrHTTPS()) {
    return "default";
  }
  const GURL canonical = origin.DeprecatedGetOriginAsURL();
  auto* settings = HostContentSettingsMapFactory::GetForProfile(profile_.get());
  const auto permission = settings->GetContentSetting(
      canonical, canonical, ContentSettingsType::NOTIFICATIONS);
  switch (permission) {
    case CONTENT_SETTING_ALLOW:
      return IsAiOnly(canonical) ? "allow_for_ai" : "allow";
    case CONTENT_SETTING_BLOCK:
      return "deny";
    default:
      return "default";
  }
}

void NotificationInbox::OnContentSettingChanged(
    const ContentSettingsPattern& primary,
    const ContentSettingsPattern& secondary) {
  if (!profile_) {
    return;
  }
  std::set<std::string> origins;
  if (auto origin = PermissionOrigin(primary)) {
    origins.insert(*origin);
  }
  if (auto origin = PermissionOrigin(secondary)) {
    origins.insert(*origin);
  }
  if (origins.empty()) {
    origins = CollectPermissionOrigins();
  }
  RefreshPermissionOrigins(origins, "native_ui");
}

void NotificationInbox::OnDeliveryModesChanged() {
  RefreshPermissionOrigins(CollectPermissionOrigins(), "api");
}

void NotificationInbox::RefreshPermissionOrigins(
    const std::set<std::string>& origins,
    const char* source) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  auto self = weak_.GetWeakPtr();
  for (const auto& origin : origins) {
    if (!profile_) {
      return;
    }
    const GURL url(origin);
    auto permission = ReadPermission(url);
    auto previous = permission_snapshot_.find(origin);
    if (previous == permission_snapshot_.end()
            ? permission == "default"
            : previous->second == permission) {
      continue;
    }
    if (permission == "default") {
      permission_snapshot_.erase(origin);
    } else {
      permission_snapshot_.insert_or_assign(origin, permission);
    }
    // Leaving Allow drops the site's AI-only mode. The snapshot is updated
    // first because SetDict calls back into this class synchronously.
    if (permission == "default" || permission == "deny") {
      auto* settings =
          HostContentSettingsMapFactory::GetForProfile(profile_.get());
      const GURL canonical = url.DeprecatedGetOriginAsURL();
      if (settings->GetContentSetting(canonical, canonical,
                                      ContentSettingsType::NOTIFICATIONS) !=
          CONTENT_SETTING_ALLOW) {
        base::DictValue modes =
            profile_->GetPrefs()->GetDict(kDeliveryModes).Clone();
        if (modes.Remove(canonical.spec())) {
          profile_->GetPrefs()->SetDict(kDeliveryModes, std::move(modes));
          if (!self || !self->profile_) {
            return;
          }
        }
      }
    }
    Send(*profile_, kPermissionEvent,
         base::DictValue()
             .Set("origin", origin)
             .Set("permission", std::move(permission))
             .Set("source", source)
             .Set("timestamp",
                  base::Time::Now().InMillisecondsFSinceUnixEpoch()));
    if (!self) {
      return;
    }
  }
}

}  // namespace aux
