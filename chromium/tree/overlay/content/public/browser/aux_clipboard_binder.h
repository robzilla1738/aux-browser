// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CONTENT_PUBLIC_BROWSER_AUX_CLIPBOARD_BINDER_H_
#define CONTENT_PUBLIC_BROWSER_AUX_CLIPBOARD_BINDER_H_

#include "base/functional/callback.h"
#include "content/common/content_export.h"
#include "mojo/public/cpp/bindings/pending_receiver.h"

namespace blink::mojom {
class ClipboardHost;
}  // namespace blink::mojom

namespace content {

class RenderFrameHost;

// Aux: lets the embedder serve a frame's clipboard itself (an agent surface's
// pages copy and paste with the surface's own clipboard, never the user's).
// The binder takes `receiver` and returns true, or returns false and leaves it
// to the system clipboard host.
using AuxClipboardBinder = base::RepeatingCallback<bool(
    RenderFrameHost* frame,
    mojo::PendingReceiver<blink::mojom::ClipboardHost>& receiver)>;
CONTENT_EXPORT void SetAuxClipboardBinder(AuxClipboardBinder binder);

}  // namespace content

#endif  // CONTENT_PUBLIC_BROWSER_AUX_CLIPBOARD_BINDER_H_
