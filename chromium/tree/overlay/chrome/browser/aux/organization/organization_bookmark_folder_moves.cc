// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/organization/organization_bookmark_folder_moves.h"

#include <algorithm>
#include <map>
#include <optional>
#include <set>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/raw_ptr.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "base/uuid.h"
#include "base/values.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/tabs/aux_bookmark_tab_representation.h"
#include "chrome/browser/ui/tabs/aux_pinned_tab_entry_identity.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_space_bookmarks.h"
#include "chrome/browser/ui/views/frame/aux_vertical_tab_bookmark_expansion.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "components/bookmarks/browser/bookmark_utils.h"
#include "components/bookmarks/common/bookmark_pref_names.h"
#include "components/prefs/pref_service.h"
#include "content/public/browser/web_contents.h"
#include "crypto/hash.h"
#include "url/gurl.h"

namespace aux::organization {
namespace {
using bookmarks::BookmarkModel;
using bookmarks::BookmarkNode;

constexpr char kMoveMarker[] = "aux_tab_folder_move";
constexpr char kWriting[] = "writing";
constexpr char kWritten[] = "written";

struct CopyRow {
  std::string id;
  std::u16string title;
  std::string icon;
  GURL url;
  size_t parent = 0;
  size_t index = 0;
  size_t child_count = 0;
  base::Uuid uuid;
};

base::Uuid CopyId(std::string_view operation, std::string_view logical_id) {
  // RFC 9562 version 8. Use a stable, distinct identity when the same
  // logical folder is moved again after a failed operation or a user Undo.
  const auto digest = crypto::hash::Sha256(
      "Aux bookmark folder move:" + std::string(operation) +
      std::string(logical_id));
  std::string encoded = base::HexEncodeLower(base::span(digest).first<16>());
  encoded[12] = '8';
  encoded[16] = "89ab"[digest[8] & 3];
  encoded.insert(20, "-");
  encoded.insert(16, "-");
  encoded.insert(12, "-");
  encoded.insert(8, "-");
  return base::Uuid::ParseLowercase(encoded);
}

std::vector<CopyRow> CopyRows(const Snapshot& snapshot,
                              const std::string& folder_id,
                              std::string_view operation) {
  const auto root = snapshot.entries.find(folder_id);
  if (root == snapshot.entries.end() ||
      root->second.kind != EntryKind::kFolder || IsPin(root->second) ||
      root->second.archive_operation_id != operation) {
    return {};
  }
  struct PendingRow {
    raw_ptr<const Entry> source;
    size_t parent;
    size_t index;
  };
  const ChildIndex children(snapshot, root->second.archived);
  std::vector<PendingRow> pending{{&root->second, 0, 0}};
  std::vector<CopyRow> rows;
  while (!pending.empty()) {
    const auto [entry, parent, index] = pending.back();
    pending.pop_back();
    GURL url;
    if (entry->kind == EntryKind::kTab) {
      url = GURL(entry->current_url.empty() ? entry->launch_url
                                           : entry->current_url);
      if (!CanKeepPageUrl(url))
        return {};
    }
    const size_t row = rows.size();
    rows.push_back({entry->id, base::UTF8ToUTF16(entry->title), entry->icon,
                    std::move(url), parent, index, 0,
                    operation.empty() ? base::Uuid()
                    : row == 0        ? base::Uuid::ParseLowercase(operation)
                                      : CopyId(operation, entry->id)});
    const size_t first_child = pending.size();
    for (const auto& id : children.Of(entry->space_id, entry->id)) {
      const auto& child = snapshot.entries.at(id);
      if (child.archive_operation_id == operation) {
        pending.push_back({&child, row, rows.back().child_count++});
      }
    }
    std::reverse(pending.begin() + first_child, pending.end());
  }
  return rows;
}

const BookmarkNode* LocalBookmark(const BookmarkModel& bookmarks,
                                  const base::Uuid& uuid) {
  return bookmarks.GetNodeByUuid(
      uuid, BookmarkModel::NodeTypeForUuidLookup::kLocalOrSyncableNodes);
}

bool IsUnderLocalRoot(const BookmarkModel& bookmarks,
                      const BookmarkNode* node) {
  for (const auto* ancestor = node; ancestor; ancestor = ancestor->parent()) {
    if (ancestor == bookmarks.bookmark_bar_node() ||
        ancestor == bookmarks.other_node() ||
        ancestor == bookmarks.mobile_node()) {
      return true;
    }
  }
  return false;
}

const BookmarkNode* Destination(Profile& profile, const BookmarkModel& bookmarks,
                                const BookmarkFolderMove& move) {
  const auto* node =
      LocalBookmark(bookmarks, base::Uuid::ParseLowercase(move.destination_folder_id));
  if (!node || !node->is_folder() ||
      SpaceOfBookmark(profile, *node) != move.source_space_id) {
    return nullptr;
  }
  // Managed and account roots are outside the local bookmark file this
  // transaction flushes.
  return IsUnderLocalRoot(bookmarks, node) ? node : nullptr;
}

std::set<int64_t> ReadExpandedBookmarkFolderIds(const PrefService* prefs) {
  std::set<int64_t> expanded;
  if (!prefs || !prefs->FindPreference(kExpandedBookmarkFolderIdsPref)) {
    return expanded;
  }
  for (const base::Value& value :
       prefs->GetList(kExpandedBookmarkFolderIdsPref)) {
    int64_t id = 0;
    if (value.is_string() && base::StringToInt64(value.GetString(), &id)) {
      expanded.insert(id);
    }
  }
  return expanded;
}

void AddExpandedBookmarkFolderIds(PrefService* prefs,
                                  const std::vector<int64_t>& ids) {
  if (ids.empty() || !prefs ||
      !prefs->FindPreference(kExpandedBookmarkFolderIdsPref)) {
    return;
  }
  std::set<int64_t> expanded = ReadExpandedBookmarkFolderIds(prefs);
  const size_t before = expanded.size();
  for (int64_t id : ids) {
    expanded.insert(id);
  }
  if (expanded.size() == before) {
    return;
  }
  base::ListValue values;
  for (int64_t id : expanded) {
    values.Append(base::NumberToString(id));
  }
  prefs->SetList(kExpandedBookmarkFolderIdsPref, std::move(values));
}

void RebindLiveTabsFromBookmarks(
    Profile& profile,
    const std::map<int64_t, std::string>& logical_by_bookmark_id) {
  if (logical_by_bookmark_id.empty()) {
    return;
  }
  ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
      [&](BrowserWindowInterface* browser) {
        if (browser->GetProfile() != &profile || !browser->GetTabStripModel()) {
          return true;
        }
        bool rebound = false;
        for (auto* tab : *browser->GetTabStripModel()) {
          auto* contents = tab->GetContents();
          if (!contents) {
            continue;
          }
          const auto represented = GetBookmarkTabRepresentation(contents);
          if (!represented) {
            continue;
          }
          const auto found = logical_by_bookmark_id.find(represented->node_id);
          if (found == logical_by_bookmark_id.end()) {
            continue;
          }
          RememberPinnedTabEntryId(*contents, found->second);
          ClearBookmarkTabRepresentation(contents);
          rebound = true;
        }
        if (rebound) {
          if (auto* window =
                  AuxOrganizationWindowController::FromBrowser(browser)) {
            window->RefreshOrdinaryEligibility();
          }
        }
        return true;
      });
}

void RebindLiveTabsBackToBookmarks(
    Profile& profile,
    const BookmarkModel& bookmarks,
    const std::map<std::string, int64_t>& bookmark_by_logical_id) {
  if (bookmark_by_logical_id.empty()) {
    return;
  }
  ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
      [&](BrowserWindowInterface* browser) {
        if (browser->GetProfile() != &profile || !browser->GetTabStripModel()) {
          return true;
        }
        bool rebound = false;
        for (auto* tab : *browser->GetTabStripModel()) {
          auto* contents = tab->GetContents();
          if (!contents) {
            continue;
          }
          const auto logical_id = GetRememberedPinnedTabEntryId(*contents);
          if (!logical_id) {
            continue;
          }
          const auto found = bookmark_by_logical_id.find(*logical_id);
          if (found == bookmark_by_logical_id.end()) {
            continue;
          }
          const auto* node =
              bookmarks::GetBookmarkNodeByID(&bookmarks, found->second);
          if (!node || !node->is_url()) {
            continue;
          }
          const GURL& url = contents->GetLastCommittedURL().is_valid()
                                ? contents->GetLastCommittedURL()
                                : node->url();
          SetBookmarkTabRepresentation(
              contents, node->id(),
              std::string(url.has_host() ? url.host() : url.scheme()));
          ClearRememberedPinnedTabEntryId(*contents);
          rebound = true;
        }
        if (rebound) {
          if (auto* window =
                  AuxOrganizationWindowController::FromBrowser(browser)) {
            window->RefreshOrdinaryEligibility();
          }
        }
        return true;
      });
}

