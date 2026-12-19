// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_downloads_shelf_model.h"

#include <algorithm>
#include <map>
#include <set>
#include <string>

#include "base/strings/utf_string_conversions.h"
#include "base/time/time.h"
#include "url/gurl.h"
#include "url/url_constants.h"

namespace aux {
namespace {

bool DownloadOrderLess(const download::DownloadItem* a,
                       const download::DownloadItem* b) {
  const bool a_active = a->GetState() == download::DownloadItem::IN_PROGRESS;
  const bool b_active = b->GetState() == download::DownloadItem::IN_PROGRESS;
  if (a_active != b_active) {
    return a_active > b_active;
  }
  if (a->GetStartTime() != b->GetStartTime()) {
    return a->GetStartTime() > b->GetStartTime();
  }
  if (a->GetEndTime() != b->GetEndTime()) {
    return a->GetEndTime() > b->GetEndTime();
  }
  return a->GetGuid() < b->GetGuid();
}

}  // namespace

bool IsDownloadEligibleForShelf(const download::DownloadItem& item) {
  if (item.IsTemporary() || item.IsTransient() ||
      item.GetFileExternallyRemoved() ||
      item.GetState() == download::DownloadItem::CANCELLED) {
    return false;
  }
  return item.GetState() == download::DownloadItem::IN_PROGRESS ||
         !item.GetTargetFilePath().empty();
}

std::u16string DownloadDisplayName(const download::DownloadItem& item,
                                   std::u16string_view default_filename) {
  if (const base::FilePath report = item.GetFileNameToReportUser();
      !report.empty()) {
    return report.LossyDisplayName();
  }
  if (const std::string& suggested = item.GetSuggestedFilename();
      !suggested.empty()) {
    return base::UTF8ToUTF16(suggested);
  }
  if (const base::FilePath& forced = item.GetForcedFilePath(); !forced.empty()) {
    return forced.BaseName().LossyDisplayName();
  }
  if (const base::FilePath& target = item.GetTargetFilePath(); !target.empty()) {
    return target.BaseName().LossyDisplayName();
  }
  if (const GURL& url = item.GetURL();
      url.is_valid() && !url.SchemeIsBlob() &&
      !url.SchemeIs(url::kDataScheme)) {
    if (const std::string file = url.ExtractFileName(); !file.empty()) {
      return base::UTF8ToUTF16(file);
    }
    if (url.has_host()) {
      return base::UTF8ToUTF16(url.host());
    }
  }
  return std::u16string(default_filename);
}

base::FilePath DownloadKindPath(const download::DownloadItem& item) {
  if (!item.GetTargetFilePath().empty()) {
    return item.GetTargetFilePath();
  }
  if (const base::FilePath report = item.GetFileNameToReportUser();
      !report.empty()) {
    return report;
  }
  if (const std::string& suggested = item.GetSuggestedFilename();
      !suggested.empty()) {
    return base::FilePath::FromUTF8Unsafe(suggested);
  }
  if (!item.GetForcedFilePath().empty()) {
    return item.GetForcedFilePath();
  }
  if (const GURL& url = item.GetURL();
      url.is_valid() && !url.SchemeIsBlob() &&
      !url.SchemeIs(url::kDataScheme)) {
    if (const std::string file = url.ExtractFileName(); !file.empty()) {
      return base::FilePath::FromUTF8Unsafe(file);
    }
  }
  return base::FilePath();
}

std::vector<download::DownloadItem*> SelectRecentDownloads(
    base::span<download::DownloadItem* const> primary,
    base::span<download::DownloadItem* const> fallback,
    size_t limit,
    base::span<const std::string> pinned_order) {
  std::vector<download::DownloadItem*> all;
  if (limit == 0) {
    return all;
  }
  std::set<std::string> seen_guids;
  std::set<const download::DownloadItem*> seen_ptrs;
  const auto collect = [&](base::span<download::DownloadItem* const> source) {
    for (download::DownloadItem* item : source) {
      if (!item || !IsDownloadEligibleForShelf(*item)) {
        continue;
      }
      if (!seen_ptrs.insert(item).second) {
        continue;
      }
      const std::string& guid = item->GetGuid();
      if (!guid.empty() && !seen_guids.insert(guid).second) {
        continue;
      }
      all.push_back(item);
    }
  };
  collect(primary);
  collect(fallback);

  std::ranges::sort(all, DownloadOrderLess);

  if (pinned_order.empty()) {
    if (all.size() > limit) {
      all.resize(limit);
    }
    return all;
  }

  // While open, preserve the relative order of already-listed downloads so a
  // finishing download never swaps rows under the pointer. Brand-new downloads
  // newer than the newest pinned row (or newly started IN_PROGRESS downloads)
  // insert at the top; older eligible items backfill at the bottom.
  std::map<std::string, download::DownloadItem*> by_guid;
  for (download::DownloadItem* item : all) {
    if (!item->GetGuid().empty()) {
      by_guid.emplace(item->GetGuid(), item);
    }
  }

  std::set<std::string> pinned_set;
  std::vector<download::DownloadItem*> kept;
  base::Time newest_pinned_start;
  for (const std::string& guid : pinned_order) {
    if (!pinned_set.insert(guid).second) {
      continue;
    }
    if (const auto it = by_guid.find(guid); it != by_guid.end()) {
      kept.push_back(it->second);
      if (newest_pinned_start.is_null() ||
          it->second->GetStartTime() > newest_pinned_start) {
        newest_pinned_start = it->second->GetStartTime();
      }
    }
  }

  std::vector<download::DownloadItem*> inserted_top;
  std::vector<download::DownloadItem*> backfill;
  for (download::DownloadItem* item : all) {
    if (!item->GetGuid().empty() && pinned_set.contains(item->GetGuid())) {
      continue;
    }
    const bool newer_than_open =
        item->GetState() == download::DownloadItem::IN_PROGRESS ||
        (!newest_pinned_start.is_null() &&
         item->GetStartTime() > newest_pinned_start);
    if (newer_than_open) {
      inserted_top.push_back(item);
    } else {
      backfill.push_back(item);
    }
  }

  std::vector<download::DownloadItem*> result;
  result.reserve(std::min(limit, all.size()));
  const auto append = [&](const std::vector<download::DownloadItem*>& group) {
    for (download::DownloadItem* item : group) {
      if (result.size() >= limit) {
        break;
      }
      result.push_back(item);
    }
  };
  append(inserted_top);
  append(kept);
  append(backfill);
  return result;
}

bool ShouldShowDownloadHistoryPlaceholder(bool has_items,
                                          bool history_pending) {
  return !has_items && history_pending;
}

bool ShouldRelistOnDownloadCreated(
    bool manager_initialized,
    download::DownloadItem::DownloadState state) {
  return manager_initialized || state == download::DownloadItem::IN_PROGRESS;
}

}  // namespace aux
