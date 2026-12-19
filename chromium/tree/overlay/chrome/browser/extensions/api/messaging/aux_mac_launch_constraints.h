// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#ifndef CHROME_BROWSER_EXTENSIONS_API_MESSAGING_AUX_MAC_LAUNCH_CONSTRAINTS_H_
#define CHROME_BROWSER_EXTENSIONS_API_MESSAGING_AUX_MAC_LAUNCH_CONSTRAINTS_H_

#include <cstdint>
#include <map>
#include <optional>
#include <set>
#include <string>

#include "base/containers/span.h"
#include "base/files/file_path.h"

namespace extensions {

struct ParentProcessCodeIdentity {
  ParentProcessCodeIdentity();
  ParentProcessCodeIdentity(const ParentProcessCodeIdentity&);
  ParentProcessCodeIdentity& operator=(const ParentProcessCodeIdentity&);
  ParentProcessCodeIdentity(ParentProcessCodeIdentity&&) noexcept;
  ParentProcessCodeIdentity& operator=(ParentProcessCodeIdentity&&) noexcept;
  ~ParentProcessCodeIdentity();

  std::string signing_identifier;
  std::string team_identifier;
  std::optional<int64_t> validation_category;
  std::map<std::string, bool> bool_entitlements;
  std::map<std::string, std::string> string_entitlements;
  std::set<std::string> present_entitlements;
};

enum class LaunchConstraintVerdict {
  kSatisfied,
  kUnsatisfied,
  kIndeterminate,
};

// Parses a macOS LaunchConstraints-parent blob (CS_MAGIC_LAUNCH_CONSTRAINT =
// 0xfade8181 header + DER-encoded Lightweight Code Requirement) and evaluates
// its `reqs` against `parent`.
// Fail-open by design: returns kIndeterminate on any parse error or unknown
// operator/fact so unfamiliar third-party hosts are never falsely blocked.
LaunchConstraintVerdict EvaluateParentLaunchConstraintBlob(
    base::span<const uint8_t> blob,
    const ParentProcessCodeIdentity& parent);

// Inspects `executable_path`'s macOS code signature for an embedded
// `LaunchConstraints-parent` blob and evaluates it against `parent`.
// Returns kSatisfied if no parent launch constraint is present.
LaunchConstraintVerdict EvaluateParentLaunchConstraintForFile(
    const base::FilePath& executable_path,
    const ParentProcessCodeIdentity& parent);

// Returns true ONLY when `executable_path` embeds a macOS parent launch
// constraint that is provably unsatisfied by the current browser process
// (e.g. Apple's PasswordManagerBrowserExtensionHelper when the browser lacks
// both `com.apple.developer.web-browser.public-key-credential` and an entry in
// Apple's hardcoded parent allowlist).
bool IsParentLaunchConstraintUnsatisfiedForCurrentProcess(
    const base::FilePath& executable_path);

}  // namespace extensions

#endif  // CHROME_BROWSER_EXTENSIONS_API_MESSAGING_AUX_MAC_LAUNCH_CONSTRAINTS_H_
