// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_adblock/cosmetic_host.h"

#include <cstdint>

#include "base/callback_list.h"
#include "base/functional/bind.h"
#include "base/memory/self_deleting.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "chrome/browser/extensions/api/aux_adblock/filter_service.h"
#include "chrome/browser/profiles/profile.h"
#include "content/public/browser/document_service.h"
#include "content/public/browser/render_frame_host.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "net/base/url_util.h"
namespace aux_adblock {
namespace {
mojom::CosmeticRulesPtr EmptyRules() {
  return mojom::CosmeticRules::New(
      /*id=*/0, /*specific_id=*/0, std::string(), /*generic_id=*/0,
      /*max_generic_count=*/0, std::vector<std::string>(), nullptr,
      std::string());
}
mojom::CosmeticRulesPtr ToMojom(const CosmeticPayload& payload,
                                uint64_t client_generic_id) {
  mojom::GenericCosmeticBundlePtr bundle;
  if (payload.generic_id != 0 && payload.generic_id != client_generic_id &&
      payload.generic_engine) {
    const auto& data = payload.generic_engine->generic_cosmetic_data();
    std::vector<mojom::IndexedCosmeticRulePtr> indexed;
    indexed.reserve(data.indexed_rules.size());
    for (const auto& rule : data.indexed_rules) {
      indexed.push_back(mojom::IndexedCosmeticRule::New(
          rule.index, rule.is_id, rule.token, rule.selector));
    }
    std::vector<mojom::UnindexedCosmeticRulePtr> unindexed;
    unindexed.reserve(data.unindexed_rules.size());
    for (const auto& rule : data.unindexed_rules) {
      unindexed.push_back(
          mojom::UnindexedCosmeticRule::New(rule.index, rule.selector));
    }
    bundle = mojom::GenericCosmeticBundle::New(
        payload.generic_id, data.total_count, data.unindexed_css,
        std::move(indexed), std::move(unindexed));
  }
  return mojom::CosmeticRules::New(
      payload.id, payload.specific_id, payload.specific_css, payload.generic_id,
      payload.max_generic_count, payload.generic_exceptions, std::move(bundle),
      payload.procedural_json);
}

class Host final : public content::DocumentService<mojom::CosmeticHost> {
 public:
  // 158 makes DocumentService self-deleting: create with base::MakeSelfDeleting.
  Host(content::RenderFrameHost& frame,
       mojo::PendingReceiver<mojom::CosmeticHost> receiver,
       base::SelfDeletingPassKey key)
      : DocumentService(frame, std::move(receiver), key) {}
  void GetResources(uint64_t cached_generic_id,
                    GetResourcesCallback callback) override {
    const auto url = render_frame_host().GetLastCommittedURL();
    if (!url.SchemeIsHTTPOrHTTPS() || net::IsLocalhost(url)) {
      std::move(callback).Run(EmptyRules());
      return;
    }
    auto* profile =
        Profile::FromBrowserContext(render_frame_host().GetBrowserContext());
    FilterService::Get(profile)->WhenReady(
        base::BindOnce(&Host::Reply, weak_.GetWeakPtr(), cached_generic_id,
                       std::move(callback)));
  }

  void Watch(mojo::PendingRemote<mojom::CosmeticClient> client,
             uint64_t cached_generic_id) override {
    const auto url = render_frame_host().GetLastCommittedURL();
    if (!url.SchemeIsHTTPOrHTTPS() || net::IsLocalhost(url)) {
      return;
    }
    client_.reset();
    last_sent_id_ = 0;
    client_generic_id_ = cached_generic_id;
    client_.Bind(std::move(client));
    auto* profile =
        Profile::FromBrowserContext(render_frame_host().GetBrowserContext());
    auto* service = FilterService::Get(profile);
    subscription_ = service->ObserveCosmetics(
        base::BindRepeating(&Host::Changed, weak_.GetWeakPtr()));
    service->WhenReady(base::BindOnce(&Host::Changed, weak_.GetWeakPtr()));
  }

 private:
  ~Host() override = default;
  // Nothing to hide when the page's top-level site is paused or loopback.
  // Every other frame gets the generic sheet too: an iframe, same-origin or
  // not, is its own document, so its parent's sheet never reaches it.
  scoped_refptr<const CosmeticPayload> ResourcesFor(const GURL& url) {
    static const base::NoDestructor<scoped_refptr<const CosmeticPayload>>
        kEmpty(base::MakeRefCounted<CosmeticPayload>());
    if (!url.SchemeIsHTTPOrHTTPS() || net::IsLocalhost(url)) {
      return *kEmpty;
    }
    auto* service = FilterService::Get(
        Profile::FromBrowserContext(render_frame_host().GetBrowserContext()));
    const GURL top_url =
        render_frame_host().GetOutermostMainFrame()->GetLastCommittedURL();
    if (net::IsLocalhost(top_url) || service->Paused(top_url)) {
      return *kEmpty;
    }
    return service->CosmeticResources(url);
  }
  void Changed() {
    if (!client_.is_bound()) {
      return;
    }
    auto* service = FilterService::Get(
        Profile::FromBrowserContext(render_frame_host().GetBrowserContext()));
    if (!service->ready()) {
      return;
    }
    const auto payload =
        ResourcesFor(render_frame_host().GetLastCommittedURL());
    // Skip redundant sends when unchanged (including empty initial state and
    // pausing a different site while hundreds of other tabs are open).
    if (payload->id == last_sent_id_) {
      return;
    }
    last_sent_id_ = payload->id;
    auto message = ToMojom(*payload, client_generic_id_);
    // Preserve client_generic_id_ across pause (generic_id == 0) so unpausing
    // avoids resending the cached generic bundle.
    if (payload->generic_id != 0) {
      client_generic_id_ = payload->generic_id;
    }
    client_->ResourcesChanged(std::move(message));
  }
  void Reply(uint64_t cached_generic_id, GetResourcesCallback callback) {
    const auto payload =
        ResourcesFor(render_frame_host().GetLastCommittedURL());
    auto message = ToMojom(*payload, cached_generic_id);
    if (payload->generic_id != 0) {
      client_generic_id_ = payload->generic_id;
    }
    std::move(callback).Run(std::move(message));
  }
  uint64_t last_sent_id_ = 0;
  uint64_t client_generic_id_ = 0;
  mojo::Remote<mojom::CosmeticClient> client_;
  base::CallbackListSubscription subscription_;
  base::WeakPtrFactory<Host> weak_{this};
};
}  // namespace
void BindCosmeticHost(content::RenderFrameHost* frame,
                      mojo::PendingReceiver<mojom::CosmeticHost> receiver) {
  if (frame) {
    base::MakeSelfDeleting<Host>(*frame, std::move(receiver));
  }
}
}  // namespace aux_adblock