std::string MoveMarker(const BookmarkNode* node) {
  std::string value;
  if (node)
    node->GetMetaInfo(kMoveMarker, &value);
  return value;
}

enum class Match { kAbsent, kPartial, kExact, kChanged };

Match Inspect(const BookmarkModel& bookmarks,
              const std::vector<CopyRow>& rows,
              const BookmarkNode* destination) {
  const auto* root = LocalBookmark(bookmarks, rows.front().uuid);
  if (!root) {
    return std::ranges::any_of(rows, [&](const auto& row) {
      return LocalBookmark(bookmarks, row.uuid) != nullptr;
    }) ? Match::kChanged : Match::kAbsent;
  }
  if (!destination || root->parent() != destination ||
      (MoveMarker(root) != kWriting && MoveMarker(root) != kWritten)) {
    return Match::kChanged;
  }
  bool partial = false;
  std::vector<size_t> found_children(rows.size());
  std::vector<size_t> actual_children(rows.size());
  for (size_t index = 0; index < rows.size(); ++index) {
    const auto& row = rows[index];
    const auto* node = LocalBookmark(bookmarks, row.uuid);
    if (!node) {
      partial = true;
      continue;
    }
    const auto* parent = index == 0
                             ? destination
                             : LocalBookmark(bookmarks, rows[row.parent].uuid);
    std::string icon;
    node->GetMetaInfo(kBookmarkFolderIconKey, &icon);
    if (!parent || node->parent() != parent ||
        (index && parent->GetIndexOf(node) != row.index) ||
        node->GetTitle() != row.title || node->is_folder() != row.url.is_empty() ||
        node->url() != row.url || icon != row.icon ||
        node->children().size() > row.child_count) {
      return Match::kChanged;
    }
    if (index) {
      ++found_children[row.parent];
    }
    actual_children[index] = node->children().size();
    partial |= actual_children[index] < row.child_count;
  }
  if (actual_children != found_children) {
    return Match::kChanged;
  }
  return partial ? Match::kPartial : Match::kExact;
}

