// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/spaces_import.h"

#include <algorithm>
#include <limits>
#include <map>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "base/callback_list.h"
#include "base/functional/bind.h"
#include "base/memory/weak_ptr.h"
#include "base/strings/string_util.h"
#include "base/task/single_thread_task_runner.h"
#include "base/timer/timer.h"
#include "base/uuid.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "url/gurl.h"

namespace aux_import {
namespace {
namespace org = aux::organization;
// The model refuses a batch past 512 commands or a 128 KiB fingerprint.
constexpr size_t kBatchCommands = 512;
constexpr size_t kBatchFingerprint = 120 * 1024;

std::string Truncated(std::string text, size_t bytes) {
  base::TruncateUTF8ToByteSize(text, bytes, &text);
  return text;
}
std::string NewId() {
  return base::Uuid::GenerateRandomV4().AsLowercaseString();
}

// Owns itself until every batch has committed or one has not.
class Writer {
 public:
  Writer(Profile* profile, base::DictValue source, bool create_spaces,
         base::OnceCallback<void(std::optional<SpacesImported>)> done)
      : profile_(profile->GetWeakPtr()), source_(std::move(source)),
        create_spaces_(create_spaces), done_(std::move(done)) {}

  void Try() {
    auto* owner = profile_ ? org::OrganizationProfileServiceFactory::
        GetForProfile(profile_.get()) : nullptr;
    if (!owner) return Finish(false);
    auto* model = owner->model();
    if (!model && owner->loading()) return Wait(owner->ObserveReady(Retrier()));
    if (!model || model->blocked()) return Finish(false);
    if (model->pending()) return Wait(model->ObserveSettled(Retrier()));
    subscription_ = {};
    timeout_.Stop();
    if (!built_) {
      built_ = true;
      Build(model->snapshot());
    }
    // Everything was already here.
    if (next_ == batches_.size()) return Finish(true);
    org::Context context{model->snapshot().profile_id, owner->owner_generation(),
        model->snapshot().revision, NewId()};
    model->ExecuteBatch(std::move(context), std::move(batches_[next_].commands),
                        base::BindOnce(&Writer::Committed, weak_.GetWeakPtr()));
  }

 private:
  struct Batch {
    std::vector<org::Command> commands;
    size_t fingerprint = 0;
  };
  struct Theme {
    std::string space_id;
    size_t batch;
    base::DictValue tokens;
  };
  // What one list (a Space's top level, a folder, the pins) already holds.
  struct Place {
    std::set<std::string> urls;
    std::map<std::string, std::string> folders;
    // Folders the person archived: still here, so nothing in them comes back.
    std::set<std::string> archived_folders;
  };

  static std::string PlaceKey(const std::string& space, const std::string& parent) {
    return space + '\n' + parent;
  }

