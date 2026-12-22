// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// How a development build differs from the official release, in one place.
//
// The official build (is_official_build) serves its daemon on 127.0.0.1:21520
// and its authenticated DevTools on 45203, keeps its state in the macOS
// account's home and starts only code the Aux team signed. A development build
// runs beside an installed Aux without reaching it: its own ports, a home named
// by AUX_DEVELOPMENT_HOME that stands in for the account's (the same layout
// lives inside it, and the daemon's Keychain items are scoped by its path), and
// a local signature, ad hoc or personal, with the expected identifiers. Code
// directory hashes still pin every image wherever the release pins them.
//
// AUX_DEVELOPMENT_IDENTITY gives an official, fully optimized build the
// development identity, so its speed can be measured beside an installed Aux
// (chromium/flags.bench.gn). It is never shipped.
#ifndef CHROME_BROWSER_AUX_AUX_DEVELOPMENT_BUILD_H_
#define CHROME_BROWSER_AUX_AUX_DEVELOPMENT_BUILD_H_

#include <limits.h>
#include <pwd.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace aux::development {

#if defined(OFFICIAL_BUILD) && !defined(AUX_DEVELOPMENT_IDENTITY)
inline constexpr bool kBuild = false;
inline constexpr uint16_t kDaemonPort = 21520;
inline constexpr uint16_t kBrowserCdpPort = 45203;
#else
inline constexpr bool kBuild = true;
inline constexpr uint16_t kDaemonPort = 21620;
inline constexpr uint16_t kBrowserCdpPort = 45303;
#endif

inline constexpr char kHomeVariable[] = "AUX_DEVELOPMENT_HOME";

// The home in this user's account record.
inline std::optional<std::string> AccountHome() {
  std::vector<char> storage(16384);
  passwd entry{};
  passwd* found = nullptr;
  if (getpwuid_r(geteuid(), &entry, storage.data(), storage.size(), &found) != 0 ||
      !found || !found->pw_dir || found->pw_dir[0] != '/') {
    return std::nullopt;
  }
  return std::string(found->pw_dir);
}

// The checks a development home passes: an absolute, canonical folder other
// than "/" that this user owns and nobody else can enter, and not the
// account's own home, whose Aux state belongs to an installed Aux.
inline bool ValidHome(const std::string& path, uid_t owner,
                      const std::optional<std::string>& account_home) {
  if (path.size() < 2 || path.front() != '/' || path.back() == '/' ||
      path.size() >= PATH_MAX) {
    return false;
  }
  char canonical[PATH_MAX];
  struct stat value{};
  if (!realpath(path.c_str(), canonical) || path != canonical ||
      lstat(path.c_str(), &value) != 0 || !S_ISDIR(value.st_mode) ||
      value.st_uid != owner || (value.st_mode & 0077) != 0) {
    return false;
  }
  if (account_home) {
    char account[PATH_MAX];
    if (path == *account_home ||
        (realpath(account_home->c_str(), account) && path == account)) {
      return false;
    }
  }
  return true;
}

// A development build's home, or nothing: a development build never falls
// back to the account's home.
inline std::optional<std::string> Home() {
  const char* named = getenv(kHomeVariable);
  if (!named || !ValidHome(named, geteuid(), AccountHome())) return std::nullopt;
  return std::string(named);
}

// The home Aux keeps its state and logs in: the account's for the official
// build, the development home otherwise.
inline std::optional<std::string> StateHome() {
  if constexpr (kBuild) {
    return Home();
  } else {
    return AccountHome();
  }
}

// The code requirement for Aux code with `identifier`: signed by `team` with
// an Apple-issued certificate for the official build, any valid signature
// with that identifier for a development build.
inline std::string Requirement(std::string_view identifier, std::string_view team) {
  std::string text = "identifier \"" + std::string(identifier) + "\"";
  if constexpr (!kBuild) {
    text = "anchor apple generic and " + text + " and certificate leaf[subject.OU] = \"" +
           std::string(team) + "\"";
  }
  return text;
}

}  // namespace aux::development

#endif  // CHROME_BROWSER_AUX_AUX_DEVELOPMENT_BUILD_H_
