// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_AUX_AUX_PAGE_NAMES_H_
#define CHROME_BROWSER_AUX_AUX_PAGE_NAMES_H_

#include <optional>
#include <string>
#include <string_view>

#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/common/webui_url_constants.h"
#include "chrome/grit/branded_strings.h"
#include "components/strings/grit/components_strings.h"
#include "content/public/common/url_constants.h"
#include "ui/base/l10n/l10n_util.h"
#include "url/gurl.h"

namespace aux {
// A chat's own page, or a new chat's: aux-app.html at `#/u/<account>/tasks/<chat
// or new>`. It shows the chat bubble it declares as its favicon, not the Aux
// mark, so a chat moved into a tab reads as a chat.
inline bool IsAuxSingleChatPage(const GURL& url) {
  if (!url.SchemeIs("chrome-extension") || url.host() != kAgentExtensionId ||
      url.path() != "/aux-app.html") {
    return false;
  }
  const std::string_view ref = url.ref();
  if (!ref.starts_with("/u/")) return false;
  const size_t account_end = ref.find('/', 3);
  if (account_end == std::string_view::npos || account_end == 3) return false;
  const std::string_view rest = ref.substr(account_end);
  if (!rest.starts_with("/tasks/")) return false;
  const std::string_view chat = rest.substr(7);
  return !chat.substr(0, chat.find_first_of("/?")).empty();
}

// The new-tab page and Aux's own pages show the Aux mark, in the sidebar rows
// and on tabs across the top alike; a chat's page shows its own favicon.
inline bool IsAuxMarkPage(const GURL& url) {
  if (url.SchemeIs(content::kChromeUIScheme)) {
    return url.host() == chrome::kChromeUINewTabHost ||
           url.host() == chrome::kChromeUINewTabPageHost;
  }
  return url.SchemeIs("chrome-extension") && url.host() == kAgentExtensionId &&
         !IsAuxSingleChatPage(url);
}

// The name of a page that hasn't titled itself, which would otherwise read as
// its address: New Tab, or Aux for Aux's own pages. nullopt for other pages.
inline std::optional<std::u16string> UntitledPageName(const GURL& url) {
  if (url.SchemeIs(content::kChromeUIScheme) &&
      (url.host() == chrome::kChromeUINewTabHost ||
       url.host() == chrome::kChromeUINewTabPageHost)) {
    return l10n_util::GetStringUTF16(IDS_NEW_TAB_TITLE);
  }
  if (url.SchemeIs("chrome-extension") && url.host() == kAgentExtensionId) {
    return l10n_util::GetStringUTF16(IDS_PRODUCT_NAME);
  }
  return std::nullopt;
}
}  // namespace aux

#endif  // CHROME_BROWSER_AUX_AUX_PAGE_NAMES_H_
