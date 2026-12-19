// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/ui/views/profiles/aux_profile_display_label.h"

#include <utility>

#include "base/strings/strcat.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_attributes_entry.h"
#include "chrome/grit/generated_resources.h"
#include "components/prefs/pref_service.h"
#include "ui/base/l10n/l10n_util.h"

namespace aux {
namespace {

std::u16string LabelOrDefault(std::u16string name) {
  if (name.empty()) {
    return l10n_util::GetStringUTF16(IDS_AUX_PROFILE);
  }
  return name;
}

std::u16string AccountLabel(const ProfileAttributesEntry& entry,
                            const Profile* profile) {
  const auto* prefs =
      profile && !profile->IsOffTheRecord() ? profile->GetPrefs() : nullptr;
  if (prefs && prefs->FindPreference(kAccountDisplayName)) {
    auto label = base::UTF8ToUTF16(prefs->GetString(kAccountDisplayName));
    if (!label.empty()) {
      return label;
    }
  }

  auto name = entry.GetGAIANameToDisplay();
  if (name.empty()) {
    name = entry.GetUserName();
  }
  return name.empty() ? entry.GetLocalProfileName() : name;
}

}  // namespace

std::u16string ProfileDisplayLabel(const ProfileAttributesEntry* entry,
                                   const Profile* loaded_profile,
                                   size_t visible_profile_count) {
  if (!entry || visible_profile_count < 2) {
    return LabelOrDefault(entry ? entry->GetName() : std::u16string());
  }

  auto label = AccountLabel(*entry, loaded_profile);
  auto local = entry->GetLocalProfileName();
  if (local.empty()) {
    local = entry->GetName();
  }
  if (label.empty()) {
    return LabelOrDefault(std::move(local));
  }
  if (!local.empty() && !base::EqualsCaseInsensitiveASCII(label, local)) {
    return base::StrCat({label, u" (", local, u")"});
  }
  return label;
}

}  // namespace aux
