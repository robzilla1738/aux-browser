// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "content/public/browser/embedded_before_unload.h"

#include <utility>

namespace content {

EmbeddedBeforeUnload::EmbeddedBeforeUnload(
    RenderFrameHost* frame,
    NeedsConfirmationCallback needs_confirmation,
    ConfirmCallback confirm)
    : DocumentUserData(frame),
      needs_confirmation_(std::move(needs_confirmation)),
      confirm_(std::move(confirm)) {}

EmbeddedBeforeUnload::~EmbeddedBeforeUnload() = default;

bool EmbeddedBeforeUnload::NeedsConfirmation() const {
  return confirming_ || needs_confirmation_.Run();
}

void EmbeddedBeforeUnload::Confirm(base::OnceCallback<void(bool)> reply) {
  if (confirming_) {
    return;
  }
  confirming_ = true;
  confirm_.Run(std::move(reply));
}

void EmbeddedBeforeUnload::ResetConfirmation() {
  confirming_ = false;
}

DOCUMENT_USER_DATA_KEY_IMPL(EmbeddedBeforeUnload);

}  // namespace content
