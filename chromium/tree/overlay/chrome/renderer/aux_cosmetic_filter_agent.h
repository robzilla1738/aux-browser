// Copyright 2026 The Aux Authors. BSD-3-Clause.
#ifndef CHROME_RENDERER_AUX_COSMETIC_FILTER_AGENT_H_
#define CHROME_RENDERER_AUX_COSMETIC_FILTER_AGENT_H_
#include <memory>
#include <optional>
#include <string>

#include "base/memory/weak_ptr.h"
#include "base/timer/timer.h"
#include "chrome/common/aux_cosmetic_filters.mojom.h"
#include "content/public/renderer/render_frame_observer.h"
#include "mojo/public/cpp/bindings/associated_receiver_set.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "third_party/blink/public/common/tokens/tokens.h"
namespace chrome {
class SemanticCosmeticDocument;
class AuxCosmeticFilterAgent final : public content::RenderFrameObserver,
                                    public mojom::AuxCosmeticAgent {
 public:
  explicit AuxCosmeticFilterAgent(content::RenderFrame* frame);
  ~AuxCosmeticFilterAgent() override;
 private:
  struct Scope { blink::DocumentToken document; uint64_t generation; std::string url; std::string json; };
  void Bind(mojo::PendingAssociatedReceiver<mojom::AuxCosmeticAgent> receiver);
  void Prepare(const std::optional<blink::DocumentToken>& document,
               const std::optional<base::UnguessableToken>& navigation, uint64_t generation,
               const std::string& url, const std::string& resources_json, PrepareCallback callback) override;
  bool Current(const Scope& scope) const;
  void ApplyPrepared();
  void PollGenericTokens();
  void StartGenericLookup();
  void WillCommitNewDocument(const blink::DocumentToken& document,
      const base::UnguessableToken& navigation, const GURL& url) override;
  void DidCreateNewDocument() override;
  void DidCommitProvisionalLoad(ui::PageTransition transition) override;
  void DidSetPageLifecycleState(blink::BFCacheStateChange change) override;
  void WillDetach(blink::DetachReason reason) override;
  void OnDestruct() override;
  void Retire();
  std::unique_ptr<SemanticCosmeticDocument> semantic_document_;
  std::optional<blink::DocumentToken> scriptlet_document_;
  struct NavigationScope { base::UnguessableToken navigation; uint64_t generation; std::string url; std::string json; };
  std::optional<NavigationScope> prospective_;
  std::optional<Scope> prepared_;
  std::optional<Scope> current_;
  mojo::AssociatedReceiverSet<mojom::AuxCosmeticAgent> receivers_;
  mojo::Remote<mojom::AuxCosmeticHost> host_;
  base::RepeatingTimer generic_timer_;
  std::optional<blink::DocumentToken> broker_document_;
  bool lookup_pending_ = false;
  bool in_bfcache_ = false;
  base::WeakPtrFactory<AuxCosmeticFilterAgent> weak_factory_{this};
};
}  // namespace chrome
#endif
