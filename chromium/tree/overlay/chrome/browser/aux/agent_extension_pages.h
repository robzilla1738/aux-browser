// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_AUX_AGENT_EXTENSION_PAGES_H_
#define CHROME_BROWSER_AUX_AGENT_EXTENSION_PAGES_H_

#include <optional>
#include <string>
#include <string_view>

#include "base/strings/escape.h"
#include "base/strings/string_split.h"
#include "url/gurl.h"

// Native code identifies Agent extension pages by path.
// This header depends only on //url so the checks can run
// without the browser.
namespace aux {
inline constexpr char kAgentExtensionId[] = "gokkffaiccpmoeodpmeamcjajcagjmkm";

// The Agent's sandboxed page an MCP App is drawn in. The app comes from the
// person's own MCP server and names the origins it calls (MCP Apps
// `_meta.ui.csp`), which the page's own content policy allows and nothing
// else; so, unlike the visual frame, where a model writes the HTML, it is not
// served with an empty connection allowlist.
inline constexpr char kAgentMcpAppFramePath[] = "/aux-mcp-frame.html";

inline bool IsAgentExtensionUrl(const GURL& url) {
  return url.SchemeIs("chrome-extension") && url.host() == kAgentExtensionId;
}

// The pages that show a chat as a tab's page: main.html, newtab.html, and Aux's
// app. aux-chat.html is the side panel's and mini popup's frame, never a tab's.
inline bool IsAuxChatPage(const GURL& url) {
  if (!IsAgentExtensionUrl(url)) {
    return false;
  }
  const std::string_view path = url.path();

  return path == "/main.html" || path == "/newtab.html" ||
         path == "/aux-app.html";
}

// The Library owns its chat list, drafts, individual chats and project pages.
inline bool IsAuxLibraryPage(const GURL& url) {
  if (!IsAuxChatPage(url))
    return false;
  std::string_view route = url.ref();
  route = route.substr(0, route.find('?'));
  if (!route.starts_with("/u/"))
    return false;
  route.remove_prefix(3);
  const size_t account_end = route.find('/');
  if (account_end == std::string_view::npos || account_end == 0 ||
      route.substr(0, account_end).find_first_not_of("0123456789") !=
          std::string_view::npos)
    return false;
  route.remove_prefix(account_end + 1);
  return route == "tasks" || route.starts_with("tasks/") ||
         route == "projects" || route.starts_with("projects/");
}

inline constexpr char kAuxLibraryTabQuery[] = "aux-placement=tabs";

inline bool HasAuxLibraryTabPlacement(const GURL& url) {
  return IsAuxLibraryPage(url) && url.query() == kAuxLibraryTabQuery;
}

inline GURL AuxLibraryTabURL(const GURL& url) {
  GURL::Replacements placement;
  placement.SetQueryStr(kAuxLibraryTabQuery);
  return url.ReplaceComponents(placement);
}

// Aux's own links: aux://chat/<id>, aux://project/<id> and
// aux://continue[?tool=<tool>&session=<id>&folder=<path>], each continue field
// optional, with an id of [A-Za-z0-9_-]{1,256} and a tool of [a-z0-9-]{0,32}
// (aux-links.ts parseAuxLink). The Agent's app page opens each one
// (aux-app.html#/link?to=<link>). A typed aux: becomes chrome: (url_fixer.cc),
// so the link is read after either scheme's "://".
inline std::optional<std::string> CanonicalAgentLink(const GURL& url) {
  static constexpr std::string_view kTool = "abcdefghijklmnopqrstuvwxyz0123456789-";
  static constexpr std::string_view kId =
      "abcdefghijklmnopqrstuvwxyz0123456789-ABCDEFGHIJKLMNOPQRSTUVWXYZ_";
  const auto is_id = [](std::string_view id) {
    return !id.empty() && id.size() <= 256 &&
           id.find_first_not_of(kId) == std::string_view::npos;
  };
  if (!url.is_valid() || url.has_ref() ||
      (!url.SchemeIs("aux") && !url.SchemeIs("chrome")))
    return std::nullopt;
  std::string_view rest = url.spec();
  rest.remove_prefix(url.scheme().size());
  if (!rest.starts_with("://")) return std::nullopt;
  rest.remove_prefix(3);
  for (std::string_view kind : {"chat/", "project/"}) {
    if (rest.starts_with(kind)) {
      return is_id(rest.substr(kind.size()))
                 ? std::make_optional("aux://" + std::string(rest))
                 : std::nullopt;
    }
  }
  if (rest.starts_with("continue/")) rest.remove_prefix(9);
  else if (rest.starts_with("continue")) rest.remove_prefix(8);
  else return std::nullopt;
  if (!rest.empty() && !rest.starts_with('?')) return std::nullopt;
  if (rest.size() <= 1) return "aux://continue";
  rest.remove_prefix(1);
  std::optional<std::string_view> tool, session, folder;
  for (std::string_view field : base::SplitStringPiece(
           rest, "&", base::KEEP_WHITESPACE, base::SPLIT_WANT_ALL)) {
    const size_t equal = field.find('=');
    if (equal == std::string_view::npos) return std::nullopt;
    const std::string_view key = field.substr(0, equal);
    auto* slot = key == "tool"      ? &tool
                 : key == "session" ? &session
                 : key == "folder"  ? &folder
                                    : nullptr;
    if (!slot || *slot) return std::nullopt;
    *slot = field.substr(equal + 1);
  }
  if ((session && !is_id(*session)) ||
      (tool && (tool->size() > 32 ||
                tool->find_first_not_of(kTool) != std::string_view::npos)))
    return std::nullopt;
  return "aux://continue?" + std::string(rest);
}

// The Agent's app page that opens `url` when it is one of Aux's own links, or
// an empty GURL.
inline GURL AgentLinkPage(const GURL& url) {
  const std::optional<std::string> link = CanonicalAgentLink(url);
  return link ? GURL(std::string("chrome-extension://") + kAgentExtensionId +
                     "/aux-app.html#/link?to=" +
                     base::EscapeQueryParamValue(*link, /*use_plus=*/false))
              : GURL();
}
}  // namespace aux

#endif  // CHROME_BROWSER_AUX_AGENT_EXTENSION_PAGES_H_
