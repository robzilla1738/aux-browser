// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_app_name.h"

#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {

TEST(AuxAppNameTest, NameFromTheHost) {
  EXPECT_EQ(u"Nova", SuggestAppName(u"Nova — Your next idea, shipped.",
                                    "nova.supercodeai.tech"));
  EXPECT_EQ(u"Gmail",
            SuggestAppName(u"Inbox (3) - alex@example.test - Gmail", "mail.google.com"));
  EXPECT_EQ(u"GitHub",
            SuggestAppName(u"GitHub - anthropics/claude-code: Claude Code", "github.com"));
  EXPECT_EQ(u"Slack", SuggestAppName(u"general | Acme | Slack", "app.slack.com"));
  EXPECT_EQ(u"Next.js", SuggestAppName(u"Docs | Next.js", "nextjs.org"));
}

TEST(AuxAppNameTest, FirstPartWhenNoneNamesTheSite) {
  EXPECT_EQ(u"Home", SuggestAppName(u"Home · Dashboard", "example.com"));
  EXPECT_EQ(u"Your next idea", SuggestAppName(u"Your next idea", "example.com"));
}

TEST(AuxAppNameTest, CountsAreLeftOff) {
  EXPECT_EQ(u"Messenger", SuggestAppName(u"(12) Messenger", "messenger.com"));
  EXPECT_EQ(u"Inbox", SuggestAppName(u"Inbox (4)", "example.com"));
}

TEST(AuxAppNameTest, HostWhenThereIsNoTitle) {
  EXPECT_EQ(u"example.com", SuggestAppName(u"  ", "www.example.com"));
  EXPECT_EQ(u"app.example.com", SuggestAppName(u"", "app.example.com"));
}

TEST(AuxAppNameTest, HyphenatedNamesStayWhole) {
  EXPECT_EQ(u"Coca-Cola", SuggestAppName(u"Coca-Cola", "coca-cola.com"));
}

}  // namespace
}  // namespace aux
