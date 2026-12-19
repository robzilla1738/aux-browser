// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/ui/tabs/aux_chat_tab_association.h"

#include <string_view>

#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "chrome/browser/aux/agent_extension_pages.h"

namespace aux {
namespace {

std::string ChatRoutePrefix(int account_id) {
  return base::StrCat({"/u/", base::NumberToString(account_id), "/tasks/"});
}

}  // namespace

GURL ChatURL(int account_id, const std::string& session_id) {
  if (account_id < 0) {
    return {};
  }
  return GURL(base::StrCat({"chrome-extension://", kAgentExtensionId,
                            "/main.html#", ChatRoutePrefix(account_id),
                            session_id}));
}

std::optional<std::string> ChatIdFromURL(const GURL& url, int account_id) {
  if (account_id < 0 || !url.is_valid() || !IsAuxChatPage(url)) {
    return std::nullopt;
  }

  const std::string prefix = ChatRoutePrefix(account_id);
  const std::string_view fragment = url.ref();
  if (!fragment.starts_with(prefix)) {
    return std::nullopt;
  }

  const auto tail = fragment.substr(prefix.size());
  auto id = tail.substr(0, tail.find('?'));
  if (id.ends_with('/')) {
    id.remove_suffix(1);
  }
  if (id.empty() || id == "new" || id.find('/') != std::string_view::npos) {
    return std::nullopt;
  }
  return std::string(id);
}

}  // namespace aux
