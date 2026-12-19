// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef COMPONENTS_AUX_ADBLOCK_RENDERER_OBSERVER_H_
#define COMPONENTS_AUX_ADBLOCK_RENDERER_OBSERVER_H_
#include <cstdint>

#include "base/memory/weak_ptr.h"
#include "components/aux_adblock/mojom/filters.mojom.h"
#include "content/public/renderer/render_frame_observer.h"
#include "mojo/public/cpp/bindings/receiver.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "third_party/blink/public/web/web_document.h"
namespace aux_adblock {
class RendererObserver final : public content::RenderFrameObserver,
                               public mojom::CosmeticClient {
 public:
  RendererObserver(content::RenderFrame* frame, int world_id);
  ~RendererObserver() override;

 private:
  void DidCreateDocumentElement() override;
  void OnDestruct() override;
  void Apply(mojom::CosmeticRulesPtr rules);
  void ResourcesChanged(mojom::CosmeticRulesPtr rules) override;
  // Compact monotonic payload token (0 = empty) replacing full CSS retention.
  uint64_t last_payload_id_ = 0;
  uint64_t last_self_heal_payload_id_ = 0;
  blink::WebStyleSheetKey style_sheet_key_;
  bool has_procedural_ = false;
  mojo::Receiver<mojom::CosmeticClient> client_{this};
  const int world_;
  mojo::Remote<mojom::CosmeticHost> host_;
  base::WeakPtrFactory<RendererObserver> weak_{this};
};
}  // namespace aux_adblock
#endif
