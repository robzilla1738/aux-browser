#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_CHROMIUM_CLONE_PHOTO_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_CHROMIUM_CLONE_PHOTO_H_
class Profile;
class ProfileAttributesEntry;
namespace aux_import {
struct ChromiumClonePhoto;
// Decode the profile photo with NSImage and update both profile records.
void ApplyChromiumClonePhoto(Profile& profile, ProfileAttributesEntry& entry,
                             const ChromiumClonePhoto& photo);
}  // namespace aux_import
#endif