void Materialize(BookmarkModel& bookmarks, const BookmarkNode* destination,
                 const BookmarkFolderMove& move,
                 const std::vector<CopyRow>& rows) {
  bookmarks.BeginExtensiveChanges();
  base::ScopedClosureRunner end_batch(base::BindOnce(
      &BookmarkModel::EndExtensiveChanges, bookmarks.AsWeakPtr()));
  for (size_t index = 0; index < rows.size(); ++index) {
    const auto& row = rows[index];
    if (LocalBookmark(bookmarks, row.uuid)) {
      continue;
    }
    const auto* parent = index == 0
                             ? destination
                             : LocalBookmark(bookmarks, rows[row.parent].uuid);
    const size_t position = std::min<uint64_t>(
        index == 0 ? move.destination_index : row.index,
        parent->children().size());
    BookmarkNode::MetaInfoMap metadata;
    if (index == 0)
      metadata.emplace(kMoveMarker, kWriting);
    if (!row.icon.empty())
      metadata.emplace(kBookmarkFolderIconKey, row.icon);
    if (row.url.is_empty()) {
      bookmarks.AddFolder(parent, position, row.title, &metadata, {}, row.uuid);
    } else {
      bookmarks.AddURL(parent, position, row.title, row.url, &metadata, {},
                       row.uuid, /*added_by_user=*/true);
    }
  }
  bookmarks.SetNodeMetaInfo(LocalBookmark(bookmarks, rows.front().uuid),
                            kMoveMarker, kWritten);
}

void UpdateLiveTabs(Profile& profile, const BookmarkModel& bookmarks,
                    const std::vector<CopyRow>& rows, bool undo) {
  std::map<std::string, const BookmarkNode*, std::less<>> nodes;
  for (const auto& row : rows) {
    if (!row.url.is_empty())
      nodes.emplace(row.id, LocalBookmark(bookmarks, row.uuid));
  }
  ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
      [&](BrowserWindowInterface* browser) {
        if (browser->GetProfile() != &profile || !browser->GetTabStripModel())
          return true;
        for (auto* tab : *browser->GetTabStripModel()) {
          auto* contents = tab->GetContents();
          if (!contents)
            continue;
          const auto id = GetRememberedPinnedTabEntryId(*contents);
          if (!id || !nodes.contains(*id))
            continue;
          const auto* node = nodes.at(*id);
          if (undo) {
            const auto represented = GetBookmarkTabRepresentation(contents);
            if (represented && ((node && represented->node_id == node->id()) ||
                (!node && !bookmarks::GetBookmarkNodeByID(&bookmarks, represented->node_id)))) {
              ClearBookmarkTabRepresentation(contents);
            }
          } else if (node && node->url() == contents->GetLastCommittedURL()) {
            const auto& url = contents->GetLastCommittedURL();
            SetBookmarkTabRepresentation(contents, node->id(),
                std::string(url.has_host() ? url.host() : url.scheme()));
          }
        }
        return true;
      });
}
}  // namespace

