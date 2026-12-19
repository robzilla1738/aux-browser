// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_TABS_AUX_CHAT_TAB_ASSOCIATION_H_
#define CHROME_BROWSER_UI_TABS_AUX_CHAT_TAB_ASSOCIATION_H_
#include <optional>
#include <string>
#include "url/gurl.h"
namespace content { class WebContents; }
namespace aux {
// This association is for selecting a chat in the native list. By itself,
// this does not confer agent-created ownership or authorize arbitrary tab close.
std::optional<std::string> ChatIdFromURL(const GURL& url, int account_id);
std::optional<std::string> ChatIdFromWebContents(content::WebContents& contents,
                                               int account_id);
GURL ChatURL(int account_id, const std::string& session_id);
bool IsPlacedAuxLibraryTab(content::WebContents& contents);
void MarkAuxLibraryTab(content::WebContents& contents);
// A tab Aux opened itself for a new chat (the sidebar's New chat, a project's
// new chat): the chat list's own placeholder, which Tabs doesn't list while it
// is a new chat. A tab the person was in that goes to the new-chat page keeps
// its row; this records how the tab came to be, not where it is.
void MarkAuxNewChatPlaceholder(content::WebContents& contents);
bool IsAuxNewChatPlaceholder(content::WebContents& contents);
}  // namespace aux
#endif
