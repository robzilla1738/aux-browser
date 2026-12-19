// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/firefox_cookie_import.h"

#include <algorithm>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/functional/bind.h"
#include "base/memory/ref_counted.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "base/task/task_traits.h"
#include "base/task/thread_pool.h"
#include "base/time/time.h"
#include "chrome/browser/profiles/profile.h"
#include "content/public/browser/storage_partition.h"
#include "net/base/url_util.h"
#include "net/cookies/canonical_cookie.h"
#include "net/cookies/cookie_access_result.h"
#include "net/cookies/cookie_constants.h"
#include "net/cookies/cookie_options.h"
#include "net/cookies/cookie_partition_key.h"
#include "services/network/public/mojom/cookie_manager.mojom.h"
#include "sql/database.h"
#include "sql/statement.h"
#include "url/gurl.h"
#include "url/third_party/mozilla/url_parse.h"

namespace aux {
namespace {

struct StagedCookie {
  std::unique_ptr<net::CanonicalCookie> cookie;
  GURL source_url;
};

struct ReadResult {
  bool ok = false;
  std::vector<StagedCookie> cookies;
};

net::CookieSameSite MapSameSite(int value) {
  switch (value) {
    case 0:
      return net::CookieSameSite::NO_RESTRICTION;
    case 1:
      return net::CookieSameSite::LAX_MODE;
    case 2:
      return net::CookieSameSite::STRICT_MODE;
    default:
      return net::CookieSameSite::UNSPECIFIED;
  }
}

bool ParsePortField(std::string_view token, std::string& port_suffix) {
  int port = 0;
  if (!base::StringToInt(token, &port) || port < 1 || port > 65535 ||
      base::NumberToString(port) != token) {
    return false;
  }
  port_suffix = ":" + base::NumberToString(port);
  return true;
}

bool ParseOriginAttributes(std::string_view origin_attributes,
                           std::optional<net::CookiePartitionKey>& out_key) {
  out_key.reset();
  if (origin_attributes.empty()) {
    return true;
  }
  if (origin_attributes[0] != '^') {
    return false;
  }
  const GURL query_url(std::string("https://firefox.invalid/?")
                           .append(origin_attributes.substr(1)));
  if (!query_url.is_valid()) {
    return false;
  }
  bool saw_partition_key = false;
  for (net::QueryIterator it(query_url); !it.IsAtEnd(); it.Advance()) {
    if (it.GetKey() != "partitionKey") {
      return false;
    }
    if (saw_partition_key) {
      return false;
    }
    saw_partition_key = true;
    const std::string raw = it.GetUnescapedValue();
    if (raw.size() < 2 || raw.front() != '(' || raw.back() != ')') {
      return false;
    }
    const std::string_view inner = std::string_view(raw).substr(1, raw.size() - 2);
    const std::vector<std::string_view> parts = base::SplitStringPiece(
        inner, ",", base::KEEP_WHITESPACE, base::SPLIT_WANT_ALL);
    if (parts.size() < 2 || parts.size() > 4) {
      return false;
    }
    const std::string_view scheme = parts[0];
    if (scheme != "http" && scheme != "https") {
      return false;
    }
    std::string host(parts[1]);
    if (host.empty()) {
      return false;
    }
    std::replace(host.begin(), host.end(), '+', ':');

    std::string port_suffix;
    bool cross_site = false;
    if (parts.size() == 3) {
      if (parts[2] == "f") {
        cross_site = true;
      } else if (!ParsePortField(parts[2], port_suffix)) {
        return false;
      }
    } else if (parts.size() == 4) {
      if (!ParsePortField(parts[2], port_suffix) || parts[3] != "f") {
        return false;
      }
      cross_site = true;
    }

    const std::string site =
        std::string(scheme) + "://" + host + port_suffix;
    auto parsed = net::CookiePartitionKey::FromStorage(site, cross_site);
    if (!parsed.has_value() || !parsed->has_value()) {
      return false;
    }
    out_key = std::move(*parsed);
  }
  return saw_partition_key;
}

ReadResult ReadFirefoxCookiesOnWorker(const base::FilePath& source_profile) {
  ReadResult result;
  const base::FilePath src_db = source_profile.AppendASCII("cookies.sqlite");
  if (!base::PathExists(src_db)) {
    result.ok = true;
    return result;
  }

  base::ScopedTempDir temp_dir;
  if (!temp_dir.CreateUniqueTempDir()) {
    return result;
  }
  const base::FilePath dst_db =
      temp_dir.GetPath().AppendASCII("cookies.sqlite");
  if (!base::CopyFile(src_db, dst_db)) {
    return result;
  }
  for (const char* suffix : {"cookies.sqlite-wal", "cookies.sqlite-shm",
                             "cookies.sqlite-journal"}) {
    const base::FilePath sidecar = source_profile.AppendASCII(suffix);
    if (base::PathExists(sidecar) &&
        !base::CopyFile(sidecar, temp_dir.GetPath().AppendASCII(suffix))) {
      return result;
    }
  }

  sql::Database db(sql::Database::Tag("FirefoxImporter"));
  if (!db.Open(dst_db)) {
    return result;
  }
  if (!db.DoesTableExist("moz_cookies")) {
    return result;
  }
  if (!db.DoesColumnExist("moz_cookies", "host") ||
      !db.DoesColumnExist("moz_cookies", "name") ||
      !db.DoesColumnExist("moz_cookies", "path") ||
      !db.DoesColumnExist("moz_cookies", "value") ||
      !db.DoesColumnExist("moz_cookies", "creationTime") ||
      !db.DoesColumnExist("moz_cookies", "expiry") ||
      !db.DoesColumnExist("moz_cookies", "lastAccessed") ||
      !db.DoesColumnExist("moz_cookies", "isSecure") ||
      !db.DoesColumnExist("moz_cookies", "isHttpOnly")) {
    return result;
  }

  const bool has_same_site = db.DoesColumnExist("moz_cookies", "sameSite");
  const bool has_origin_attrs =
      db.DoesColumnExist("moz_cookies", "originAttributes");
  const bool has_scheme_map = db.DoesColumnExist("moz_cookies", "schemeMap");
  const bool has_update_time = db.DoesColumnExist("moz_cookies", "updateTime");
  const bool has_in_browser =
      db.DoesColumnExist("moz_cookies", "inBrowserElement");

  std::string query =
      "SELECT host, name, path, value, creationTime, expiry, lastAccessed, "
      "isSecure, isHttpOnly";
  query += has_same_site ? ", sameSite" : ", 256";
  query += has_origin_attrs ? ", originAttributes" : ", ''";
  query += has_scheme_map ? ", schemeMap" : ", 0";
  query += has_update_time ? ", updateTime" : ", creationTime";
  query += has_in_browser ? ", inBrowserElement" : ", 0";
  query += " FROM moz_cookies";

  sql::Statement stmt(db.GetUniqueStatement(query));
  if (!stmt.is_valid()) {
    return result;
  }

  const base::Time now = base::Time::Now();
  while (stmt.Step()) {
    const std::string host = stmt.ColumnString(0);
    const std::string name = stmt.ColumnString(1);
    const std::string path = stmt.ColumnString(2);
    const std::string value = stmt.ColumnString(3);
    const int64_t creation_us = stmt.ColumnInt64(4);
    const int64_t expiry_sec = stmt.ColumnInt64(5);
    const int64_t last_accessed_us = stmt.ColumnInt64(6);
    const bool is_secure = stmt.ColumnInt(7) != 0;
    const bool is_http_only = stmt.ColumnInt(8) != 0;
    const int same_site_raw = stmt.ColumnInt(9);
    const std::string origin_attrs = stmt.ColumnString(10);
    const int scheme_map = stmt.ColumnInt(11);
    const int64_t update_us = stmt.ColumnInt64(12);
    const int in_browser = stmt.ColumnInt(13);

    if (in_browser != 0 || host.empty() || expiry_sec <= 0) {
      continue;
    }
    const bool https = is_secure || ((scheme_map & 2) != 0);
    if (!https && (scheme_map & 1) == 0) {
      continue;
    }
    const base::Time expires =
        base::Time::FromSecondsSinceUnixEpoch(expiry_sec);
    if (expires <= now) {
      continue;
    }

    std::optional<net::CookiePartitionKey> partition_key;
    if (!ParseOriginAttributes(origin_attrs, partition_key)) {
      continue;
    }
    if (partition_key.has_value() && !is_secure) {
      continue;
    }

    std::string url_host = host;
    if (!url_host.empty() && url_host[0] == '.') {
      url_host.erase(0, 1);
    }
    if (url_host.empty()) {
      continue;
    }
    const std::string scheme = https ? "https" : "http";
    std::string url_path = path;
    if (url_path.empty() || url_path[0] != '/') {
      url_path.insert(0, "/");
    }
    GURL source_url(scheme + "://" + url_host + url_path);
    if (!source_url.is_valid()) {
      source_url = GURL(scheme + "://" + url_host + "/");
    }
    if (!source_url.is_valid()) {
      continue;
    }

    const base::Time creation =
        base::Time::UnixEpoch() + base::Microseconds(creation_us);
    const base::Time last_access =
        base::Time::UnixEpoch() + base::Microseconds(last_accessed_us);
    const base::Time last_update =
        base::Time::UnixEpoch() + base::Microseconds(update_us);

    auto cookie = net::CanonicalCookie::FromStorage(
        name, value, host, path, creation, expires, last_access, last_update,
        is_secure, is_http_only, MapSameSite(same_site_raw),
        net::COOKIE_PRIORITY_DEFAULT, std::move(partition_key),
        https ? net::CookieSourceScheme::kSecure
              : net::CookieSourceScheme::kNonSecure,
        url::PORT_UNSPECIFIED, net::CookieSourceType::kOther,
        net::CanonicalCookieFromStorageCallSite::kCookieManager);
    if (!cookie) {
      continue;
    }
    result.cookies.push_back({std::move(cookie), std::move(source_url)});
  }

  if (!stmt.Succeeded()) {
    return result;
  }
  result.ok = true;
  return result;
}

class CookieWriteTracker : public base::RefCounted<CookieWriteTracker> {
 public:
  CookieWriteTracker(size_t pending,
                     base::RepeatingCallback<bool()> is_running,
                     base::OnceCallback<void(bool)> settled)
      : pending_(pending),
        is_running_(std::move(is_running)),
        settled_(std::move(settled)) {}

