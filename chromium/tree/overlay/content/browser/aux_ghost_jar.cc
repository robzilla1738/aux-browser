// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "content/browser/aux_ghost_jar.h"

#include <map>
#include <memory>
#include <string>
#include <utility>

#include "base/callback_list.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/scoped_observation.h"
#include "base/supports_user_data.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "components/download/public/common/download_item.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/browser_context.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/download_item_utils.h"
#include "content/public/browser/storage_partition.h"
#include "content/public/browser/storage_partition_config.h"
#include "services/network/public/mojom/clear_data_filter.mojom.h"
#include "services/network/public/mojom/cookie_manager.mojom.h"
#include "services/network/public/mojom/network_context.mojom.h"
#include "url/gurl.h"

namespace aux::ghost {
namespace {

// A jar is its Space's profile and its partition's name.
using JarId = std::pair<std::string, std::string>;

std::map<JarId, int>& Holds() {
  static base::NoDestructor<std::map<JarId, int>> holds;
  return *holds;
}

base::RepeatingCallbackList<void(const std::string&)>& Vaporized() {
  static base::NoDestructor<base::RepeatingCallbackList<void(const std::string&)>>
      callbacks;
  return *callbacks;
}

JarId IdOf(content::BrowserContext* context,
           const content::StoragePartitionConfig& config) {
  return {context->UniqueId(), config.partition_name()};
}

void Vaporize(base::WeakPtr<content::BrowserContext> context,
              content::StoragePartitionConfig config) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  // A closing profile takes its in-memory partitions with it.
  if (!context || context->ShutdownStarted()) {
    return;
  }
  // A page or download may have taken the jar up again meanwhile (a Ghost
  // moved between windows, a download resumed).
  const auto held = Holds().find(IdOf(context.get(), config));
  if (held == Holds().end() || held->second > 0) {
    return;
  }
  Holds().erase(held);
  if (auto* partition = context->GetStoragePartition(config,
                                                     /*can_create=*/false)) {
    partition->ClearData(
        content::StoragePartition::REMOVE_DATA_MASK_ALL,
        /*filter_builder=*/nullptr,
        content::StoragePartition::StorageKeyPolicyMatcherFunction(),
        network::mojom::CookieDeletionFilter::New(),
        /*perform_storage_cleanup=*/false, base::Time(), base::Time::Max(),
        base::DoNothing());
    partition->ClearCodeCaches(base::Time(), base::Time::Max(),
                               base::RepeatingCallback<bool(const GURL&)>(),
                               base::DoNothing());
    if (auto* network = partition->GetNetworkContext()) {
      network->ClearHttpCache(base::Time(), base::Time::Max(), nullptr,
                              base::DoNothing());
      network->ClearHttpAuthCache(base::Time(), base::Time::Max(), nullptr,
                                  base::DoNothing());
      network->ClearHostCache(nullptr, base::DoNothing());
      network->ClearCorsPreflightCache(nullptr, base::DoNothing());
      network->ClearNetworkingHistoryBetween(base::Time(), base::Time::Max(),
                                             base::DoNothing());
      network->ClearReportingCacheReports(nullptr, base::DoNothing());
      network->ClearReportingCacheClients(nullptr, base::DoNothing());
      network->ClearNetworkErrorLogging(nullptr, base::DoNothing());
      network->ClearDomainReliability(
          nullptr,
          network::mojom::NetworkContext::DomainReliabilityClearMode::
              CLEAR_CONTEXTS,
          base::DoNothing());
      network->ClearSharedDictionaryCache(base::Time(), base::Time::Max(),
                                          nullptr, base::DoNothing());
      network->ClearTrustTokenData(nullptr, base::DoNothing());
      network->CloseAllConnections(base::DoNothing());
    }
  }
  Vaporized().Notify(config.partition_name());
}

void Hold(content::BrowserContext* context,
          const content::StoragePartitionConfig& config) {
  ++Holds()[IdOf(context, config)];
}

void Release(const JarId& id,
             base::WeakPtr<content::BrowserContext> context,
             const content::StoragePartitionConfig& config) {
  const auto held = Holds().find(id);
  if (held == Holds().end()) {
    return;
  }
  if (!context) {
    Holds().erase(held);
    return;
  }
  if (--held->second > 0) {
    return;
  }
  // Once whatever held it has finished going.
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&Vaporize, std::move(context), config));
}