BookmarkFolderMoves::BookmarkFolderMoves(Profile& profile,
                                         OrganizationService& organization,
                                         BookmarkModel& bookmarks,
                                         std::string owner_generation)
    : profile_(profile),
      organization_(organization),
      owner_generation_(std::move(owner_generation)) {
  bookmarks_.Observe(&bookmarks);
  settled_ = organization_->ObserveSettled(
      base::BindRepeating(&BookmarkFolderMoves::Wake, weak_.GetWeakPtr()));
  organization_->SetBookmarkFolderUndoHandler(
      base::BindRepeating(&BookmarkFolderMoves::Undo, weak_.GetWeakPtr()));
  organization_->SetBookmarkFolderImportUndoHandler(
      base::BindRepeating(&BookmarkFolderMoves::UndoImport, weak_.GetWeakPtr()));
  Wake();
}

BookmarkFolderMoves::~BookmarkFolderMoves() {
  weak_.InvalidateWeakPtrs();
  organization_->SetBookmarkFolderUndoHandler({});
  organization_->SetBookmarkFolderImportUndoHandler({});
  if (reply_)
    std::move(reply_).Run({Error::kOwnerLost});
}

void BookmarkFolderMoves::BookmarkModelChanged() {
  Wake();
}

void BookmarkFolderMoves::BookmarkModelLoaded(bool ids_reassigned) {
  Wake();
}

void BookmarkFolderMoves::BookmarkModelBeingDeleted() {
  bookmarks_.Reset();
  if (reply_)
    std::move(reply_).Run({Error::kOwnerLost});
}

void BookmarkFolderMoves::Move(Context context, std::string source_folder_id,
                               std::string destination_folder_id,
                               uint64_t destination_index,
                               OrganizationService::Reply reply) {
  auto* bookmarks = bookmarks_.GetSource();
  if (!bookmarks || !bookmarks->loaded()) {
    std::move(reply).Run({Error::kOwnerLost});
    return;
  }
  const auto& snapshot = organization_->snapshot();
  if (snapshot.bookmark_folder_move || reply_ || import_busy_) {
    std::move(reply).Run({Error::kBusy});
    return;
  }
  const auto rows = CopyRows(snapshot, source_folder_id, {});
  if (rows.empty()) {
    std::move(reply).Run({Error::kInvalid});
    return;
  }
  const auto& source = snapshot.entries.at(source_folder_id);
  BookmarkFolderMove move{context.operation_id, source.id, source.space_id,
                          source.parent_id, destination_folder_id, source.order,
                          destination_index};
  if (!Destination(profile_.get(), *bookmarks, move)) {
    std::move(reply).Run({Error::kOwnerLost});
    return;
  }
  organization_->BeginBookmarkFolderMove(
      std::move(context), std::move(source_folder_id),
      std::move(destination_folder_id), destination_index,
      WaitForJournal(std::move(reply)));
}

