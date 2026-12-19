// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_ADBLOCK_FILTER_SERVICE_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_ADBLOCK_FILTER_SERVICE_H_
#include <array>
#include <atomic>
#include <cstdint>
#include <deque>
#include <map>
#include <set>
#include <string_view>

#include "base/callback_list.h"
#include "base/containers/lru_cache.h"
#include "base/files/file_path.h"
#include "base/memory/ref_counted.h"
#include "base/memory/ref_counted_memory.h"
#include "base/memory/weak_ptr.h"
#include "base/supports_user_data.h"
#include "base/synchronization/lock.h"
#include "base/task/sequenced_task_runner.h"
#include "base/timer/timer.h"
#include "chrome/browser/profiles/profile.h"
#include "components/aux_adblock/engine.h"
#include "crypto/hash.h"
#include "services/network/public/cpp/simple_url_loader.h"
namespace aux_adblock {
// What the network rules need, published for loads off the UI thread.
struct FilterSnapshot {
  // False until the stored state is read and, with filtering on, the first
  // engine is installed. Loads wait for it.
  bool ready = false;
  bool enabled = true;
  std::shared_ptr<const Engine> engine;
  std::set<std::string> paused;
  bool Paused(const GURL& top) const;
  bool PausedSite(std::string_view site) const;
};
class FilterSnapshotHolder final
    : public base::RefCountedThreadSafe<FilterSnapshotHolder> {
 public:
  FilterSnapshotHolder();
  uint64_t version() const { return version_.load(std::memory_order_acquire); }
  std::shared_ptr<const FilterSnapshot> Get() const;
  std::pair<std::shared_ptr<const FilterSnapshot>, uint64_t> GetWithVersion()
      const;
  void Set(std::shared_ptr<const FilterSnapshot> snapshot);
  // Runs `ready` on `runner` once the snapshot is ready: now if it is.
  void WhenReady(scoped_refptr<base::SequencedTaskRunner> runner,
                 base::OnceClosure ready);

 private:
  friend class base::RefCountedThreadSafe<FilterSnapshotHolder>;
  ~FilterSnapshotHolder();
  std::atomic<uint64_t> version_{1};
  mutable base::Lock lock_;
  std::shared_ptr<const FilterSnapshot> snapshot_;
  std::vector<std::pair<scoped_refptr<base::SequencedTaskRunner>, base::OnceClosure>>
      waiters_;
};
// Immutable cosmetic payload shared across frames with identical rules;
// `id == 0` denotes an empty payload.
struct CosmeticPayload final : public base::RefCounted<CosmeticPayload> {
  CosmeticPayload();
  uint64_t id = 0;
  uint64_t specific_id = 0;
  std::string specific_css;
  uint64_t generic_id = 0;
  uint32_t max_generic_count = 0;
  std::vector<std::string> generic_exceptions;
  std::shared_ptr<const Engine> generic_engine;
  std::string procedural_json;

 private:
  friend class base::RefCounted<CosmeticPayload>;
  ~CosmeticPayload();
};
class FilterService final : public base::SupportsUserData::Data {
 public:
  // SM-39. Degraded: compiling failed with no prior engine, so an engine with
  // whatever rules compiled is installed and loads no longer wait.
  enum class Readiness { kLoading, kReady, kDegraded };
  static FilterService* Get(Profile* profile);
  explicit FilterService(Profile* profile);
  ~FilterService() override;
  // With filtering off, nothing waits for a compile (NC-07).
  bool ready() const { return readiness_ != Readiness::kLoading; }
  Readiness readiness() const { return readiness_; }
  const scoped_refptr<FilterSnapshotHolder>& snapshot() const { return snapshot_; }
  void WhenReady(base::OnceClosure ready);
  base::CallbackListSubscription ObserveCosmetics(
      base::RepeatingClosure changed);
  bool loaded() const { return loaded_; }
  bool enabled() const { return enabled_; }
  bool has_network_rules() const { return engine_ && engine_->rule_count() > 0; }
  Decision Evaluate(const Request& request) const;
  base::DictValue Cosmetics(const GURL& document,
                            bool include_generic = true) const;
  // Structured cosmetic payload cached per host for the active engine
  // generation and enabled state, interned across hosts with identical rules
  // without JSON-escaping CSS.
  scoped_refptr<const CosmeticPayload> CosmeticResources(
      const GURL& document,
      bool include_generic = true) const;
  // A paused site is the registrable domain (or the host, for IP addresses
  // and single-label hosts) of a top-level page. Empty when `url` is not web.
  static std::string SiteOf(const GURL& url);
  // No network blocking or cosmetic hiding on pages whose top level is paused.
  bool Paused(const GURL& top) const;
  void SetPaused(const std::string& site, bool paused);
  // Callback always runs on UI. Unknown/invalid operations return an error.
  using Reply =
      base::OnceCallback<void(std::optional<base::Value>, std::string)>;
  void Invoke(std::string method, base::ListValue arguments, Reply reply);
  // The stored state, read off the UI thread: small state plus each
  // subscription's own text file.
  struct Stored {
    Stored();
    ~Stored();
    Stored(Stored&&);
    Stored& operator=(Stored&&);
    base::DictValue state;
    std::map<std::string, std::string> texts;
    std::vector<Source> manual;
  };