// A Ghost page's hold, for the life of the page.
class PageHold final : public base::SupportsUserData::Data {
 public:
  PageHold(content::BrowserContext* context,
           const content::StoragePartitionConfig& config)
      : id_(IdOf(context, config)), context_(context->GetWeakPtr()),
        config_(config) {
    Hold(context, config);
  }
  ~PageHold() override { Release(id_, context_, config_); }

 private:
  const JarId id_;
  const base::WeakPtr<content::BrowserContext> context_;
  const content::StoragePartitionConfig config_;
};

// A Ghost download's hold, while it is in progress (again, if it resumes).
class DownloadHold final : public base::SupportsUserData::Data,
                           public download::DownloadItem::Observer {
 public:
  DownloadHold(download::DownloadItem& download,
               content::BrowserContext* context,
               const content::StoragePartitionConfig& config)
      : id_(IdOf(context, config)),
        context_(context->GetWeakPtr()),
        config_(config) {
    observation_.Observe(&download);
    OnDownloadUpdated(&download);
  }
  ~DownloadHold() override {
    if (held_) {
      Release(id_, context_, config_);
    }
  }

  void OnDownloadUpdated(download::DownloadItem* download) override {
    const bool in_progress =
        download->GetState() == download::DownloadItem::IN_PROGRESS;
    if (in_progress == held_) {
      return;
    }
    if (in_progress) {
      if (!context_) {
        return;
      }
      held_ = true;
      Hold(context_.get(), config_);
    } else {
      held_ = false;
      Release(id_, context_, config_);
    }
  }
  void OnDownloadDestroyed(download::DownloadItem* download) override {
    observation_.Reset();
    if (std::exchange(held_, false)) {
      Release(id_, context_, config_);
    }
  }

 private:
  base::ScopedObservation<download::DownloadItem,
                          download::DownloadItem::Observer>
      observation_{this};
  const JarId id_;
  const base::WeakPtr<content::BrowserContext> context_;
  const content::StoragePartitionConfig config_;
  bool held_ = false;
};

// Distinct strings: Chromium merges equal constants, and a zero key would
// share its address with other keys.
const char kPageHoldKey[] = "aux.ghost-jar.page";
const char kDownloadHoldKey[] = "aux.ghost-jar.download";
const char kSplitPaneKey[] = "aux.ghost-jar.split-pane";

class SplitPaneMarker final : public base::SupportsUserData::Data {};

}  // namespace

bool IsGhost(const download::DownloadItem* download) {
  return download &&
         (download->GetUserData(&kDownloadHoldKey) != nullptr ||
          IsGhost(
              content::DownloadItemUtils::GetOriginalWebContents(download)));
}

void SetGhostSplitPane(content::WebContents* contents, bool is_split_pane) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (!contents) {
    return;
  }
  if (is_split_pane && IsGhost(contents)) {
    contents->SetUserData(&kSplitPaneKey, std::make_unique<SplitPaneMarker>());
  } else {
    contents->RemoveUserData(&kSplitPaneKey);
  }
}

bool IsGhostSplitPane(content::WebContents* contents) {
  return contents && IsGhost(contents) &&
         contents->GetUserData(&kSplitPaneKey) != nullptr;
}

base::CallbackListSubscription AddJarVaporizedCallback(
    base::RepeatingCallback<void(const std::string&)> callback) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  return Vaporized().Add(std::move(callback));
}

void HoldJarWhileAlive(base::SupportsUserData& holder,
                       content::BrowserContext* context,
                       const content::StoragePartitionConfig& config) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  holder.SetUserData(&kPageHoldKey, std::make_unique<PageHold>(context, config));
}

void HoldJarWhileDownloading(download::DownloadItem& download,
                             content::BrowserContext* context,
                             const content::StoragePartitionConfig& config) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  download.SetUserData(&kDownloadHoldKey,
                       std::make_unique<DownloadHold>(download, context, config));
}

}  // namespace aux::ghost
