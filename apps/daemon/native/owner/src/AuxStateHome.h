// Copyright 2026 Aux Authors.
// Licensed under the Apache License, Version 2.0.
// The home the daemon keeps its state and logs in. The release takes the
// account's home from the user record. A development build (link.py
// --development) takes the home the browser names in AUX_DEVELOPMENT_HOME and
// never falls back to the account's, whose Aux state belongs to an installed Aux.
#ifndef AUX_NATIVE_OWNER_AUX_STATE_HOME_H_
#define AUX_NATIVE_OWNER_AUX_STATE_HOME_H_

#include <limits.h>
#include <pwd.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>

#include <array>
#include <optional>
#include <string>
#include <string_view>

namespace aux::native {

inline std::optional<std::string> AccountHome() {
  std::array<char, 16384> storage{};
  passwd entry{};
  passwd* found = nullptr;
  if (getpwuid_r(getuid(), &entry, storage.data(), storage.size(), &found) != 0 || !found ||
      !found->pw_dir || found->pw_dir[0] != '/')
    return std::nullopt;
  return std::string(found->pw_dir);
}

#if defined(AUX_DEVELOPMENT_BUILD)
// Canonical, a folder only this user can enter, and not the account's home.
inline std::optional<std::string> DevelopmentHome() {
  const char* named = getenv("AUX_DEVELOPMENT_HOME");
  std::array<char, PATH_MAX> canonical{}, account_canonical{};
  struct stat value{};
  if (!named || named[0] != '/' || !realpath(named, canonical.data()) ||
      std::string_view(named) != canonical.data() || std::string_view(named) == "/" ||
      lstat(named, &value) != 0 || !S_ISDIR(value.st_mode) || value.st_uid != getuid() ||
      (value.st_mode & 0077) != 0)
    return std::nullopt;
  if (const auto account = AccountHome();
      account && (*account == named ||
                  (realpath(account->c_str(), account_canonical.data()) &&
                   std::string_view(account_canonical.data()) == named)))
    return std::nullopt;
  return std::string(named);
}
#endif

inline std::optional<std::string> StateHome() {
#if defined(AUX_DEVELOPMENT_BUILD)
  return DevelopmentHome();
#else
  return AccountHome();
#endif
}

// Whether Aux code is checked against its team's certificate: the release
// only. A development build is signed locally, so it checks identifiers.
#if defined(AUX_DEVELOPMENT_BUILD)
inline constexpr bool kTeamSigned = false;
#else
inline constexpr bool kTeamSigned = true;
#endif

// The code requirement for Aux code with the literal `identifier`: signed by
// the literal `team` with an Apple-issued certificate for the release, any
// valid signature with that identifier for a development build. It is one
// string literal, so the image carries the requirement whole and assembly can
// check which helper a daemon was built for.
#if defined(AUX_DEVELOPMENT_BUILD)
#define AUX_CODE_REQUIREMENT(identifier, team) "identifier \"" identifier "\""
#else
#define AUX_CODE_REQUIREMENT(identifier, team)                      \
  "anchor apple generic and identifier \"" identifier                \
  "\" and certificate leaf[subject.OU] = \"" team "\""
#endif

}  // namespace aux::native

#endif  // AUX_NATIVE_OWNER_AUX_STATE_HOME_H_
