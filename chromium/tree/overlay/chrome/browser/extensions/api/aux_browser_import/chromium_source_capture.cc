// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/chromium_source_capture.h"

#include <string_view>
#include <utility>

#include "base/files/file_util.h"
#include "chrome/browser/extensions/api/aux_browser_import/source_crypto.h"

namespace aux_import {
namespace {

std::string_view SourceKeyName(ChromiumCloneSource source) {
  switch (source) {
    case ChromiumCloneSource::kArc:
      return "arc";
    case ChromiumCloneSource::kBrave:
      return "brave";
    case ChromiumCloneSource::kAtlas:
      return {};
    case ChromiumCloneSource::kChrome:
      return "chrome";
    case ChromiumCloneSource::kComet:
      return "comet";
    case ChromiumCloneSource::kDia:
      return "dia";
    case ChromiumCloneSource::kEdge:
      return "edge";
    case ChromiumCloneSource::kHelium:
      return "helium";
  }
}

}  // namespace

ChromiumCapturedNewTargetSource CaptureChromiumNewTargetSource(
    ChromiumNewTargetSelection selection) {
  ChromiumCapturedNewTargetSource captured{std::move(selection), std::nullopt};
  const std::string_view source_id = SourceKeyName(captured.selection.source);
  const base::FilePath& profile_dir = captured.selection.source_profile;
  if (source_id.empty() || !base::DirectoryExists(profile_dir)) {
    return captured;
  }
  if (base::PathExists(profile_dir.AppendASCII("Network").AppendASCII("Cookies")) ||
      base::PathExists(profile_dir.AppendASCII("Cookies"))) {
    captured.password = CaptureSourcePassword(source_id);
  }
  return captured;
}

}  // namespace aux_import