  void Build(const org::Snapshot& snapshot) {
    // Archived entries count as already here: importing again doesn't bring
    // back what the person archived.
    for (const auto& [id, entry] : snapshot.entries) {
      auto& place = places_[PlaceKey(entry.space_id, entry.parent_id)];
      if (entry.kind == org::EntryKind::kFolder && entry.archived) {
        place.archived_folders.insert(entry.title);
      } else if (entry.kind == org::EntryKind::kFolder) {
        place.folders.emplace(entry.title, id);
      } else {
        place.urls.insert(entry.launch_url);
        place.urls.insert(entry.current_url);
      }
    }
    std::map<std::string, std::string> by_name;
    std::string first_existing;
    if (!snapshot.spaces.empty()) {
      first_existing = std::ranges::min_element(snapshot.spaces, {}, [](const auto& item) {
                         return item.second.order;
                       })->first;
    }
    for (const auto& [id, space] : snapshot.spaces) {
      if (!by_name.contains(space.name) ||
          space.order < snapshot.spaces.at(by_name[space.name]).order) {
        by_name[space.name] = id;
      }
    }
    // A profile holding only its first, empty Space takes the first source
    // Space in its place instead of keeping an empty one beside it.
    std::string reuse;
    if (create_spaces_ && snapshot.spaces.size() == 1 &&
        std::ranges::none_of(snapshot.entries, [&](const auto& item) {
          return item.second.space_id == first_existing ||
                 item.second.space_id == org::PinScope(first_existing);
        })) {
      reuse = first_existing;
    }
    size_t room = org::kMaxSpaces - snapshot.spaces.size();
    std::string pin_space;
    const base::ListValue none;
    const auto* spaces = source_.FindList("spaces");
    for (const auto& value : spaces ? *spaces : none) {
      const auto* space = value.GetIfDict();
      const auto* source_title = space ? space->FindString("title") : nullptr;
      if (!source_title || source_title->empty()) {
        imported_.space_ids.emplace_back();
        continue;
      }
      const auto title = Truncated(*source_title, 256);
      std::string id;
      if (const auto found = by_name.find(title); found != by_name.end()) {
        id = found->second;
      } else if (!create_spaces_) {
        id = first_existing;
      } else {
        org::Command command;
        if (!reuse.empty()) {
          command.action = org::Action::kRenameSpace;
          command.id = std::exchange(reuse, {});
          by_name.erase(snapshot.spaces.at(command.id).name);
        } else if (room > 0) {
          --room;
          command.action = org::Action::kCreateSpace;
          command.id = NewId();
          command.index = std::numeric_limits<uint64_t>::max();
        } else {
          imported_.space_ids.emplace_back();
          continue;
        }
        command.title = title;
        if (const auto* icon = space->FindString("icon"))
          command.icon = Truncated(*icon, 256);
        id = command.id;
        by_name[title] = id;
        Add(std::move(command));
        if (const auto* colors = space->FindList("colors"); colors && !colors->empty())
          themes_.push_back({id, batches_.size() - 1, Tokens(*colors)});
      }
      imported_.space_ids.push_back(id);
      if (id.empty()) continue;
      if (pin_space.empty()) pin_space = id;
      if (create_spaces_) {
        if (const auto* entries = space->FindList("entries"))
          AddEntries(*entries, id, {}, /*keep=*/true, 0);
      }
      if (const auto* tabs = space->FindList("tabs"))
        AddEntries(*tabs, id, {}, /*keep=*/false, 0);
    }
    if (!create_spaces_) return;
    // Global pins (Arc's Favorites, Zen's essentials) are the first Space's.
    if (pin_space.empty()) pin_space = first_existing;
    if (const auto* pins = source_.FindList("pins"); pins && !pin_space.empty())
      AddEntries(*pins, org::PinScope(pin_space), {}, /*keep=*/false, 0);
  }

  // One color is a tint; two or three are a gradient that starts at it.
  static base::DictValue Tokens(const base::ListValue& colors) {
    base::DictValue tokens;
    tokens.Set("version", 1);
    tokens.Set("tint", colors.front().GetString());
    tokens.Set("tintStrength", 0.6);
    if (colors.size() > 1) tokens.Set("colors", colors.Clone());
    return tokens;
  }

