// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_PROFILES_AUX_PROFILE_DISPLAY_LABEL_H_
#define CHROME_BROWSER_UI_VIEWS_PROFILES_AUX_PROFILE_DISPLAY_LABEL_H_

#include <cstddef>
#include <string>

class Profile;
class ProfileAttributesEntry;
namespace aux {
// The account display name belongs to the profile preferences.
inline constexpr char kAccountDisplayName[] = "aux.account_display_name";
// The profile menu and preview page share the display label.
// `loaded_profile` may be null; this function never loads a profile.
std::u16string ProfileDisplayLabel(const ProfileAttributesEntry* entry,
                                   const Profile* loaded_profile,
                                   size_t visible_profile_count);
}  // namespace aux
#endif  // CHROME_BROWSER_UI_VIEWS_PROFILES_AUX_PROFILE_DISPLAY_LABEL_H_
