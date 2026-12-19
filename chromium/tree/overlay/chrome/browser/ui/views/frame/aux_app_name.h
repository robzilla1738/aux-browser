// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_NAME_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_NAME_H_

#include <string>
#include <string_view>

namespace aux {
// The name a page installed as an app starts with, from its title and host:
// the part of a title like "Nova — Your next idea, shipped." that names the
// site ("Nova"), found by the host's labels, else the title's first part.
// Notification counts ("(3) ") are left off. Only a suggestion: the person
// names the app in the install sheet.
std::u16string SuggestAppName(std::u16string_view title, std::string_view host);
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_NAME_H_
