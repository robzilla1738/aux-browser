// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_dropped_session_store.h"

#include <string>
#include <vector>

#include "base/files/file_path.h"
#include "base/strings/string_util.h"
#include "base/supports_user_data.h"
#include "base/time/time.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {

using Files = std::vector<base::FilePath>;

Files Drop() {
  return {base::FilePath("/Users/fixture/.claude/projects/-code-atlas/0f6a.jsonl"),
          base::FilePath("/Users/fixture/.codex/sessions/rollout-1.jsonl")};
}

// A profile, as far as the store sees one.
class FakeProfile final : public base::SupportsUserData {};

TEST(AuxDroppedSessionStoreTest, TakenOnceByItsToken) {
  DroppedSessionStore store;
  const base::TimeTicks now = base::TimeTicks::Now();
  const std::string token = store.Keep(Drop(), now);
  EXPECT_EQ(token.size(), 32u);
  EXPECT_EQ(token.find_first_not_of("0123456789ABCDEF"), std::string::npos);
  EXPECT_EQ(store.Take(token, now + base::Seconds(2)), Drop());
  // Spent: the same token again yields nothing.
  EXPECT_TRUE(store.Take(token, now + base::Seconds(3)).empty());
}

TEST(AuxDroppedSessionStoreTest, UnknownTokensYieldNothing) {
  DroppedSessionStore store;
  const base::TimeTicks now = base::TimeTicks::Now();
  const std::string token = store.Keep(Drop(), now);
  EXPECT_TRUE(store.Take("", now).empty());
  EXPECT_TRUE(store.Take("00000000000000000000000000000000", now).empty());
  EXPECT_TRUE(store.Take(token.substr(0, 31), now).empty());
  if (const std::string lower = base::ToLowerASCII(token); lower != token)
    EXPECT_TRUE(store.Take(lower, now).empty());
  // Wrong guesses spend nothing.
  EXPECT_EQ(store.Take(token, now), Drop());
}

TEST(AuxDroppedSessionStoreTest, ExpiredTokensYieldNothing) {
  DroppedSessionStore store;
  const base::TimeTicks now = base::TimeTicks::Now();
  const std::string late = store.Keep(Drop(), now);
  const std::string just = store.Keep(Drop(), now);
  EXPECT_EQ(store.Take(just, now + kDroppedSessionsLifetime - base::Milliseconds(1)), Drop());
  EXPECT_TRUE(store.Take(late, now + kDroppedSessionsLifetime).empty());
  // An expired drop is forgotten, not kept for later.
  EXPECT_TRUE(store.Take(late, now).empty());
}

TEST(AuxDroppedSessionStoreTest, EachDropHasItsOwnToken) {
  DroppedSessionStore store;
  const base::TimeTicks now = base::TimeTicks::Now();
  const Files other = {base::FilePath("/tmp/s.json")};
  const std::string first = store.Keep(Drop(), now);
  const std::string second = store.Keep(other, now);
  EXPECT_NE(first, second);
  EXPECT_EQ(store.Take(second, now), other);
  EXPECT_EQ(store.Take(first, now), Drop());
}

TEST(AuxDroppedSessionStoreTest, PerProfile) {
  FakeProfile profile, other_profile;
  const std::string token = KeepDroppedSessions(profile, Drop());
  EXPECT_TRUE(TakeDroppedSessions(other_profile, token).empty());
  EXPECT_EQ(TakeDroppedSessions(profile, token), Drop());
  EXPECT_TRUE(TakeDroppedSessions(profile, token).empty());
}

}  // namespace
}  // namespace aux
