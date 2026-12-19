// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/ui/tabs/aux_chat_tab_association.h"

#include <memory>

#include "base/supports_user_data.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_entry.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"

namespace aux {
namespace {

// These flags describe how Aux opened the tab, independent of navigation.
char kLibrary;
char kPlaceholder;

}  // namespace

void MarkAuxLibraryTab(content::WebContents& contents) {
  contents.SetUserData(&kLibrary, std::make_unique<base::SupportsUserData::Data>());
}

bool IsPlacedAuxLibraryTab(content::WebContents& contents) {
  return contents.GetUserData(&kLibrary) ||
         HasAuxLibraryTabPlacement(contents.GetVisibleURL());
}

void MarkAuxNewChatPlaceholder(content::WebContents& contents) {
  contents.SetUserData(&kPlaceholder,
                       std::make_unique<base::SupportsUserData::Data>());
}

bool IsAuxNewChatPlaceholder(content::WebContents& contents) {
  return contents.GetUserData(&kPlaceholder) != nullptr;
}

std::optional<std::string> ChatIdFromWebContents(content::WebContents& contents,
                                               int account_id) {
  auto from_entry = [account_id](content::NavigationEntry* entry)
      -> std::optional<std::string> {
    if (!entry) {
      return std::nullopt;
    }
    auto chat = ChatIdFromURL(entry->GetURL(), account_id);
    return chat ? chat : ChatIdFromURL(entry->GetVirtualURL(), account_id);
  };

  const GURL& visible = contents.GetVisibleURL();
  const GURL& current =
      visible.is_valid() ? visible : contents.GetLastCommittedURL();
  auto chat = ChatIdFromURL(current, account_id);
  if (chat) {
    return chat;
  }

  auto& history = contents.GetController();
  chat = from_entry(history.GetVisibleEntry());
  if (!chat) {
    chat = from_entry(history.GetLastCommittedEntry());
  }
  if (!chat) {
    if (auto* primary = contents.GetPrimaryMainFrame()) {
      chat = ChatIdFromURL(primary->GetLastCommittedURL(), account_id);
    }
  }
  return chat ? chat : from_entry(history.GetPendingEntry());
}

}  // namespace aux