  void OnOneComplete(net::CookieAccessResult result) {
    if (!is_running_ || !is_running_.Run()) {
      return;
    }
    if (result.status.IsInclude()) {
      any_included_ = true;
    }
    if (--pending_ > 0) {
      return;
    }
    if (settled_) {
      std::move(settled_).Run(any_included_);
    }
  }

 private:
  friend class base::RefCounted<CookieWriteTracker>;
  ~CookieWriteTracker() = default;

  size_t pending_ = 0;
  bool any_included_ = false;
  base::RepeatingCallback<bool()> is_running_;
  base::OnceCallback<void(bool)> settled_;
};

void ApplyReadResult(base::WeakPtr<Profile> profile,
                     base::RepeatingCallback<bool()> is_running,
                     base::OnceCallback<void(bool)> prepared,
                     base::OnceCallback<void(bool)> settled,
                     std::unique_ptr<ReadResult> result) {
  if (!is_running || !is_running.Run()) {
    if (prepared) {
      std::move(prepared).Run(false);
    }
    return;
  }
  if (!result || !result->ok) {
    if (settled) {
      std::move(settled).Run(false);
    }
    if (prepared) {
      std::move(prepared).Run(false);
    }
    return;
  }
  if (result->cookies.empty()) {
    if (settled) {
      std::move(settled).Run(true);
    }
    if (prepared) {
      std::move(prepared).Run(true);
    }
    return;
  }
  if (!profile) {
    if (settled) {
      std::move(settled).Run(false);
    }
    if (prepared) {
      std::move(prepared).Run(false);
    }
    return;
  }
  content::StoragePartition* partition = profile->GetDefaultStoragePartition();
  network::mojom::CookieManager* manager =
      partition ? partition->GetCookieManagerForBrowserProcess() : nullptr;
  if (!manager) {
    if (settled) {
      std::move(settled).Run(false);
    }
    if (prepared) {
      std::move(prepared).Run(false);
    }
    return;
  }

  auto tracker = base::MakeRefCounted<CookieWriteTracker>(
      result->cookies.size(), std::move(is_running), std::move(settled));
  const net::CookieOptions options = net::CookieOptions::MakeAllInclusive();
  for (auto& item : result->cookies) {
    manager->SetCanonicalCookie(
        *item.cookie, item.source_url, options,
        base::BindOnce(&CookieWriteTracker::OnOneComplete, tracker));
  }
  if (prepared) {
    std::move(prepared).Run(true);
  }
}

}  // namespace

void PrepareFirefoxCookies(base::WeakPtr<Profile> profile,
                           const base::FilePath& source_profile,
                           base::RepeatingCallback<bool()> is_running,
                           base::OnceCallback<void(bool)> prepared,
                           base::OnceCallback<void(bool)> settled) {
  auto result = std::make_unique<ReadResult>();
  ReadResult* raw_result = result.get();
  base::ThreadPool::PostTaskAndReply(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
      base::BindOnce(
          [](const base::FilePath& path, ReadResult* out) {
            *out = ReadFirefoxCookiesOnWorker(path);
          },
          source_profile, raw_result),
      base::BindOnce(&ApplyReadResult, std::move(profile),
                     std::move(is_running), std::move(prepared),
                     std::move(settled), std::move(result)));
}

}  // namespace aux
