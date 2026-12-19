// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// Early packaged identity refusal. Header-only: no user state or native authority.
#ifndef CHROME_APP_AUX_PACKAGED_STATE_IDENTITY_H_
#define CHROME_APP_AUX_PACKAGED_STATE_IDENTITY_H_
#include <errno.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#include <mutex>
#include <set>
#include <string>
#include <string_view>
#include "base/apple/foundation_util.h"
#include "base/base_paths.h"
#include "base/containers/span.h"
#include "base/files/file_util.h"
#include "base/files/scoped_file.h"
#include "base/json/json_reader.h"
#include "base/numerics/safe_conversions.h"
#include "base/path_service.h"
#include "base/strings/string_util.h"
namespace aux::state_identity {
// No accepted-startup record, inherited environment or process-type switch can
// authorize an unaccepted state generation. This pure parser also serves the
// standalone synthetic native probe; it does not access user state or Keychain.
// A package says whose assembly it is. "aux" is the current value; "supplied"
// is what assemblies through build 577 wrote, and names the same package.
inline bool PackagedImplementationAllowed(const std::string* implementation) {
  return implementation &&
         (*implementation == "aux" || *implementation == "supplied");
}
inline bool PackagedIdentityMarkerAllowed(std::string_view json,
                                          int native_location_mode = 0,
                                          int* verified_mode = nullptr) {
  if (json.empty() || json.size() > 16 * 1024 * 1024) return false;
  auto marker = base::JSONReader::ReadDict(json, base::JSON_PARSE_RFC);
  if (!marker || marker->FindInt("version") != 1 ||
      !PackagedImplementationAllowed(marker->FindString("implementation"))) return false;
  // JSONReader accepts duplicate object keys. Reject duplicate TOP-LEVEL keys,
  // including escaped spellings, rather than let the parser select a generation.
  std::set<std::string> keys;
  int depth = 0;
  for (size_t index = 0; index < json.size(); ++index) {
    const char ch = json[index];
    if (ch == '"') {
      const size_t start = index++;
      while (index < json.size()) {
        if (json[index] == '\\') { index += 2; continue; }
        if (json[index] == '"') break;
        ++index;
      }
      if (index >= json.size()) return false;
      size_t next = index + 1;
      while (next < json.size() && base::IsAsciiWhitespace(json[next])) ++next;
      if (depth == 1 && next < json.size() && json[next] == ':') {
        auto key = base::JSONReader::Read(json.substr(start, index - start + 1),
                                         base::JSON_PARSE_RFC);
        if (!key || !key->is_string() || !keys.insert(key->GetString()).second)
          return false;
      }
    } else if (ch == '{' || ch == '[') {
      ++depth;
    } else if (ch == '}' || ch == ']') {
      --depth;
    }
  }
  const auto* profile_value = marker->Find("identityProfile");
  if (profile_value && !profile_value->is_string()) return false;
  const std::string_view profile = profile_value
      ? std::string_view(profile_value->GetString()) : std::string_view("compatibility");
  const auto* state_value = marker->Find("stateIdentityVersion");
  if (state_value && !state_value->is_int()) return false;
  const int state = state_value ? state_value->GetInt() : 1;
  // Compatibility builds still refuse state2. The distinct compiled ordinary
  // package mode below only permits attempting genuine native admission.
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP)
  // This only permits ATTEMPTING actual ordinary native admission. It does not
  // accept legacy state, settle migration, or mint any startup authority.
  const auto* mode = marker->FindString("nativeStartupMode");
  if (state != 2 || profile != "aux-v1" || !mode) return false;
  if (*mode == "ordinary-fresh-v1") {
    if (native_location_mode != 0 && native_location_mode != 8) return false;
    if (verified_mode) *verified_mode = 8;
    return true;
  }
  if (*mode == "ordinary-user-v1") {
    if (native_location_mode != 0 && native_location_mode != 9) return false;
    if (verified_mode) *verified_mode = 9;
    return true;
  }
  return false;
#else
  if (state != 1 || (profile != "compatibility" && profile != "aux-v1"))
    return false;
  if (verified_mode) *verified_mode = 0;
  return true;
#endif
}
inline bool PackagedIdentityMarkerAllowedAt(const base::FilePath& path,
                                            int native_location_mode = 0,
                                            int* verified_mode = nullptr) {
  if (!path.IsAbsolute() || base::MakeAbsoluteFilePath(path) != path)
    return false;
  base::ScopedFD fd(open(path.value().c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  struct stat before, after;
  if (!fd.is_valid() || fstat(fd.get(), &before) != 0 ||
      !S_ISREG(before.st_mode) ||
      (before.st_uid != getuid() && before.st_uid != 0) ||
      (before.st_mode & 0022) || before.st_nlink != 1 || before.st_size <= 0 ||
      before.st_size > 16 * 1024 * 1024) return false;
  std::string bytes(base::checked_cast<size_t>(before.st_size), '\0');
  size_t offset = 0;
  while (offset < bytes.size()) {
    auto remaining = base::span(bytes).subspan(offset);
    const ssize_t size = read(fd.get(), remaining.data(), remaining.size());
    if (size < 0 && errno == EINTR) continue;
    if (size <= 0) return false;
    offset += base::checked_cast<size_t>(size);
  }
  char extra;
  if (read(fd.get(), &extra, 1) != 0 || fstat(fd.get(), &after) != 0 ||
      before.st_dev != after.st_dev || before.st_ino != after.st_ino ||
      before.st_size != after.st_size || before.st_mode != after.st_mode ||
      before.st_uid != after.st_uid || before.st_nlink != after.st_nlink ||
      before.st_mtimespec.tv_sec != after.st_mtimespec.tv_sec ||
      before.st_mtimespec.tv_nsec != after.st_mtimespec.tv_nsec ||
      before.st_ctimespec.tv_sec != after.st_ctimespec.tv_sec ||
      before.st_ctimespec.tv_nsec != after.st_ctimespec.tv_nsec) return false;
  return PackagedIdentityMarkerAllowed(bytes, native_location_mode, verified_mode);
}
inline bool PackagedIdentityAllowsStartup(int native_location_mode = 0) {
  struct VerifiedBundleIdentity {
    std::mutex mutex;
    pid_t pid = -1;
    bool valid = false;
    int mode = -1;
  };
  static auto* cache = new VerifiedBundleIdentity;
  const pid_t self = getpid();
  {
    std::lock_guard<std::mutex> lock(cache->mutex);
    if (cache->valid && cache->pid == self) {
      return native_location_mode == 0 || cache->mode == 0 ||
             native_location_mode == cache->mode;
    }
  }
  base::FilePath executable;
  if (!base::PathService::Get(base::FILE_EXE, &executable)) return false;
  // GetAppBundlePath selects the OUTERMOST .app, including nested Helper.app
  // executables. Never search parent homes, accepted records or environment.
  const auto app = base::apple::GetAppBundlePath(executable);
  if (app.empty()) return false;
  int verified_mode = -1;
  if (!PackagedIdentityMarkerAllowedAt(
          app.AppendASCII("Contents/Resources/aux/bundle.json"),
          native_location_mode, &verified_mode)) {
    return false;
  }
  std::lock_guard<std::mutex> lock(cache->mutex);
  cache->pid = self;
  cache->valid = true;
  cache->mode = verified_mode;
  return true;
}

}  // namespace aux::state_identity
#endif