 private:
  void DidLoad(Stored stored);
  void MarkReady(Readiness readiness);
  void Publish();
  void InstallEngine(uint64_t generation, base::TimeTicks began,
                     std::shared_ptr<const Engine> engine, bool degraded);
  void WriteState();
  void WriteSource(const std::string& id);
  void DeleteSource(const std::string& id);
  base::DictValue State() const;
  base::DictValue Diagnostics() const;
  base::DictValue CustomRules() const;
  base::ListValue PausedSites() const;
  void Compile();
  void StartCompile();
  void DidCompile(uint64_t generation,
                  base::TimeTicks began,
                  Engine::Build build);
  void Persist();
  base::DictValue* Subscription(std::string_view id);
  std::string StartUpdate(const std::vector<std::string>& ids);
  void DownloadNext();
  void DidDownload(std::string job_id,
                   std::string id,
                   std::optional<std::string> body);
  void FinishItem(std::string job_id,
                  std::string id,
                  std::string status,
                  std::string error);
  void InvalidateCosmeticCache();
  void ResetURLLoaderFactories();
  base::RepeatingClosureList cosmetic_observers_;
  std::vector<base::OnceClosure> ready_callbacks_;
  base::WeakPtr<Profile> profile_;
  const base::FilePath directory_;
  scoped_refptr<base::SequencedTaskRunner> files_;
  bool loaded_ = false, enabled_ = true, compiling_ = false,
       compile_inflight_ = false;
  // "Clear engine cache": the next compile builds anew, not the shared engine.
  bool rebuild_ = false;
  Readiness readiness_ = Readiness::kLoading;
  const scoped_refptr<FilterSnapshotHolder> snapshot_;
  // State writes coalesce: the small state.json is written once per burst.
  base::OneShotTimer persist_timer_;
  // Downloaded texts not yet on disk; written once an engine accepts them.
  std::set<std::string> unsaved_sources_;
  uint64_t requested_ = 0, active_ = 0;
  using CosmeticDigest = std::array<uint8_t, crypto::hash::kSha256Size>;
  uint64_t cosmetic_generation_ = 0;
  uint64_t active_generic_id_ = 0;
  mutable uint64_t cosmetic_cache_generation_ = 0;
  mutable base::LRUCache<std::string, scoped_refptr<const CosmeticPayload>>
      cosmetic_payload_cache_{256};
  mutable std::map<CosmeticDigest, scoped_refptr<const CosmeticPayload>>
      cosmetic_payload_intern_;
  double compile_ms_ = 0, installed_ms_ = 0;
  size_t flatbuffer_size_ = 0;
  bool cache_hit_ = false;
  std::string rules_, compile_error_, manual_error_;
  std::optional<std::string> pending_rules_;
  base::ListValue subscriptions_;
  std::map<std::string, std::string> texts_;
  std::map<std::string, std::optional<std::string>> previous_texts_;
  std::vector<Source> manual_;
  std::set<std::string> paused_;
  std::map<std::string, base::DictValue> jobs_;
  std::deque<std::pair<std::string, std::string>> queue_;
  std::shared_ptr<const Engine> engine_;
  std::unique_ptr<network::SimpleURLLoader> loader_;
  base::WeakPtrFactory<FilterService> weak_{this};
};
}  // namespace aux_adblock
#endif
