// Copyright 2026 The Aux Authors
#ifndef THIRD_PARTY_BLINK_RENDERER_PLATFORM_WIDGET_COMPOSITING_AUX_PERSON_CAPTURE_SWAP_PROMISE_H_
#define THIRD_PARTY_BLINK_RENDERER_PLATFORM_WIDGET_COMPOSITING_AUX_PERSON_CAPTURE_SWAP_PROMISE_H_
#include "base/functional/callback.h"
#include "cc/trees/swap_promise.h"
#include "third_party/blink/renderer/platform/platform_export.h"
namespace blink {
class PLATFORM_EXPORT AuxPersonCaptureSwapPromise final : public cc::SwapPromise {
 public:
  explicit AuxPersonCaptureSwapPromise(base::OnceCallback<void(uint32_t)> reply);
  ~AuxPersonCaptureSwapPromise() override;
  void WillSwap(viz::CompositorFrameMetadata* metadata) override;
  void DidSwap() override;
  DidNotSwapAction DidNotSwap(DidNotSwapReason reason, base::TimeTicks now) override;
  void DidActivate() override {}
  int64_t GetTraceId() const override;
 private:
  uint32_t token_ = 0;
  base::OnceCallback<void(uint32_t)> reply_;
};
}
#endif
