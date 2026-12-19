// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include <string>

#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/ui/tabs/aux_chat_tab_association.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {
GURL Page(const std::string& path) {
  return GURL("chrome-extension://" + std::string(kAgentExtensionId) + path);
}

// cutover.md 8: a chat committed at aux-app.html is found and owned like one at
// main.html.
TEST(AuxChatUrlTest, AppPageChatIsFound) {
  EXPECT_EQ(ChatIdFromURL(Page("/aux-app.html#/u/0/tasks/abc/"), 0), "abc");
  EXPECT_EQ(ChatIdFromURL(Page("/main.html#/u/0/tasks/abc"), 0), "abc");
  EXPECT_EQ(ChatIdFromURL(Page("/newtab.html#/u/2/tasks/abc?x=1"), 2), "abc");
}

TEST(AuxChatUrlTest, NoChatOnNewOrOtherPages) {
  EXPECT_EQ(ChatIdFromURL(Page("/aux-app.html#/u/0/tasks/new"), 0), std::nullopt);
  EXPECT_EQ(ChatIdFromURL(Page("/aux-settings.html#/u/0/tasks/abc"), 0), std::nullopt);
  EXPECT_EQ(ChatIdFromURL(Page("/aux-chat.html#/u/0/tasks/abc"), 0), std::nullopt);
  EXPECT_EQ(ChatIdFromURL(Page("/aux-app.html#/u/1/tasks/abc"), 0), std::nullopt);
  EXPECT_EQ(ChatIdFromURL(GURL("chrome-extension://abcdefghijklmnopabcdefghijklmnop/aux-app.html#/u/0/tasks/abc"), 0), std::nullopt);
}

TEST(AuxChatUrlTest, LibraryPagesNeedExplicitTabPlacement) {
  for (const char* path : {
           "/main.html#/u/0/tasks?view=list",
           "/main.html#/u/0/tasks/new",
           "/newtab.html#/u/2/tasks/abc?x=1",
           "/aux-app.html#/u/2/projects/atlas",
       }) {
    const GURL url = Page(path);
    EXPECT_TRUE(IsAuxLibraryPage(url)) << path;
    EXPECT_FALSE(HasAuxLibraryTabPlacement(url)) << path;
    const GURL explicitly_placed = AuxLibraryTabURL(url);
    EXPECT_TRUE(HasAuxLibraryTabPlacement(explicitly_placed)) << path;
    EXPECT_EQ(explicitly_placed.ref(), url.ref());
  }
  EXPECT_FALSE(IsAuxLibraryPage(Page("/newtab.html")));
  EXPECT_FALSE(IsAuxLibraryPage(Page("/main.html#/u/0/settings/projects")));
  EXPECT_FALSE(IsAuxLibraryPage(Page("/main.html#/u/0/tasksmith")));
  EXPECT_FALSE(IsAuxLibraryPage(Page("/main.html#/u/noaccount/tasks")));
  EXPECT_FALSE(HasAuxLibraryTabPlacement(
      Page("/main.html#/u/0/tasks/abc?aux-placement=tabs")));
}

// Aux's own links open the app page with the whole link, and nothing else does.
TEST(AuxChatUrlTest, AgentLinksOpenTheAppPage) {
  EXPECT_EQ(AgentLinkPage(GURL("aux://chat/abc_D-9")),
            Page("/aux-app.html#/link?to=aux%3A%2F%2Fchat%2Fabc_D-9"));
  EXPECT_EQ(AgentLinkPage(GURL("chrome://project/atlas")),
            Page("/aux-app.html#/link?to=aux%3A%2F%2Fproject%2Fatlas"));
  EXPECT_EQ(AgentLinkPage(GURL("aux://continue/?tool=claude-code&session=s1&folder=%2Fa%20b")),
            Page("/aux-app.html#/link?to=aux%3A%2F%2Fcontinue%3Ftool%3Dclaude-code"
                 "%26session%3Ds1%26folder%3D%252Fa%2520b"));
  EXPECT_EQ(CanonicalAgentLink(GURL("chrome://continue?session=s1&tool=")),
            "aux://continue?session=s1&tool=");
  EXPECT_EQ(CanonicalAgentLink(GURL("aux://continue/?folder=")), "aux://continue?folder=");
  for (const char* bare : {"aux://continue", "aux://continue/", "chrome://continue/?"})
    EXPECT_EQ(CanonicalAgentLink(GURL(bare)), "aux://continue") << bare;
  for (const char* link : {
           "aux://chat/", "aux://chat/abc/", "aux://chat/abc?x=1", "aux://chat/abc#x",
           "aux://chat/a.b", "aux://chats/abc", "aux://settings/chat/abc",
           "aux://open?url=https%3A%2F%2Fexample.com", "https://chat/abc",
           "aux://continue?session=s1&session=s2", "aux://continue?tool=Claude",
           "aux://continue?x=1", "aux://continue?session=a.b", "aux://continue?session=s1&",
           "aux://continue?tool", "aux://continue/x", "aux://continues", "aux://continue#x",
       }) {
    EXPECT_FALSE(AgentLinkPage(GURL(link)).is_valid()) << link;
  }
  EXPECT_FALSE(AgentLinkPage(GURL("aux://chat/" + std::string(257, 'a'))).is_valid());
}

TEST(AuxChatUrlTest, ChatUrlStaysOnMainPage) {
  EXPECT_EQ(ChatURL(0, "abc"), Page("/main.html#/u/0/tasks/abc"));
}
}  // namespace
}  // namespace aux
