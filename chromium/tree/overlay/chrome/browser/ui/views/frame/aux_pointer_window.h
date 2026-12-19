// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_POINTER_WINDOW_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_POINTER_WINDOW_H_

namespace views { class Widget; }

namespace aux {
// Whether `widget`'s window is the one on top under the pointer, of every
// app's windows. Views checks only a window's bounds, so a row in a window
// another one covers would otherwise take the hover.
bool PointerOverWindow(const views::Widget& widget);
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_POINTER_WINDOW_H_
