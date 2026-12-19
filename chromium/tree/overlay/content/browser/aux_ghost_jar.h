// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CONTENT_BROWSER_AUX_GHOST_JAR_H_
#define CONTENT_BROWSER_AUX_GHOST_JAR_H_

namespace base {
class SupportsUserData;
}
namespace download {
class DownloadItem;
}
namespace content {
class BrowserContext;
class StoragePartitionConfig;
}  // namespace content

namespace aux::ghost {

// A Ghost jar (aux_ghost_partition.h) lives while anything uses it: each page
// in it holds it, and so does each of its downloads still in progress, so
// closing a Ghost or its Peek never cuts a download short. When the last hold
// goes the jar vaporizes: every cookie, cache, site store, service worker,
// connection and networking record in it is cleared, and its permission
// decisions are forgotten (AddJarVaporizedCallback). The empty in-memory
// partition itself stays until its Space's profile closes, as Chromium never
// unloads a partition before then; nothing is left in it.

// Holds `config`'s jar for as long as `holder` (a WebContents) lives.
void HoldJarWhileAlive(base::SupportsUserData& holder,
                       content::BrowserContext* context,
                       const content::StoragePartitionConfig& config);

// Holds `config`'s jar until `download` is no longer in progress.
void HoldJarWhileDownloading(download::DownloadItem& download,
                             content::BrowserContext* context,
                             const content::StoragePartitionConfig& config);

}  // namespace aux::ghost

#endif  // CONTENT_BROWSER_AUX_GHOST_JAR_H_
