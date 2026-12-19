// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_app_preview_pictures.h"

#include <algorithm>
#include <iterator>
#include <utility>

#include "base/files/file_enumerator.h"
#include "base/files/file_util.h"
#include "base/files/important_file_writer.h"
#include "base/functional/bind.h"
#include "base/strings/string_number_conversions.h"
#include "base/containers/span.h"
#include "base/strings/string_util.h"
#include "base/strings/string_view_util.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "chrome/browser/aux/organization/organization_model.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "chrome/browser/ui/tabs/aux_organization_pin_adapter.h"
#include "chrome/browser/ui/tabs/aux_pinned_tab_entries.h"
#include "chrome/browser/ui/views/frame/aux_app_preview_source.h"
#include "components/prefs/pref_service.h"
#include "crypto/sha2.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "ui/gfx/codec/jpeg_codec.h"
#include "ui/gfx/image/image_skia.h"

namespace aux {
namespace {

// A distinct string: zero-valued keys are merged into one address.
const char kPicturesKey[] = "aux.AppPreviewPictures";
// A pin's picture not taken again in this long goes.
constexpr base::TimeDelta kKeep = base::Days(60);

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

}  // namespace

// static
AuxAppPreviewPictures& AuxAppPreviewPictures::For(Profile& profile) {
  auto* pictures = static_cast<AuxAppPreviewPictures*>(profile.GetUserData(kPicturesKey));
  if (!pictures) {
    auto owned = std::make_unique<AuxAppPreviewPictures>(profile);
    pictures = owned.get();
    profile.SetUserData(kPicturesKey, std::move(owned));
  }
  return *pictures;
}

// static
void AuxAppPreviewPictures::Remove(Profile& profile,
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

AuxAppPreviewPictures::AuxAppPreviewPictures(Profile& profile)
    : profile_(profile),
      dir_(profile.IsOffTheRecord()
               ? base::FilePath()
               : profile.GetPath().Append(FILE_PATH_LITERAL("Aux Previews"))),
      files_(base::ThreadPool::CreateSequencedTaskRunner(
          {base::MayBlock(), base::TaskPriority::USER_VISIBLE,
           base::TaskShutdownBehavior::SKIP_ON_SHUTDOWN})) {
  profile_observation_.Observe(&profile);
  prefs_.Init(profile.GetPrefs());
  prefs_.Add(AuxAppPreviewSource::kEnabledPref,
             base::BindRepeating(&AuxAppPreviewPictures::EnabledChanged, base::Unretained(this)));
  if (!dir_.empty()) {
    if (Enabled()) {
      files_->PostTask(FROM_HERE, base::BindOnce(
                                      [](base::FilePath dir) {
                                        const base::Time oldest = base::Time::Now() - kKeep;
                                        RemoveFiles(dir, [&](const base::FilePath&,
                                                             base::Time modified) {
                                          return modified < oldest;
                                        });
                                      },
                                      dir_));
    } else {
      // Turned off while Aux wasn't running to see it.
      EnabledChanged();
    }
  }
  if (auto* organization =
          organization::OrganizationProfileServiceFactory::GetForProfileIfExists(&profile)) {
    organization_ready_ = organization->ObserveReady(base::BindRepeating(
        &AuxAppPreviewPictures::OrganizationReady, base::Unretained(this)));
  }
  OrganizationReady();
}

AuxAppPreviewPictures::~AuxAppPreviewPictures() = default;

void AuxAppPreviewPictures::Store(const std::string& key, Jpeg jpeg) {
  if (key.empty() || !jpeg || jpeg->data.empty() || !Enabled())
    return;
  auto& held = memory_[key];
  if (held.jpeg == jpeg)
    return;
  held = {jpeg, base::Time::Now()};
  if (dir_.empty())
    return;
  files_->PostTask(FROM_HERE, base::BindOnce(
                                  [](base::FilePath dir, base::FilePath path, Jpeg jpeg) {
                                    if (base::CreateDirectory(dir))
                                      base::ImportantFileWriter::WriteFileAtomically(
                                          path, base::as_string_view(base::span(jpeg->data)));
                                  },
                                  dir_, PathFor(key), jpeg));
}

void AuxAppPreviewPictures::Load(const std::string& key,
                                 base::OnceCallback<void(gfx::ImageSkia)> loaded) {
  const auto held = memory_.find(key);
  Jpeg jpeg = held == memory_.end() ? nullptr : held->second.jpeg;
  if (key.empty() || !Enabled() || (!jpeg && dir_.empty())) {
    std::move(loaded).Run({});
    return;
  }
  files_->PostTaskAndReplyWithResult(
      FROM_HERE,
      base::BindOnce(
          [](Jpeg jpeg, base::FilePath path) {
            std::optional<std::vector<uint8_t>> bytes;
            if (jpeg)
              bytes = jpeg->data;
            else
              bytes = base::ReadFileToBytes(path);
            return bytes ? gfx::JPEGCodec::Decode(*bytes) : SkBitmap();
          },
          jpeg, jpeg ? base::FilePath() : PathFor(key)),
      base::BindOnce(
          [](base::OnceCallback<void(gfx::ImageSkia)> loaded, SkBitmap bitmap) {
            std::move(loaded).Run(bitmap.drawsNothing()
                                      ? gfx::ImageSkia()
                                      : gfx::ImageSkia::CreateFrom1xBitmap(bitmap));
          },
          std::move(loaded)));
}

void AuxAppPreviewPictures::OnProfileWillBeDestroyed(Profile*) {
  prefs_.RemoveAll();
  organization_changes_ = {};
  organization_ready_ = {};
  profile_observation_.Reset();
}

bool AuxAppPreviewPictures::Enabled() const {
  return profile_->GetPrefs()->GetBoolean(AuxAppPreviewSource::kEnabledPref);
}

void AuxAppPreviewPictures::EnabledChanged() {
  if (Enabled()) {
    // Unpinned while they were off: nothing of it was matched.
    pins_.reset();
    PinsChanged();
    return;
  }
  memory_.clear();
  pins_.reset();
  if (!dir_.empty()) {
    // After any write still queued, which it follows on the same sequence.
    files_->PostTask(FROM_HERE,
                     base::BindOnce(base::IgnoreResult(&base::DeletePathRecursively), dir_));
  }
}

void AuxAppPreviewPictures::OrganizationReady() {
  organization_changes_ = {};
  auto* organization =
      organization::OrganizationProfileServiceFactory::GetForProfileIfExists(&*profile_);
  if (organization && organization->model()) {
    organization_changes_ = organization->model()->Observe(base::BindRepeating(
        [](AuxAppPreviewPictures* pictures, const organization::Delta& delta) {
          if (!delta.activity_only)
            pictures->PinsChanged();
        },
        base::Unretained(this)));
  }
  PinsChanged();
}

void AuxAppPreviewPictures::PinsChanged() {
  if (!Enabled())
    return;
  // Every Space's pins, in pinned folders too. Null while the organization
  // loads: no pin is known gone then.
  auto pins = ReadOrganizationPinnedEntries(*profile_, "", /*include_descendants=*/true);
  if (!pins)
    return;
  // And the pins listed before they moved into the organization.
  std::ranges::move(ReadPinnedTabEntries(*profile_->GetPrefs()), std::back_inserter(*pins));
  // A pin's picture is kept under its id, or under its address when it has
  // none (PictureKey).
  std::set<std::string> keys;
  for (const auto& pin : *pins) {
    if (!pin.logical_id.empty())
      keys.insert(pin.logical_id);
    if (pin.url.is_valid())
      keys.insert(pin.url.spec());
  }
  const bool unpinned = !pins_ || !std::ranges::includes(keys, *pins_);
  pins_ = keys;
  if (!unpinned)
    return;
  std::erase_if(memory_, [&](const auto& held) { return !keys.contains(held.first); });
  if (dir_.empty())
    return;
  std::set<base::FilePath> keep;
  for (const auto& key : keys)
    keep.insert(PathFor(key));
  files_->PostTask(FROM_HERE, base::BindOnce(
                                  [](base::FilePath dir, std::set<base::FilePath> keep) {
                                    RemoveFiles(dir, [&](const base::FilePath& path, base::Time) {
                                      return !keep.contains(path);
                                    });
                                  },
                                  dir_, std::move(keep)));
}

base::FilePath AuxAppPreviewPictures::PathFor(const std::string& key) const {
  // The name says nothing of the pin: a hash of its id.
  return dir_.AppendASCII(
      base::ToLowerASCII(base::HexEncode(crypto::SHA256HashString(key)).substr(0, 32)) + ".jpg");
}

}  // namespace aux