void BookmarkFolderMoves::MoveFromBookmarks(Context context,
                                            std::string source_bookmark_uuid,
                                            std::string destination_space_id,
                                            std::string destination_parent_id,
                                            uint64_t destination_index,
                                            OrganizationService::Reply reply,
                                            std::string preferred_root_id) {
  auto* bookmarks = bookmarks_.GetSource();
  if (!bookmarks || !bookmarks->loaded()) {
    std::move(reply).Run({Error::kOwnerLost});
    return;
  }
  if (organization_->snapshot().bookmark_folder_move || reply_ || flushing_ ||
      import_busy_) {
    std::move(reply).Run({Error::kBusy});
    return;
  }
  const PrefService* prefs = profile_->GetPrefs();
  if (!prefs || !prefs->GetBoolean(bookmarks::prefs::kEditBookmarksEnabled)) {
    std::move(reply).Run({Error::kInvalid});
    return;
  }
  const base::Uuid uuid = base::Uuid::ParseLowercase(source_bookmark_uuid);
  const BookmarkNode* source = uuid.is_valid() ? LocalBookmark(*bookmarks, uuid) : nullptr;
  if (!source || (!source->is_folder() && !source->is_url()) ||
      source->is_permanent_node() || IsSpaceBookmarkFolder(*source) ||
      !source->parent() || !IsUnderLocalRoot(*bookmarks, source) ||
      SpaceOfBookmark(profile_.get(), *source) != destination_space_id) {
    std::move(reply).Run({Error::kInvalid});
    return;
  }
  const auto source_index = source->parent()->GetIndexOf(source);
  if (!source_index) {
    std::move(reply).Run({Error::kInvalid});
    return;
  }
  const std::set<int64_t> expanded_ids = ReadExpandedBookmarkFolderIds(prefs);

  ImportRecord record;
  record.operation_id = context.operation_id;
  record.source_parent_uuid = source->parent()->uuid();
  record.source_index = *source_index;
  record.destination_space_id = destination_space_id;

  struct PendingNode {
    raw_ptr<const BookmarkNode> node;
    size_t parent_row;
    size_t child_index;
  };
  std::vector<PendingNode> stack{{source, 0, 0}};
  std::vector<ImportedNode> model_nodes;
  while (!stack.empty()) {
    const auto [node, parent_row, child_index] = stack.back();
    stack.pop_back();
    if (node->is_url() &&
        (!node->url().is_valid() || node->url().spec().size() > 32768)) {
      std::move(reply).Run({Error::kInvalid});
      return;
    }
    const std::string utf8_title = base::UTF16ToUTF8(node->GetTitle());
    if (utf8_title.size() > 4096) {
      std::move(reply).Run({Error::kInvalid});
      return;
    }
    ImportRow row;
    row.logical_id =
        record.rows.empty() && !preferred_root_id.empty()
            ? preferred_root_id
            : base::Uuid::GenerateRandomV4().AsLowercaseString();
    row.bookmark_uuid = node->uuid();
    row.original_bookmark_id = node->id();
    row.is_folder = node->is_folder();
    row.parent_row = parent_row;
    row.child_index = child_index;
    row.title = node->GetTitle();
    row.url = node->is_url() ? node->url() : GURL();
    if (const auto* meta = node->GetMetaInfoMap()) {
      row.meta_info = *meta;
    }
    node->GetMetaInfo(kBookmarkFolderIconKey, &row.icon);
    if (row.icon.size() > 256) {
      row.icon.clear();
    }
    row.expanded = node->is_folder() && expanded_ids.contains(node->id());

    ImportedNode imported;
    imported.id = row.logical_id;
    imported.kind = row.is_folder ? EntryKind::kFolder : EntryKind::kTab;
    imported.parent_row = row.parent_row;
    imported.title = utf8_title;
    imported.url = row.is_folder ? std::string() : row.url.spec();
    imported.icon = row.is_folder ? row.icon : std::string();
    imported.collapsed = row.is_folder ? !row.expanded : false;

    const size_t row_index = record.rows.size();
    record.rows.push_back(std::move(row));
    model_nodes.push_back(std::move(imported));

    if (node->is_folder()) {
      const size_t first_child = stack.size();
      for (size_t i = 0; i < node->children().size(); ++i) {
        stack.push_back({node->children()[i].get(), row_index, i});
      }
      std::reverse(stack.begin() + first_child, stack.end());
    }
  }

  import_busy_ = true;
  organization_->ExecuteImportFolderTree(
      std::move(context), std::move(destination_space_id),
      std::move(destination_parent_id), destination_index,
      std::move(model_nodes), /*track_bookmark_import_undo=*/true,
      base::BindOnce(&BookmarkFolderMoves::OnImportCommitted,
                     weak_.GetWeakPtr(), std::move(record), std::move(reply)));
}

void BookmarkFolderMoves::OnImportCommitted(ImportRecord record,
                                            OrganizationService::Reply reply,
                                            CommitResult result) {
  if (result.error != Error::kNone) {
    import_busy_ = false;
    std::move(reply).Run(std::move(result));
    return;
  }
  auto* bookmarks = bookmarks_.GetSource();
  auto matches_source = [&]() -> const BookmarkNode* {
    if (!bookmarks || !bookmarks->loaded() || record.rows.empty()) {
      return nullptr;
    }
    const BookmarkNode* parent =
        LocalBookmark(*bookmarks, record.source_parent_uuid);
    const BookmarkNode* root =
        LocalBookmark(*bookmarks, record.rows.front().bookmark_uuid);
    if (!parent || !root || root->parent() != parent ||
        !IsUnderLocalRoot(*bookmarks, root)) {
      return nullptr;
    }
    std::vector<size_t> expected_children(record.rows.size(), 0);
    for (size_t i = 1; i < record.rows.size(); ++i) {
      ++expected_children[record.rows[i].parent_row];
    }
    for (size_t i = 0; i < record.rows.size(); ++i) {
      const auto& row = record.rows[i];
      const BookmarkNode* node = LocalBookmark(*bookmarks, row.bookmark_uuid);
      const BookmarkNode* row_parent =
          i == 0 ? parent
                 : LocalBookmark(*bookmarks,
                                 record.rows[row.parent_row].bookmark_uuid);
      if (!node || !row_parent || node->parent() != row_parent ||
          (i > 0 && row_parent->GetIndexOf(node) != row.child_index) ||
          node->is_folder() != row.is_folder || node->GetTitle() != row.title ||
          (row.is_folder ? node->children().size() != expected_children[i]
                         : node->url() != row.url)) {
        return nullptr;
      }
    }
    return root;
  };

  const BookmarkNode* root = matches_source();
  if (!root) {
    // Bookmark folder changed concurrently while OrganizationService wrote:
    // roll back the created tab folder so neither duplicates nor data loss occur.
    const auto& snapshot = organization_->snapshot();
    Context undo_context{snapshot.profile_id, owner_generation_,
                         snapshot.revision,
                         base::Uuid::GenerateRandomV4().AsLowercaseString()};
    organization_->FinishBookmarkImportUndo(
        std::move(undo_context), result.undo_token,
        base::BindOnce(
            [](base::WeakPtr<BookmarkFolderMoves> owner,
               OrganizationService::Reply reply, CommitResult) {
              if (owner) {
                owner->import_busy_ = false;
              }
              std::move(reply).Run({Error::kOperationConflict});
            },
            weak_.GetWeakPtr(), std::move(reply)));
    return;
  }

  // Rebind live open bookmark tabs BEFORE removing the bookmark subtree so
  // AuxOrganizationWindowController attaches them directly to the new logical
  // tab entries without creating duplicate loose tabs.
  std::map<int64_t, std::string> logical_by_bookmark_id;
  for (const auto& row : record.rows) {
    if (!row.is_folder) {
      logical_by_bookmark_id.emplace(row.original_bookmark_id, row.logical_id);
    }
  }
  RebindLiveTabsFromBookmarks(profile_.get(), logical_by_bookmark_id);

  bookmarks->BeginExtensiveChanges();
  bookmarks->Remove(root, bookmarks::metrics::BookmarkEditSource::kUser,
                    FROM_HERE);
  bookmarks->EndExtensiveChanges();

  import_undos_.push_back(std::move(record));
  while (import_undos_.size() > kUndoLimit) {
    import_undos_.pop_front();
  }

  bookmarks->FlushLocalWrites(base::BindOnce(
      &BookmarkFolderMoves::OnImportRemovedFlushed, weak_.GetWeakPtr(),
      std::move(result), std::move(reply)));
}

