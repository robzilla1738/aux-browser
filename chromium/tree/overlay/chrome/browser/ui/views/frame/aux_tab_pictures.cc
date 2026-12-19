// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_tab_pictures.h"

#include <algorithm>
#include <set>
#include <utility>
#include <vector>

#include "base/containers/span.h"
#include "base/files/file_enumerator.h"
#include "base/files/file_util.h"
#include "base/files/important_file_writer.h"
#include "base/functional/bind.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/strings/string_view_util.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "chrome/browser/aux/organization/organization_model.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "chrome/browser/ui/tabs/aux_pinned_tab_entry_identity.h"
#include "chrome/browser/ui/thumbnails/thumbnail_tab_helper.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "crypto/sha2.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "ui/gfx/codec/jpeg_codec.h"
#include "ui/gfx/image/image_skia.h"

namespace aux {
namespace {

// A distinct string: zero-valued keys are merged into one address.
const char kPicturesKey[] = "aux.TabPictures";
// A tab's picture not taken again in this long goes.
constexpr base::TimeDelta kKeep = base::Days(30);
// Re-writing a byte-identical JPEG within this window adds disk churn without
// meaningfully extending the 30-day retention window.
constexpr base::TimeDelta kSameBytesRefreshInterval = base::Days(1);
// The picture taken as a tab is left comes once the page is hidden and read
// back (ThumbnailTabHelper): well within this.
constexpr base::TimeDelta kLeftPictureDelay = base::Seconds(3);

bool InRange(base::Time time, base::Time begin, base::Time end) {
  return time >= begin && time < end;
}

// Deletes the folder's pictures `remove` picks.
template <typename Remove>
void RemoveFiles(const base::FilePath& dir, Remove remove) {
  base::FileEnumerator files(dir, false, base::FileEnumerator::FILES, FILE_PATH_LITERAL("*.jpg"));
  for (auto path = files.Next(); !path.empty(); path = files.Next()) {
    if (remove(path, files.GetInfo().GetLastModifiedTime()))
      base::DeleteFile(path);
  }
}

AuxTabPictures::Jpeg PictureOf(tabs::TabInterface& tab) {
  auto* helper = tab.GetContents() ? ThumbnailTabHelper::From(&tab) : nullptr;
  return helper && helper->thumbnail() ? helper->thumbnail()->data() : nullptr;
}

base::FilePath PathForInDir(const base::FilePath& dir, const std::string& id) {
  // The name says nothing of the tab: a hash of its id.
  return dir.AppendASCII(
      base::ToLowerASCII(base::HexEncode(crypto::SHA256HashString(id)).substr(0, 32)) + ".jpg");
}

}  // namespace

// static
AuxTabPictures& AuxTabPictures::For(Profile& profile) {
  auto* pictures = static_cast<AuxTabPictures*>(profile.GetUserData(kPicturesKey));
  if (!pictures) {
    auto owned = std::make_unique<AuxTabPictures>(profile);
    pictures = owned.get();
    profile.SetUserData(kPicturesKey, std::move(owned));
  }
  return *pictures;
}

// static
void AuxTabPictures::Remove(Profile& profile,
                            base::Time begin,
                            base::Time end,
                            base::OnceClosure done) {
  auto& pictures = For(profile);
  std::erase_if(pictures.memory_,
                [&](const auto& held) { return InRange(held.second.taken, begin, end); });
  if (pictures.dir_.empty()) {
    std::move(done).Run();
    return;
  }
  pictures.files_->PostTaskAndReply(
      FROM_HERE,
      base::BindOnce(
          [](base::FilePath dir, base::Time begin, base::Time end) {
            RemoveFiles(dir, [&](const base::FilePath&, base::Time modified) {
              return InRange(modified, begin, end);
            });
          },
          pictures.dir_, begin, end),
      std::move(done));
}

AuxTabPictures::AuxTabPictures(Profile& profile)
    : profile_(profile),
      dir_(profile.IsOffTheRecord()
               ? base::FilePath()
               : profile.GetPath().Append(FILE_PATH_LITERAL("Aux Tab Pictures"))),
      // A tab's picture is kept as it closes, and so as Aux quits: those
      // small writes finish before it exits.
      files_(base::ThreadPool::CreateSequencedTaskRunner(
          {base::MayBlock(), base::TaskPriority::USER_VISIBLE,
           base::TaskShutdownBehavior::BLOCK_SHUTDOWN})) {
  profile_observation_.Observe(&profile);
  if (!dir_.empty()) {
    files_->PostTask(FROM_HERE, base::BindOnce(
                                    [](base::FilePath dir) {
                                      const base::Time oldest = base::Time::Now() - kKeep;
                                      RemoveFiles(dir, [&](const base::FilePath&,
                                                           base::Time modified) {
                                        return modified < oldest;
                                      });
                                    },
                                    dir_));
  }
  if (auto* organization =
          organization::OrganizationProfileServiceFactory::GetForProfileIfExists(&profile)) {
    organization_ready_ = organization->ObserveReady(
        base::BindRepeating(&AuxTabPictures::OrganizationReady, base::Unretained(this)));
  }
  OrganizationReady();
}

AuxTabPictures::~AuxTabPictures() = default;

void AuxTabPictures::Keep(tabs::TabInterface& tab) {
  if (!tab.GetContents() || aux::ghost::IsGhost(tab.GetContents())) {
    return;
  }
  auto id = GetRememberedPinnedTabEntryId(*tab.GetContents());
  if (!id || id->empty())
    return;
  Store(*id, PictureOf(tab));
  const uint64_t generation = ++keep_generation_[*id];
  base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(
      FROM_HERE,
      base::BindOnce(
          [](base::WeakPtr<AuxTabPictures> pictures, tabs::TabHandle handle, std::string id,
             uint64_t generation) {
            if (!pictures) {
              return;
            }
            const auto gen_it = pictures->keep_generation_.find(id);
            if (gen_it == pictures->keep_generation_.end() || gen_it->second != generation) {
              return;
            }
            pictures->keep_generation_.erase(gen_it);
            auto* tab = handle.Get();
            if (!tab || !tab->GetContents() ||
                GetRememberedPinnedTabEntryId(*tab->GetContents()) != id) {
              return;
            }
            pictures->Store(id, PictureOf(*tab));
          },
          weak_factory_.GetWeakPtr(), tab.GetHandle(), std::move(*id), generation),
      kLeftPictureDelay);
}

void AuxTabPictures::Store(const std::string& id, Jpeg jpeg) {
  if (id.empty() || !jpeg || jpeg->data.empty())
    return;
  auto& held = memory_[id];
  if (held.jpeg == jpeg)
    return;
  const base::Time now = base::Time::Now();
  if (held.jpeg && held.jpeg->data == jpeg->data &&
      (now - held.taken) < kSameBytesRefreshInterval) {
    return;
  }
  held = {jpeg, now};
  if (dir_.empty())
    return;
  files_->PostTask(
      FROM_HERE,
      base::BindOnce(
          [](base::FilePath dir, base::FilePath path, Jpeg jpeg,
             std::shared_ptr<bool> dir_ready) {
            const std::string_view bytes = base::as_string_view(base::span(jpeg->data));
            if (*dir_ready && base::ImportantFileWriter::WriteFileAtomically(path, bytes)) {
              return;
            }
            if (base::CreateDirectory(dir)) {
              *dir_ready = true;
              base::ImportantFileWriter::WriteFileAtomically(path, bytes);
            } else {
              *dir_ready = false;
            }
          },
          dir_, PathFor(id), jpeg, dir_ready_));
}

void AuxTabPictures::Load(const std::string& id,
                          base::OnceCallback<void(gfx::ImageSkia)> loaded) {
  const auto held = memory_.find(id);
  Jpeg jpeg = held == memory_.end() ? nullptr : held->second.jpeg;
  if (id.empty() || (!jpeg && dir_.empty())) {
    std::move(loaded).Run({});
    return;
  }
  files_->PostTaskAndReplyWithResult(
      FROM_HERE,
      base::BindOnce(
          [](Jpeg jpeg, base::FilePath path) {
            if (jpeg)
              return gfx::JPEGCodec::Decode(jpeg->data);
            std::optional<std::vector<uint8_t>> bytes = base::ReadFileToBytes(path);
            return bytes ? gfx::JPEGCodec::Decode(*bytes) : SkBitmap();
          },
          jpeg, jpeg ? base::FilePath() : PathFor(id)),
      base::BindOnce(
          [](base::OnceCallback<void(gfx::ImageSkia)> loaded, SkBitmap bitmap) {
            std::move(loaded).Run(bitmap.drawsNothing()
                                      ? gfx::ImageSkia()
                                      : gfx::ImageSkia::CreateFrom1xBitmap(bitmap));
          },
          std::move(loaded)));
}

void AuxTabPictures::OnProfileWillBeDestroyed(Profile*) {
  organization_changes_ = {};
  organization_ready_ = {};
  profile_observation_.Reset();
}

void AuxTabPictures::OrganizationReady() {
  organization_changes_ = {};
  ids_.reset();
  ids_revision_ = 0;
  auto* organization =
      organization::OrganizationProfileServiceFactory::GetForProfileIfExists(&*profile_);
  if (organization && organization->model()) {
    organization_changes_ = organization->model()->Observe(base::BindRepeating(
        [](AuxTabPictures* pictures, const organization::Delta& delta) {
          pictures->EntriesChanged(&delta);
        },
        base::Unretained(this)));
  }
  EntriesChanged(nullptr);
}

void AuxTabPictures::EntriesChanged(const organization::Delta* delta) {
  if (delta && (delta->empty() || delta->activity_only)) {
    if (ids_ && delta->from_revision == ids_revision_)
      ids_revision_ = delta->to_revision;
    return;
  }
  // Null or blocked while the organization loads: no tab is known gone then.
  auto* organization =
      organization::OrganizationProfileServiceFactory::GetForProfileIfExists(&*profile_);
  auto* model = organization ? organization->model() : nullptr;
  if (!model || model->blocked())
    return;
  const auto& snapshot = model->snapshot();
  const auto& entries = snapshot.entries;
  if (delta && ids_ && delta->from_revision == ids_revision_ &&
      delta->to_revision == snapshot.revision) {
    ids_revision_ = delta->to_revision;
    std::vector<std::string> removed;
    for (const auto& id : delta->changed_entries) {
      if (entries.contains(id)) {
        ids_->insert(id);
      } else if (ids_->erase(id) > 0) {
        removed.push_back(id);
      }
    }
    if (removed.empty())
      return;
    for (const auto& id : removed) {
      memory_.erase(id);
      keep_generation_.erase(id);
    }
    if (dir_.empty())
      return;
    files_->PostTask(FROM_HERE, base::BindOnce(
                                    [](base::FilePath dir, std::vector<std::string> removed) {
                                      for (const auto& id : removed)
                                        base::DeleteFile(PathForInDir(dir, id));
                                    },
                                    dir_, std::move(removed)));
    return;
  }
  std::set<std::string> ids;
  for (const auto& [id, entry] : entries)
    ids.insert(id);
  // Most changes add or edit tabs: the folder is read only once one goes.
  const bool gone = !ids_ || !std::ranges::includes(ids, *ids_);
  ids_ = std::move(ids);
  ids_revision_ = snapshot.revision;
  if (!gone)
    return;
  std::erase_if(memory_, [&](const auto& held) { return !ids_->contains(held.first); });
  std::erase_if(keep_generation_, [&](const auto& entry) { return !ids_->contains(entry.first); });
  if (dir_.empty())
    return;
  std::vector<std::string> keep_ids(ids_->begin(), ids_->end());
  files_->PostTask(FROM_HERE, base::BindOnce(
                                  [](base::FilePath dir, std::vector<std::string> keep_ids) {
                                    std::set<base::FilePath> keep;
                                    for (const auto& id : keep_ids)
                                      keep.insert(PathForInDir(dir, id));
                                    RemoveFiles(dir, [&](const base::FilePath& path, base::Time) {
                                      return !keep.contains(path);
                                    });
                                  },
                                  dir_, std::move(keep_ids)));
}

base::FilePath AuxTabPictures::PathFor(const std::string& id) const {
  return PathForInDir(dir_, id);
}

}  // namespace aux
