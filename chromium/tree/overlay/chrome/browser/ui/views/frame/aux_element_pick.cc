// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_element_pick.h"

#include <optional>

#include "chrome/browser/extensions/api/aux_browser_preferences/aux_element_picker_event.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/aux_chat_tab_association.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "components/sessions/content/session_tab_helper.h"
#include "components/tabs/public/split_tab_data.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/web_contents.h"

namespace aux {
namespace {
content::WebContents* ChatBeside(content::WebContents& page) {
  auto* tab = tabs::TabInterface::MaybeGetFromContents(&page);
  auto* browser = tab ? tab->GetBrowserWindowInterface() : nullptr;
  const auto split = tab ? tab->GetSplit() : std::nullopt;
  if (!browser || !split) {
    return nullptr;
  }
  auto* data = browser->GetTabStripModel()->GetSplitData(*split);
  if (!data) {
    return nullptr;
  }
  Profile* profile = Profile::FromBrowserContext(page.GetBrowserContext());
  const int account = ChatAccountForProfile(*profile);
  for (tabs::TabInterface* other : data->ListTabs()) {
    auto* contents = other != tab ? other->GetContents() : nullptr;
    if (contents && ChatIdFromWebContents(*contents, account)) {
      return contents;
    }
  }
  return nullptr;
}
}  // namespace

bool CanPickElementIn(content::WebContents& page) {
  return page.GetLastCommittedURL().SchemeIsHTTPOrHTTPS() && ChatBeside(page);
}

void PickElementIn(content::WebContents& page) {
  RunPageAction(page, ElementPickerOp::kStart);
}

void RunPageAction(content::WebContents& page, ElementPickerOp action) {
  if (!page.GetLastCommittedURL().SchemeIsHTTPOrHTTPS()) {
    return;
  }
  auto* chat = ChatBeside(page);
  DispatchElementPickerRequest(
      Profile::FromBrowserContext(page.GetBrowserContext()), action,
      sessions::SessionTabHelper::IdForTab(&page).id(),
      chat ? sessions::SessionTabHelper::IdForTab(chat).id() : 0);
}
}  // namespace aux