void BookmarkFolderMoves::OnImportRemovedFlushed(
    CommitResult result,
    OrganizationService::Reply reply,
    bool saved) {
  import_busy_ = false;
  if (!saved) {
    if (auto* bookmarks = bookmarks_.GetSource()) {
      bookmarks->FlushLocalWrites(base::DoNothing());
    }
  }
  std::move(reply).Run(std::move(result));
}

void BookmarkFolderMoves::UndoImport(Context context,
                                     std::string token,
                                     std::string operation_id,
                                     OrganizationService::Reply reply) {
  auto* bookmarks = bookmarks_.GetSource();
  if (!bookmarks || !bookmarks->loaded() || flushing_ || import_busy_ ||
      organization_->snapshot().bookmark_folder_move) {
    std::move(reply).Run({Error::kUndoUnavailable});
    return;
  }
  const auto it = std::ranges::find(import_undos_, operation_id,
                                    &ImportRecord::operation_id);
  if (it == import_undos_.end() || it->rows.empty()) {
    std::move(reply).Run({Error::kUndoUnavailable});
    return;
  }
  const ImportRecord& record = *it;
  const BookmarkNode* parent =
      LocalBookmark(*bookmarks, record.source_parent_uuid);
  if (!parent || !parent->is_folder() || !IsUnderLocalRoot(*bookmarks, parent) ||
      SpaceOfBookmark(profile_.get(), *parent) != record.destination_space_id) {
    std::move(reply).Run({Error::kOperationConflict});
    return;
  }
  for (const auto& row : record.rows) {
    if (LocalBookmark(*bookmarks, row.bookmark_uuid)) {
      std::move(reply).Run({Error::kOperationConflict});
      return;
    }
  }

  std::vector<const BookmarkNode*> restored(record.rows.size(), nullptr);
  std::vector<int64_t> expanded_folder_ids;
  std::map<std::string, int64_t> restored_by_logical;
  {
    bookmarks->BeginExtensiveChanges();
    base::ScopedClosureRunner end_batch(base::BindOnce(
        &BookmarkModel::EndExtensiveChanges, bookmarks->AsWeakPtr()));
    for (size_t i = 0; i < record.rows.size(); ++i) {
      const auto& row = record.rows[i];
      const BookmarkNode* row_parent =
          i == 0 ? parent : restored[row.parent_row];
      const size_t position = std::min(
          i == 0 ? record.source_index : row.child_index,
          row_parent->children().size());
      const BookmarkNode::MetaInfoMap* meta =
          row.meta_info.empty() ? nullptr : &row.meta_info;
      const BookmarkNode* created = nullptr;
      if (row.is_folder) {
        created = bookmarks->AddFolder(row_parent, position, row.title, meta,
                                       {}, row.bookmark_uuid);
        if (created && row.expanded) {
          expanded_folder_ids.push_back(created->id());
        }
      } else {
        created = bookmarks->AddURL(row_parent, position, row.title, row.url,
                                    meta, {}, row.bookmark_uuid,
                                    /*added_by_user=*/true);
        if (created) {
          restored_by_logical.emplace(row.logical_id, created->id());
        }
      }
      restored[i] = created;
    }
  }
  AddExpandedBookmarkFolderIds(profile_->GetPrefs(), expanded_folder_ids);

  import_busy_ = true;
  bookmarks->FlushLocalWrites(base::BindOnce(
      &BookmarkFolderMoves::OnImportUndoFlushed, weak_.GetWeakPtr(),
      std::move(context), std::move(token), std::move(operation_id),
      record.rows.front().bookmark_uuid, std::move(restored_by_logical),
      std::move(reply)));
}

