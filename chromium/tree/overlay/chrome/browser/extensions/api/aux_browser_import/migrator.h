// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_MIGRATOR_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_MIGRATOR_H_
#include <string_view>
#include <vector>

#include "base/files/file_path.h"
#include "base/values.h"
#include "chrome/browser/extensions/api/aux_browser_import/source_crypto.h"
namespace aux_import {
// Why a source's default search engine was not brought over: the import's
// skipped reason, which people see as it is (import_service.cc PlainError).
inline constexpr char kSearchEngineNotTransferred[] =
    "The source default search engine could not be transferred.";
// Worker-only bounded SQLite backup snapshots and JSON reads. Never writes to
// the source profile. Paths come exclusively from native installed discovery.
base::DictValue ReadCategory(const base::FilePath& profile,
                             bool firefox,
                             std::string category);
base::ListValue DiscoverSources();
// Discover the selected browser’s profiles on the worker thread.
base::ListValue DiscoverChromiumSourceProfiles(std::string source);
// Finish the source snapshot for a current-profile import before
// any destination effect; source-key admission is shared by encrypted stores.
base::DictValue ReadChromiumMigrationSnapshot(
    const base::FilePath& profile,
    std::string source,
    std::vector<std::string> categories,
    bool include_extensions = false,
    bool read_bookmarks = true);
// Whether the profile's current bookmarks are the encrypted file (current
// Chromium writes EncryptedBookmarks2 and stops updating the plain one).
bool BookmarksNeedSourceKey(const base::FilePath& profile);
// The profile's bookmarks as import rows, from the encrypted file with `key`
// when that is the current one, else from the plain file; or {error}.
base::DictValue ReadChromiumBookmarks(const base::FilePath& profile,
                                      const SourceKey* key);
// Results remain in native worker/UI memory; never returned to extension RPC.
base::DictValue ReadEncryptedCategory(const base::FilePath& profile,
                                      std::string category,
                                      const SourceKey& key);
// The new-profile worker shares these readers with the import flow.
// Blob byte DTOs stay native and must not be serialized to extension RPC.
base::DictValue ReadEncryptedCategoryForClone(const base::FilePath& profile,
                                             std::string category,
                                             const SourceKey& key);
base::ListValue ReadArcSidebarBookmarksForClone(const base::FilePath& profile);
// Zen's workspaces as ImportSpaces takes them (see space_sources.h), with each
// workspace's open tabs if `open_tabs`. Empty when the profile has none.
base::DictValue ReadZenSpaces(const base::FilePath& profile, bool open_tabs);
// A Firefox-family profile's saved logins: {passwords, skippedRows}; or
// {primaryPassword} when `primary_password` doesn't open them; or
// {skipped: reason}. The password is used here and kept nowhere.
base::DictValue ReadFirefoxPasswords(const base::FilePath& profile,
                                     std::string_view primary_password);
// An Aside profile as the one Space it is: its name, icon and theme color.
base::DictValue ReadAsideSpace(const base::FilePath& profile);
base::DictValue ReadAuthorizedCategory(const base::FilePath& profile,
                                       bool firefox,
                                       std::string source,
                                       std::string category);
}  // namespace aux_import
#endif
