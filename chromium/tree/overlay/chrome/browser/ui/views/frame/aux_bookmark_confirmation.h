// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_BOOKMARK_CONFIRMATION_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_BOOKMARK_CONFIRMATION_H_
#include <string>
#include "base/functional/callback_forward.h"
#include "ui/gfx/native_ui_types.h"
namespace aux {
// NSAlert sheets run asynchronously. When the parent is absent
// or busy, use a modal dialog. Consume the callback exactly once.
// The caller supplies the labels.
// Bookmark and Chats callers retain their own model/REST acceptance actions.
void ShowAuxNativeConfirmation(gfx::NativeWindow parent,
                               const std::u16string& title,
                               const std::u16string& body,
                               const std::u16string& accept_label,
                               const std::u16string& cancel_label,
                               base::OnceCallback<void(bool)> completion);
void ShowBookmarkDeleteConfirmation(gfx::NativeWindow parent,
                                    const std::u16string& title,
                                    const std::u16string& body,
                                    base::OnceCallback<void(bool)> completion);
}  // namespace aux
#endif
