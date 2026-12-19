// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ORGANIZATION_FIRST_FRAME_SNAPSHOT_H_
#define CHROME_BROWSER_AUX_ORGANIZATION_FIRST_FRAME_SNAPSHOT_H_

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/containers/span.h"
#include "base/files/file_path.h"
#include "chrome/browser/aux/organization/organization_model.h"

namespace aux::organization {

// Compact persisted sidebar & window metadata used to draw the first frame
// before OrganizationProfileService finishes asynchronous JSON loading.
// Strictly excludes Ghost/ephemeral tabs, Incognito/OTR profiles, and archived
// entries. Bound to both profile_id and cookie_binding_epoch (`generation`).
// Any corrupt, truncated, symlinked, non-regular, or mismatched cache is
// ignored.
struct FirstFrameGeometry {
  std::string active_space_id;
  int32_t bounds_x = 0;
  int32_t bounds_y = 0;
  int32_t bounds_width = 0;
  int32_t bounds_height = 0;
  int32_t sidebar_width = 0;
  int32_t color_scheme = 0;
  bool operator==(const FirstFrameGeometry&) const = default;
};

struct FirstFrameSnapshot {
  std::string generation;
  Snapshot snapshot;
  FirstFrameGeometry geometry;
  bool operator==(const FirstFrameSnapshot&) const = default;
};

inline constexpr size_t kMaxFirstFrameSnapshotBytes = 512 * 1024;

base::FilePath FirstFrameSnapshotPath(const base::FilePath& profile_path);

std::optional<std::vector<uint8_t>> SerializeFirstFrameSnapshot(
    const Snapshot& snapshot,
    std::string_view generation,
    const FirstFrameGeometry& geometry);

std::optional<FirstFrameSnapshot> DeserializeFirstFrameSnapshot(
    base::span<const uint8_t> bytes,
    std::string_view expected_profile_id,
    std::string_view expected_generation);

// Bounded read using O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK + fstat(S_ISREG) and
// parent-directory lstat verification. Safe for startup read without triggering
// ScopedBlockingCall assertions or hanging on FIFOs/special files.
std::optional<FirstFrameSnapshot> LoadFirstFrameSnapshot(
    const base::FilePath& path,
    std::string_view expected_profile_id,
    std::string_view expected_generation);

// Atomic write (called strictly off the UI thread). Refuses symlinked parent
// directories and non-regular / symlinked targets.
bool SaveFirstFrameSnapshot(const base::FilePath& path,
                            const Snapshot& snapshot,
                            std::string_view generation,
                            const FirstFrameGeometry& geometry);

// Removes a regular snapshot file without following symlinks (off UI thread).
void RemoveFirstFrameSnapshot(const base::FilePath& path);

}  // namespace aux::organization

#endif  // CHROME_BROWSER_AUX_ORGANIZATION_FIRST_FRAME_SNAPSHOT_H_