void BookmarkFolderMoves::OnImportUndoFlushed(
    Context context,
    std::string token,
    std::string operation_id,
    base::Uuid restored_root_uuid,
    std::map<std::string, int64_t> restored_by_logical,
    OrganizationService::Reply reply,
    bool saved) {
  auto* bookmarks = bookmarks_.GetSource();
  if (!saved || !bookmarks) {
    if (bookmarks) {
      if (const BookmarkNode* root =
              LocalBookmark(*bookmarks, restored_root_uuid)) {
        bookmarks->BeginExtensiveChanges();
        bookmarks->Remove(root, bookmarks::metrics::BookmarkEditSource::kUser,
                          FROM_HERE);
        bookmarks->EndExtensiveChanges();
      }
    }
    import_busy_ = false;
    std::move(reply).Run({Error::kStorageFailed});
    return;
  }

  // Rebind live open tabs back to the restored bookmarks BEFORE removing the
  // tab folder from OrganizationService so open tabs don't close or duplicate.
  RebindLiveTabsBackToBookmarks(profile_.get(), *bookmarks,
                                restored_by_logical);

  organization_->FinishBookmarkImportUndo(
      std::move(context), std::move(token),
      base::BindOnce(
          [](base::WeakPtr<BookmarkFolderMoves> owner,
             std::string operation_id,
             base::Uuid restored_root_uuid,
             OrganizationService::Reply reply,
             CommitResult result) {
            if (owner) {
              owner->import_busy_ = false;
              if (result.error == Error::kNone) {
                std::erase_if(owner->import_undos_, [&](const ImportRecord& r) {
                  return r.operation_id == operation_id;
                });
              } else if (auto* bm = owner->bookmarks_.GetSource()) {
                if (const BookmarkNode* root =
                        LocalBookmark(*bm, restored_root_uuid)) {
                  bm->BeginExtensiveChanges();
                  bm->Remove(root, bookmarks::metrics::BookmarkEditSource::kUser,
                             FROM_HERE);
                  bm->EndExtensiveChanges();
                }
              }
            }
            std::move(reply).Run(std::move(result));
          },
          weak_.GetWeakPtr(), std::move(operation_id), restored_root_uuid,
          std::move(reply)));
}

void BookmarkFolderMoves::Undo(Context context, std::string token,
                               BookmarkFolderMove move,
                               OrganizationService::Reply reply) {
  auto* bookmarks = bookmarks_.GetSource();
  if (!bookmarks || !bookmarks->loaded()) {
    std::move(reply).Run({Error::kUndoUnavailable});
    return;
  }
  const auto rows = CopyRows(organization_->snapshot(), move.source_folder_id,
                             move.operation_id);
  if (rows.empty()) {
    std::move(reply).Run({Error::kUndoUnavailable});
    return;
  }
  const auto matching = Inspect(
      *bookmarks, rows, Destination(profile_.get(), *bookmarks, move));
  if (matching != Match::kExact && matching != Match::kAbsent) {
    std::move(reply).Run({Error::kOperationConflict});
    return;
  }
  organization_->BeginBookmarkFolderUndo(
      std::move(context), std::move(token), std::move(move),
      WaitForJournal(std::move(reply)));
}

OrganizationService::Reply BookmarkFolderMoves::WaitForJournal(
    OrganizationService::Reply reply) {
  return base::BindOnce(
      [](base::WeakPtr<BookmarkFolderMoves> owner,
         OrganizationService::Reply reply, CommitResult result) {
        if (!owner) {
          std::move(reply).Run({Error::kOwnerLost});
          return;
        }
        owner->Began(std::move(reply), std::move(result));
      }, weak_.GetWeakPtr(), std::move(reply));
}

void BookmarkFolderMoves::Began(OrganizationService::Reply reply,
                                CommitResult result) {
  if (result.error != Error::kNone) {
    std::move(reply).Run(std::move(result));
    return;
  }
  reply_ = std::move(reply);
  Wake();
}

