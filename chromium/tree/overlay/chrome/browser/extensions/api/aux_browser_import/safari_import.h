// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_SAFARI_IMPORT_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_SAFARI_IMPORT_H_

#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "base/functional/callback.h"
#include "components/user_data_importer/common/imported_bookmark_entry.h"

namespace base { class FilePath; }
class Profile;
namespace aux_import {
// Manage the Safari archive import through its native callbacks.
class SafariImport {
 public:
  using Update = base::RepeatingCallback<void(std::string state,
                                              std::string current_data_kind,
                                              double progress,
                                              std::string error)>;
  SafariImport(Profile* profile, bool import_bookmarks, bool import_history,
               Update update);
  ~SafariImport();
  SafariImport(const SafariImport&) = delete;
  SafariImport& operator=(const SafariImport&) = delete;
  void Start(std::string archive);
  // WebUI already owns a validated selection; do not read/re-stage it.
  void StartFilePath(const base::FilePath& archive);
  bool commit_started() const;
  void Cancel();

 private:
  class Impl;
  std::unique_ptr<Impl> impl_;
};

// Safari's bookmarks read where Safari keeps them, with no export, by
// Chromium's Safari importer. macOS lets Aux read them once the person gives
// Aux Full Disk Access; Safari's import source then says `readsBookmarks`.
class SafariBookmarks {
 public:
  // Gets the bookmarks once the importer is done, empty when Safari's file
  // holds none, or nothing when macOS kept the file from Aux (Full Disk Access
  // taken back). Never runs once this is gone.
  using Read = base::OnceCallback<void(
      std::optional<std::vector<user_data_importer::ImportedBookmarkEntry>>
          bookmarks)>;
  SafariBookmarks(Profile* profile, Read read);
  ~SafariBookmarks();
  SafariBookmarks(const SafariBookmarks&) = delete;
  SafariBookmarks& operator=(const SafariBookmarks&) = delete;
  void Start();

 private:
  class Impl;
  std::unique_ptr<Impl> impl_;
};
}  // namespace aux_import
#endif
