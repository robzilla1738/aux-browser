// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
// aux exec reported only "agent-request-failed" and the procedure: nothing said
// whether the daemon refused it or why (F14, build 489).

#include "chrome/browser/ui/views/frame/aux_daemon_rpc_reply.h"

#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {

TEST(AuxDaemonRpcReply, ReturnsResultData) {
  const auto reply = ParseDaemonRpcReply(R"({"result":{"data":{"id":"s1"}}})", 200);
  ASSERT_TRUE(reply.has_value());
  EXPECT_EQ(*reply->GetDict().FindString("id"), "s1");
}

TEST(AuxDaemonRpcReply, NamesTheDaemonsTrpcError) {
  const auto reply = ParseDaemonRpcReply(
      R"({"error":{"message":"Unknown provider auxbench-gateway","code":-32600,)"
      R"("data":{"code":"BAD_REQUEST","httpStatus":400}}})",
      400);
  ASSERT_FALSE(reply.has_value());
  EXPECT_EQ(reply.error(), "HTTP 400 BAD_REQUEST: Unknown provider auxbench-gateway");
}

TEST(AuxDaemonRpcReply, NamesTheStatusWhenTheBodyIsNotTrpc) {
  EXPECT_EQ(ParseDaemonRpcReply("Bad Gateway", 502).error(), "HTTP 502");
  EXPECT_EQ(ParseDaemonRpcReply(std::nullopt, -2).error(), "no response (status -2)");
  EXPECT_EQ(ParseDaemonRpcReply(R"({"result":{}})", 200).error(),
            "HTTP 200 without result data");
}

}  // namespace
}  // namespace aux