  // Preserve the source Space of each top-level pinned item.
  void AddEntries(const base::ListValue& entries, const std::string& space,
                  const std::string& parent, bool keep, size_t depth) {
    if (depth >= org::kMaxDepth) return;
    auto& place = places_[PlaceKey(space, parent)];
    for (const auto& value : entries) {
      const auto* entry = value.GetIfDict();
      if (!entry) continue;
      const auto* title = entry->FindString("title");
      const auto* url = entry->FindString("url");
      const auto* children = entry->FindList("children");
      org::Command command;
      command.space_id = space;
      command.parent_id = parent;
      command.title = Truncated(title ? *title : std::string(), 4096);
      command.index = std::numeric_limits<uint64_t>::max();
      if (children) {
        // A folder of the same name takes what is new in this one.
        if (const auto found = place.folders.find(command.title);
            found != place.folders.end()) {
          AddEntries(*children, space, found->second, keep, depth + 1);
          continue;
        }
        if (place.archived_folders.contains(command.title)) continue;
        command.action = org::Action::kCreateFolder;
      } else if (url && url->size() <= 32768 && GURL(*url).is_valid()) {
        const auto spec = GURL(*url).spec();
        if (!place.urls.insert(spec).second) continue;
        command.action = org::Action::kCreateTab;
        command.url = spec;
        command.title_mode = entry->FindBool("renamed").value_or(false)
            ? org::TitleMode::kManual : org::TitleMode::kAutomatic;
        ++imported_.pages;
      } else {
        continue;
      }
      command.id = NewId();
      const std::string id = command.id;
      if (children) place.folders.emplace(command.title, id);
      Add(std::move(command));
      if (const auto* icon = entry->FindString("icon"); children && icon && !icon->empty()) {
        org::Command set_icon;
        set_icon.action = org::Action::kSetFolderIcon;
        set_icon.id = id;
        set_icon.icon = Truncated(*icon, 256);
        Add(std::move(set_icon));
      }
      if (keep && parent.empty()) {
        org::Command kept;
        kept.action = org::Action::kSetKeepInSpace;
        kept.id = id;
        kept.value = true;
        Add(std::move(kept));
      }
      if (children) AddEntries(*children, space, id, keep, depth + 1);
    }
  }

  void Add(org::Command command) {
    const size_t size = org::Fingerprint(command).size() + 16;
    if (batches_.empty() || batches_.back().commands.size() >= kBatchCommands ||
        batches_.back().fingerprint + size > kBatchFingerprint)
      batches_.emplace_back();
    batches_.back().fingerprint += size;
    batches_.back().commands.push_back(std::move(command));
  }

  base::RepeatingClosure Retrier() {
    // Settlement is announced mid-commit; start over once it has unwound.
    return base::BindRepeating(
        [](base::WeakPtr<Writer> self) {
          base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
              FROM_HERE, base::BindOnce(&Writer::Try, self));
        },
        weak_.GetWeakPtr());
  }

  void Wait(base::CallbackListSubscription subscription) {
    subscription_ = std::move(subscription);
    if (timeout_.IsRunning()) return;
    timeout_.Start(FROM_HERE, base::Seconds(10),
                   base::BindOnce(&Writer::Finish, weak_.GetWeakPtr(), false));
  }

  void Committed(org::CommitResult result) {
    if (result.error != org::Error::kNone && result.error != org::Error::kReplay)
      return Finish(false);
    if (++next_ == batches_.size()) return Finish(true);
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&Writer::Try, weak_.GetWeakPtr()));
  }

  void Finish(bool success) {
    // Spaces that were made keep their colors even if a later batch failed.
    for (auto& theme : themes_) {
      if (profile_ && theme.batch < next_)
        aux_theme::SaveTokens(profile_.get(), theme.space_id, std::move(theme.tokens));
    }
    auto done = std::move(done_);
    auto imported = success ? std::make_optional(std::move(imported_)) : std::nullopt;
    delete this;
    std::move(done).Run(std::move(imported));
  }

  base::WeakPtr<Profile> profile_;
  base::DictValue source_;
  const bool create_spaces_;
  base::OnceCallback<void(std::optional<SpacesImported>)> done_;
  std::vector<Batch> batches_;
  std::vector<Theme> themes_;
  std::map<std::string, Place> places_;
  SpacesImported imported_;
  size_t next_ = 0;
  bool built_ = false;
  base::CallbackListSubscription subscription_;
  base::OneShotTimer timeout_;
  base::WeakPtrFactory<Writer> weak_{this};
};
}  // namespace

SpacesImported::SpacesImported() = default;
SpacesImported::SpacesImported(SpacesImported&&) = default;
SpacesImported& SpacesImported::operator=(SpacesImported&&) = default;
SpacesImported::~SpacesImported() = default;

void ImportSpaces(Profile* profile,
                  base::DictValue spaces,
                  bool create_spaces,
                  base::OnceCallback<void(std::optional<SpacesImported>)> done) {
  (new Writer(profile, std::move(spaces), create_spaces, std::move(done)))->Try();
}
}  // namespace aux_import
