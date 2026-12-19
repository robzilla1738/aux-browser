// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CONTENT_PUBLIC_BROWSER_EMBEDDED_BEFORE_UNLOAD_H_
#define CONTENT_PUBLIC_BROWSER_EMBEDDED_BEFORE_UNLOAD_H_

#include "base/functional/callback.h"
#include "content/common/content_export.h"
#include "content/public/browser/document_user_data.h"

namespace content {

// Includes an embedder's separately owned pages in the normal tab close
// decision. The embedder must resolve confirmation without unloading its
// pages, since the owner or another tab can still veto the close.
class CONTENT_EXPORT EmbeddedBeforeUnload
    : public DocumentUserData<EmbeddedBeforeUnload> {
 public:
  using NeedsConfirmationCallback = base::RepeatingCallback<bool()>;
  using ConfirmCallback =
      base::RepeatingCallback<void(base::OnceCallback<void(bool)>)>;

  ~EmbeddedBeforeUnload() override;

  bool IsConfirming() const { return confirming_; }
  bool NeedsConfirmation() const;
  void Confirm(base::OnceCallback<void(bool)> reply);
  void ResetConfirmation();

 private:
  friend class DocumentUserData<EmbeddedBeforeUnload>;

  EmbeddedBeforeUnload(RenderFrameHost* frame,
                       NeedsConfirmationCallback needs_confirmation,
                       ConfirmCallback confirm);

  const NeedsConfirmationCallback needs_confirmation_;
  const ConfirmCallback confirm_;
  bool confirming_ = false;
  DOCUMENT_USER_DATA_KEY_DECL();
};

}  // namespace content

#endif  // CONTENT_PUBLIC_BROWSER_EMBEDDED_BEFORE_UNLOAD_H_
