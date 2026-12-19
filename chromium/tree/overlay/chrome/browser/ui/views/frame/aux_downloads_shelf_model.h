// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOWNLOADS_SHELF_MODEL_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOWNLOADS_SHELF_MODEL_H_

#include <cstddef>
#include <string>
#include <string_view>
#include <vector>

#include "base/containers/span.h"
#include "base/files/file_path.h"
#include "components/download/public/common/download_item.h"

namespace aux {

// Whether a DownloadItem belongs in the sidebar Downloads shelf.
// Active downloads stay visible even before target path determination finishes.
bool IsDownloadEligibleForShelf(const download::DownloadItem& item);

// Best display name for a download, falling back through suggested filename,
// forced/target path, URL filename, host, and finally `default_filename` (never
// duplicating the "Starting..." status line).
std::u16string DownloadDisplayName(const download::DownloadItem& item,
                                   std::u16string_view default_filename);

// Path (or filename proxy) used to infer the file-kind glyph even while an
// in-progress download does not yet have its final target path.
base::FilePath DownloadKindPath(const download::DownloadItem& item);

// Merges eligible downloads from the primary profile manager and an optional
// fallback manager (e.g. the regular profile for an Incognito window),
// deduplicates by GUID/pointer, orders active in-progress downloads ahead of
// completed/interrupted ones (newest start time first within each group), and
// caps to `limit`.
//
// When `pinned_order` is non-empty (popover is currently open), keeps already
// listed items in their exact relative order so a finishing download never
// jumps under the pointer: brand-new items insert at the top and removals
// backfill from the bottom; fresh sorting resumes on next open.
std::vector<download::DownloadItem*> SelectRecentDownloads(
    base::span<download::DownloadItem* const> primary,
    base::span<download::DownloadItem* const> fallback,
    size_t limit,
    base::span<const std::string> pinned_order = {});

// True when the shelf opened cold with no loaded downloads yet while deferred
// download history is still loading from SQLite: show a calm blank placeholder
// row instead of falsely claiming "Files you download appear here".
bool ShouldShowDownloadHistoryPlaceholder(bool has_items, bool history_pending);

// Avoids O(N^2) rebuild thrash while DownloadHistory bulk-replays historical
// rows before OnManagerInitialized(), while keeping live in-progress downloads
// immediate.
bool ShouldRelistOnDownloadCreated(bool manager_initialized,
                                   download::DownloadItem::DownloadState state);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOWNLOADS_SHELF_MODEL_H_
