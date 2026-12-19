// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CONTENT_PUBLIC_BROWSER_AUX_GHOST_PARTITION_H_
#define CONTENT_PUBLIC_BROWSER_AUX_GHOST_PARTITION_H_

#include <string>

#include "base/callback_list.h"
#include "base/functional/callback_forward.h"
#include "content/common/content_export.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_process_host.h"
#include "content/public/browser/security_principal.h"
#include "content/public/browser/site_instance.h"
#include "content/public/browser/storage_partition.h"
#include "content/public/browser/storage_partition_config.h"
#include "content/public/browser/web_contents.h"

namespace download {
class DownloadItem;
}  // namespace download

// A Ghost is a page of a Space opened in a clean room (Option-Shift-click,
// "Open Link in Ghost", the command bar's Ghost): a tab of the Space's own
// profile whose page lives on an in-memory storage partition of its own, made
// with content::SiteInstance::CreateForFixedStoragePartition. Content keeps
// every navigation, frame and popup of it on that partition, and its renderer
// processes are its alone, so the partition's domain marks a Ghost wherever
// Chromium meets one: its WebContents, its frames, its processes and its
// downloads. Each check below reads that one fact; nothing else records it.
namespace aux::ghost {

inline constexpr char kPartitionDomain[] = "aux-ghost";

inline bool IsGhostPartition(const content::StoragePartitionConfig& config) {
  return config.partition_domain() == kPartitionDomain;
}

inline bool IsGhost(content::SiteInstance* site_instance) {
  return site_instance &&
         IsGhostPartition(
             site_instance->GetSecurityPrincipal().GetStoragePartitionConfig());
}

inline bool IsGhost(content::WebContents* contents) {
  return contents && IsGhost(contents->GetSiteInstance());
}

inline bool IsGhost(content::RenderFrameHost* frame) {
  return frame && IsGhost(frame->GetSiteInstance());
}

inline bool IsGhost(content::RenderProcessHost* process) {
  auto* partition = process ? process->GetStoragePartition() : nullptr;
  return partition && IsGhostPartition(partition->GetConfig());
}

// Whether `download` was started from a Ghost (regular or Save Page As),
// remaining true for the item's whole life even after its Ghost tab closes.
CONTENT_EXPORT bool IsGhost(const download::DownloadItem* download);

// Marks whether a Ghost WebContents is currently paired inside a native Split
// View ("Split with Ghost"). Standalone Ghosts stay hidden from Aux's agent
// and authenticated CDP; paired split Ghost panes become inspectable by Aux's
// agent so it can drive both panes in one turn while keeping cookies, storage,
// history, sync, autofill and passwords isolated in the Ghost jar.
CONTENT_EXPORT void SetGhostSplitPane(content::WebContents* contents,
                                      bool is_split_pane);
CONTENT_EXPORT bool IsGhostSplitPane(content::WebContents* contents);

// Each page of a Ghost jar, and each of its downloads in progress, keeps the
// jar; when the last goes, everything in it is cleared and `callback` runs
// with its partition's name, so what lives outside it (permission decisions)
// goes too. The empty in-memory partition stays until its Space's profile
// closes, as Chromium never unloads a partition before then.
CONTENT_EXPORT base::CallbackListSubscription AddJarVaporizedCallback(
    base::RepeatingCallback<void(const std::string& partition_name)> callback);

}  // namespace aux::ghost

#endif  // CONTENT_PUBLIC_BROWSER_AUX_GHOST_PARTITION_H_