void BookmarkFolderMoves::Wake() {
  if (!organization_->snapshot().bookmark_folder_move || flushing_ ||
      wake_posted_ || retry_.IsRunning()) {
    return;
  }
  wake_posted_ = true;
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&BookmarkFolderMoves::Resume, weak_.GetWeakPtr()));
}

void BookmarkFolderMoves::Resume() {
  wake_posted_ = false;
  auto* bookmarks = bookmarks_.GetSource();
  if (flushing_ || retry_.IsRunning() || !bookmarks || !bookmarks->loaded() ||
      organization_->blocked() || organization_->pending()) {
    return;
  }
  auto move = organization_->snapshot().bookmark_folder_move;
  if (!move)
    return;
  const auto rows = CopyRows(organization_->snapshot(), move->source_folder_id,
                             move->operation_id);
  if (rows.empty()) {
    Resolve(std::move(*move), false, Error::kInvalid);
    return;
  }
  const auto* destination = Destination(profile_.get(), *bookmarks, *move);
  const auto* root = LocalBookmark(*bookmarks, rows.front().uuid);
  const auto matching = Inspect(*bookmarks, rows, destination);
  if (move->phase == BookmarkFolderMovePhase::kCreateCopies) {
    // Once a whole copy was made, edits to it belong to the user. Do not
    // rewrite or remove the directory while recovering a committed move.
    if (MoveMarker(root) != kWritten) {
      if (!destination || matching == Match::kChanged) {
        Resolve(std::move(*move), false, Error::kOperationConflict);
        return;
      }
      Materialize(*bookmarks, destination, *move, rows);
    }
  } else {
    if (matching != Match::kAbsent && matching != Match::kExact) {
      Resolve(std::move(*move), false, Error::kOperationConflict);
      return;
    }
    UpdateLiveTabs(profile_.get(), *bookmarks, rows, /*undo=*/true);
    if (root) {
      bookmarks->BeginExtensiveChanges();
      bookmarks->Remove(root, bookmarks::metrics::BookmarkEditSource::kUser,
                        FROM_HERE);
      bookmarks->EndExtensiveChanges();
    }
  }
  flushing_ = true;
  bookmarks->FlushLocalWrites(base::BindOnce(
      &BookmarkFolderMoves::Flushed, weak_.GetWeakPtr(), std::move(*move)));
}

void BookmarkFolderMoves::Flushed(BookmarkFolderMove move, bool saved) {
  flushing_ = false;
  auto* bookmarks = bookmarks_.GetSource();
  if (!saved || !bookmarks) {
    Retry();
    return;
  }
  if (organization_->snapshot().bookmark_folder_move != move)
    return;
  const auto rows = CopyRows(organization_->snapshot(), move.source_folder_id,
                             move.operation_id);
  if (rows.empty()) {
    Resolve(std::move(move), false, Error::kInvalid);
    return;
  }
  if (move.phase == BookmarkFolderMovePhase::kCreateCopies) {
    if (MoveMarker(LocalBookmark(*bookmarks, rows.front().uuid)) != kWritten) {
      Resolve(std::move(move), false, Error::kOperationConflict);
      return;
    }
    UpdateLiveTabs(profile_.get(), *bookmarks, rows, /*undo=*/false);
  } else if (Inspect(*bookmarks, rows, /*destination=*/nullptr) !=
             Match::kAbsent) {
    Resolve(std::move(move), false, Error::kOperationConflict);
    return;
  }
  Resolve(std::move(move), true, Error::kNone);
}

void BookmarkFolderMoves::Resolve(BookmarkFolderMove move, bool completed,
                                  Error error) {
  const auto& snapshot = organization_->snapshot();
  Context context{snapshot.profile_id, owner_generation_, snapshot.revision,
                  base::Uuid::GenerateRandomV4().AsLowercaseString()};
  organization_->ResolveBookmarkFolderMove(
      std::move(context), std::move(move), completed,
      base::BindOnce(&BookmarkFolderMoves::Resolved, weak_.GetWeakPtr(), error));
}

void BookmarkFolderMoves::Resolved(Error result_error, CommitResult result) {
  if (result.error != Error::kNone) {
    Retry();
    return;
  }
  retry_delay_ = {};
  if (reply_) {
    result.error = result_error;
    std::move(reply_).Run(std::move(result));
  }
}

void BookmarkFolderMoves::Retry() {
  if (!bookmarks_.IsObserving())
    return;
  retry_delay_ = retry_delay_.is_zero()
                     ? base::Milliseconds(250)
                     : std::min(retry_delay_ * 2, base::Seconds(30));
  retry_.Start(FROM_HERE, retry_delay_,
               base::BindOnce(&BookmarkFolderMoves::Resume, weak_.GetWeakPtr()));
}

}  // namespace aux::organization
