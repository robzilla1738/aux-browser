// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_EMOJI_PICKER_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_EMOJI_PICKER_H_
#include <string>
#include <string_view>
#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
namespace views { class View; class Widget; }
namespace aux {
// Picks a Space icon: a grid of common emoji, any emoji typed or pasted, or
// the macOS emoji viewer. `done` runs once with the choice; an empty string
// means no icon (the Space shows its color). Dismissing runs nothing.
// A submenu keeps its parent open through `closed` and starts with the glyph grid.
base::WeakPtr<views::Widget> ShowAuxEmojiPicker(
    views::View* anchor, base::OnceCallback<void(std::u16string)> done,
    std::u16string current = {}, base::OnceClosure closed = {});
// True for the glyph Spaces used before icons were emoji: show the color.
bool IsAuxPlaceholderSpaceIcon(std::string_view icon);
}  // namespace aux
#endif
