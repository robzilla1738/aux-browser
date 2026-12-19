// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.

#include "content/public/browser/aux_background_file_chooser.h"

#include <utility>

#include "content/public/browser/file_select_listener.h"

namespace content {

AuxBackgroundFileChooser::AuxBackgroundFileChooser(WebContents* contents,
                                                   Handler handler)
    : WebContentsUserData(*contents), handler_(std::move(handler)) {}

AuxBackgroundFileChooser::~AuxBackgroundFileChooser() = default;

bool AuxBackgroundFileChooser::Run(
    RenderFrameHost* frame,
    scoped_refptr<FileSelectListener> listener,
    const blink::mojom::FileChooserParams& params,
    base::RepeatingCallback<bool()> request_is_live) const {
  return handler_.Run(frame, listener, params, std::move(request_is_live));
}

WEB_CONTENTS_USER_DATA_KEY_IMPL(AuxBackgroundFileChooser);

}  // namespace content
