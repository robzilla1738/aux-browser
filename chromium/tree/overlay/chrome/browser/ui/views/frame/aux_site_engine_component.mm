// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_site_engine_service.h"

#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/no_destructor.h"
#include "base/task/thread_pool.h"
#include "chrome/browser/aux/AuxWebKitLoader.h"
#include "chrome/browser/browser_process.h"
#include "components/prefs/pref_registry_simple.h"
#include "components/prefs/pref_service.h"

namespace aux::site_engine {
namespace {
constexpr char kEnabled[] = "aux.webkit.enabled";
using Loaded = base::OnceCallback<void(const AuxWKAPI*)>;

// All state belongs to the browser sequence. Only the bundled file check
// and image load run off it. Concurrent tabs share a single load.
const AuxWKAPI* api = nullptr;
bool enabled = false;
bool offer = true;
bool enabling = false;
bool loading = false;
std::vector<Loaded>& Requests() {
  static base::NoDestructor<std::vector<Loaded>> requests;
  return *requests;
}

void Remember(bool value) {
  enabled = value;
  offer = false;
  g_browser_process->local_state()->SetBoolean(kEnabled, value);
}

void LoadedBridge(const AuxWKAPI* result) {
  loading = false;
  api = result;
  if (enabling || (enabled && !api)) {
    Remember(api != nullptr);
  }
  enabling = false;
  auto pending = std::exchange(Requests(), {});
  for (auto& callback : pending) {
    std::move(callback).Run(enabled ? api : nullptr);
  }
}

void EnsureLoaded(Loaded done) {
  if (api) {
    if (enabling) {
      enabling = false;
      Remember(true);
    }
    std::move(done).Run(api);
    return;
  }
  Requests().push_back(std::move(done));
  if (loading) {
    return;
  }
  loading = true;
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
      base::BindOnce(&AuxLoadBundledWebKit), base::BindOnce(&LoadedBridge));
}
}  // namespace

void RegisterLocalState(PrefRegistrySimple* registry) {
  registry->RegisterBooleanPref(kEnabled, false);
}

void Initialize(PrefService* state) {
  enabled = state->GetBoolean(kEnabled);
  offer = !state->HasPrefPath(kEnabled);
}

bool Enabled() {
  return enabled;
}
bool Enabling() {
  return enabling;
}
bool ShouldOffer() {
  return offer && !enabling && !enabled;
}

void Enable(base::OnceCallback<void(bool)> done) {
  enabling = true;
  EnsureLoaded(base::BindOnce(
      [](base::OnceCallback<void(bool)> reply, const AuxWKAPI* result) {
        std::move(reply).Run(result != nullptr);
      },
      std::move(done)));
}

void Disable(base::OnceCallback<void(bool)> done) {
  enabling = false;
  Remember(false);
  ReturnToChromium();
  // Disable wins even when the worker hasn't returned yet.
  auto pending = std::exchange(Requests(), {});
  for (auto& callback : pending) {
    std::move(callback).Run(nullptr);
  }
  std::move(done).Run(true);
}

void LoadComponent(Loaded done) {
  if (!enabled) {
    std::move(done).Run(nullptr);
    return;
  }
  EnsureLoaded(std::move(done));
}
}  // namespace aux::site_engine
