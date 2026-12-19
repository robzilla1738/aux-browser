// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_IMPORT_SERVICE_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_IMPORT_IMPORT_SERVICE_H_
#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/memory/weak_ptr.h"
#include "base/supports_user_data.h"
#include "chrome/browser/extensions/api/aux_browser_import/captured_source_password.h"
#include "chrome/browser/extensions/api/aux_browser_import/spaces_import.h"
#include "chrome/browser/profiles/profile.h"
#include "components/user_data_importer/common/imported_bookmark_entry.h"
#include "components/user_data_importer/utility/bookmark_parser.h"
namespace sessions {
class SerializedNavigationEntry;
}
namespace aux_import {
class ImportService final : public base::SupportsUserData::Data {
 public:
  static ImportService* Get(Profile*);
  explicit ImportService(Profile*);
  ~ImportService() override;
  using Reply =
      base::OnceCallback<void(std::optional<base::Value>, std::string)>;
  // Native standalone importer only. selected is the actual discovery row;
  // callback is consumed only at the real current-profile terminal barrier.
  std::string StartChromiumWebUIImport(
      std::string source, const base::DictValue& selected,
      base::OnceCallback<void(bool)> completed);
  void CancelChromiumWebUIImport(const std::string& job_id);
  // `space` is the Space of the window the calling page is in, empty outside
  // one: a bookmarks file's bookmarks go to that Space's list.
  void Invoke(std::string method,
              base::ListValue arguments,
              std::string extension_id,
              std::string space,
              Reply reply);

 private:
  struct Job;
  void DidDiscover(Reply reply, base::ListValue);
  void Next(std::string id);
  void DidStageChromium(std::string id, base::DictValue);
  void DidUpdateNativeImport(std::string id, std::string state,
                       std::string current_data_kind, double progress,
                       std::string error);
  void DidRead(std::string id, base::DictValue);
  void DidReadFirefoxSearchEngine(std::string id, base::DictValue data);
  void DidReadSafariPasswords(std::string id, base::DictValue data);
  void DidReadTabs(std::string id,
                   std::vector<sessions::SerializedNavigationEntry> tabs);
  void DidWritePasswords(std::string id, int written);
  // False when nothing changed hands: unusable data, or a default that is
  // managed or can't take this engine.
  bool ApplySearchEngine(const base::DictValue& data);
  // Reports the search engine skipped, with its reason; the import still
  // succeeds, even when the engine was all it asked for.
  void SkipSearchEngine(const std::string& id);
  void DidCreateGroup(std::string id, Profile* profile);
  void RetireEmptyGroup(std::string id);
  void DidReadSpaceTabs(std::string id, base::DictValue spaces,
                        base::DictValue data, base::DictValue tabs);
  void DidImportSpaces(std::string id, base::DictValue data,
                       std::optional<SpacesImported> imported);
  void DidReadFirefoxPasswords(std::string id, base::DictValue data);
  void TryPrimaryPassword(std::string id,
                          CapturedSourcePassword password,
                          base::OnceCallback<void(bool)> answer);
  void DidTryPrimaryPassword(std::string id,
                             base::OnceCallback<void(bool)> answer,
                             base::DictValue data);
  void SkipPrimaryPassword(std::string id);
  void DidReadZenSpaces(std::string id, base::DictValue spaces);
  void DidImportZenSpaces(std::string id, std::optional<SpacesImported> imported);
  void Skip(Job& job, std::string_view kind, std::string reason);
  void SkipZenSpaces(Job& job, std::string reason);
  void DidParseBookmarks(std::string id,
                         user_data_importer::BookmarkParser::ParsedBookmarks);
  void DidReadSafariBookmarks(
      std::string id,
      std::optional<std::vector<user_data_importer::ImportedBookmarkEntry>>
          bookmarks);
  void RecordCompleted(const Job& job);
  void FailJob(std::string id, std::string error);
  void ApplyChromiumCookies(std::string id);
  void DidApplyChromiumCookies(std::string id);
  void ApplySecret(std::string id);
  void DidWriteSecret(std::string id, bool accepted, bool skipped = false);
  void ApplyHistory(std::string id);
  void CompleteCategory(std::string id);
  void Emit(const Job&);
  base::ListValue PublicSources() const;
  base::WeakPtr<Profile> profile_;
  base::ListValue sources_;
  bool discovered_ = false;
  std::map<std::string, std::unique_ptr<Job>> jobs_;
  // Jobs now running in the profile of a new Space group, by id.
  std::map<std::string, base::WeakPtr<ImportService>> group_jobs_;
  base::WeakPtrFactory<ImportService> weak_{this};
};
}  // namespace aux_import
#endif
