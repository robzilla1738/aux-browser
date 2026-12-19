// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// Unit tests for local AI tool controller detection, CLI wire env allowlist,
// and --client / open query argument parsing.
#include "chrome/browser/aux/cli/AuxCliOpenArguments.h"
#include "chrome/browser/aux/cli/AuxCliWire.h"

#include <string>
#include <utility>
#include <vector>

#include "testing/gtest/include/gtest/gtest.h"

namespace aux::cli {
namespace {

using EnvList = std::vector<std::pair<std::string, std::string>>;

TEST(AuxCliExtensionInstallTest, KeepsInstallSeparateFromReadOnlyAndOpen) {
  const std::string id = "abcdefghijklmnopabcdefghijklmnop";
  for (const auto& source : {id, "https://chromewebstore.google.com/detail/demo/" + id + "?hl=en"}) {
    const std::vector<std::string> args{"extension", "install", source, "--profile=My Group"};
    auto parsed = ParseExtensionInstall(args);
    ASSERT_TRUE(parsed);
    EXPECT_FALSE(parsed->unpacked);
    EXPECT_EQ(parsed->source, source);
    EXPECT_EQ(parsed->profile, "My Group");
    EXPECT_FALSE(ParseNativeReadOnlyQuery(args));
    EXPECT_EQ(ParseNativeOpenArguments(args).status, OpenParseStatus::unsupported);
  }
}

TEST(AuxCliExtensionInstallTest, UnpackedArgvRoundTripsThroughWire) {
  Arguments input;
  input.argv = {"extensions", "install", "--profile=Default", "--unpacked", "--", "/path/with spaces"};
  std::vector<uint8_t> encoded;
  ASSERT_TRUE(Encode(input, &encoded));
  Arguments decoded;
  ASSERT_TRUE(Decode(encoded, &decoded));
  auto parsed = ParseExtensionInstall(decoded.argv);
  ASSERT_TRUE(parsed);
  EXPECT_TRUE(parsed->unpacked);
  EXPECT_EQ(parsed->source, "/path/with spaces");
  EXPECT_EQ(parsed->profile, "Default");
  EXPECT_FALSE(ParseNativeReadOnlyQuery(decoded.argv));
}

TEST(AuxCliExtensionInstallTest, RejectsMalformedSourcesAndOptions) {
  const std::vector<std::vector<std::string>> invalid{
      {"extensions"}, {"extensions", "install"}, {"extensions", "remove", "test"},
      {"extensions", "install", "one", "two"}, {"extensions", "install", "--silent", "."},
      {"extension", "install", ".", "--profile", "a/b"},
      {"extension", "install", ".", "--profile=One", "--profile", "Two"},
      {"extension", "install", std::string("a\0b", 3)}};
  for (const auto& args : invalid) {
    std::string problem;
    EXPECT_FALSE(ParseExtensionInstall(args, &problem));
    EXPECT_FALSE(problem.empty());
  }
}

TEST(AuxCliToolFolderTest, ToolEnvironmentAllowlistMatchesDaemonAndExcludesSecrets) {
  const char* const kToolVars[] = {
      "AUX_CLIENT_NAME", "AUX_TOOL_NAME",
      "GROK_BUILD", "GROK_CLI",
      "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT",
      "CODEX_THREAD_ID", "CODEX_CI", "CODEX_SANDBOX",
      "CURSOR_AGENT", "CURSOR_TRACE_ID",
      "ANTIGRAVITY_AGENT", "AGY_SESSION_ID",
      "OPENCODE", "OPENCODE_CLIENT",
      "GEMINI_CLI",
      "DROID_CLI", "FACTORY_DROID",
      "MUSE_CODE",
      "PI_CODING_AGENT",
      "WINDSURF_SESSION",
      "AIDER_SESSION",
  };
  Arguments input;
  input.argv = {"open", "https://example.com"};
  for (const char* name : kToolVars) {
    EXPECT_TRUE(IsCliToolEnvironmentName(name)) << name;
    EXPECT_TRUE(IsCliEnvironmentName(name)) << name;
    input.environment.emplace_back(name, "1");
  }
  std::vector<uint8_t> encoded;
  ASSERT_TRUE(Encode(input, &encoded));
  Arguments decoded;
  ASSERT_TRUE(Decode(encoded, &decoded));
  EXPECT_EQ(decoded.argv, input.argv);
  EXPECT_EQ(decoded.environment, input.environment);

  // Credentials, paths, and loader variables must never pass the tool-env filter.
  for (const char* blocked : {"AUX_API_TOKEN", "DAEMON_AUTH_JWT", "PATH",
                              "HOME", "DYLD_INSERT_LIBRARIES"}) {
    EXPECT_FALSE(IsCliToolEnvironmentName(blocked)) << blocked;
  }
  EXPECT_FALSE(IsCliEnvironmentName("DYLD_INSERT_LIBRARIES"));
}

TEST(AuxCliToolFolderTest, DetectsControllerWithExpectedPriorityAndSanitization) {
  const EnvList markers{
      {"AUX_CLIENT_NAME", "Custom Client"},
      {"AUX_TOOL_NAME", "Fallback Tool"},
      {"GROK_BUILD", "1"},
      {"CLAUDECODE", "1"},
  };
  EXPECT_EQ(DetectCliToolController("  Explicit Tool\t", markers), "Explicit Tool");
  EXPECT_EQ(DetectCliToolController("", markers), "Custom Client");
  EXPECT_EQ(DetectCliToolController("", EnvList{{"AUX_TOOL_NAME", "Tool Name"}, {"GROK_BUILD", "1"}}),
            "Tool Name");

  EXPECT_EQ(DetectCliToolController("", EnvList{{"GROK_BUILD", "1"}}), "Grok Build");
  EXPECT_EQ(DetectCliToolController("", EnvList{{"CLAUDECODE", "1"}}), "Claude Code");
  EXPECT_EQ(DetectCliToolController("", EnvList{{"CODEX_THREAD_ID", "thr_123"}}), "Codex");
  EXPECT_EQ(DetectCliToolController("", EnvList{{"CURSOR_AGENT", "1"}}), "Cursor");
  EXPECT_EQ(DetectCliToolController("", EnvList{{"ANTIGRAVITY_AGENT", "1"}}), "Antigravity");
  EXPECT_EQ(DetectCliToolController("", EnvList{{"OPENCODE", "1"}}), "OpenCode");
  EXPECT_EQ(DetectCliToolController("", EnvList{{"GEMINI_CLI", "1"}}), "Gemini CLI");

  // Falsy marker values are ignored so later markers or empty result apply.
  EXPECT_EQ(DetectCliToolController(
                "", EnvList{{"GROK_BUILD", "0"},
                            {"CLAUDECODE", "false"},
                            {"CODEX_CI", "  FALSE "},
                            {"CURSOR_AGENT", "1"}}),
            "Cursor");
  EXPECT_EQ(DetectCliToolController("", EnvList{{"GROK_BUILD", "0"}, {"CLAUDECODE", "false"}}),
            "");

  // Control characters stripped; >64 byte names truncated on UTF-8 boundary.
  EXPECT_EQ(DetectCliToolController("Grok\x01\x7f" "Build", {}), "GrokBuild");
  const std::string overlong(80, 'a');
  EXPECT_EQ(DetectCliToolController(overlong, {}).size(), 64u);
  const std::string multibyte = std::string(63, 'a') + "\xC3\xA9";
  EXPECT_EQ(DetectCliToolController(multibyte, {}), std::string(63, 'a'));
}

TEST(AuxCliToolFolderTest, ParsesClientFlagOnOpenAndReadOnlyOpenQuery) {
  std::string problem;
  const auto spaced = ParseNativeOpenArguments(
      std::vector<std::string>{"open", "--client", "  Grok Build  ", "https://example.com"},
      &problem);
  EXPECT_EQ(spaced.status, OpenParseStatus::accepted);
  EXPECT_EQ(spaced.client, "Grok Build");
  EXPECT_EQ(spaced.url, "https://example.com");

  const auto equals = ParseNativeOpenArguments(
      std::vector<std::string>{"open", "--profile=Work", "--client=claude-code", "https://example.com"},
      &problem);
  EXPECT_EQ(equals.status, OpenParseStatus::accepted);
  EXPECT_EQ(equals.profile, "Work");
  EXPECT_EQ(equals.client, "claude-code");

  // Duplicate, empty, control-char, or oversized --client values are refused.
  EXPECT_EQ(ParseNativeOpenArguments(
                std::vector<std::string>{"open", "--client", "A", "--client", "B", "https://example.com"})
                .status,
            OpenParseStatus::invalid);
  EXPECT_EQ(ParseNativeOpenArguments(
                std::vector<std::string>{"open", "--client=", "https://example.com"})
                .status,
            OpenParseStatus::invalid);
  EXPECT_EQ(ParseNativeOpenArguments(
                std::vector<std::string>{"open", "--client", "   ", "https://example.com"})
                .status,
            OpenParseStatus::invalid);
  EXPECT_EQ(ParseNativeOpenArguments(
                std::vector<std::string>{"open", "--client", std::string(65, 'x'), "https://example.com"})
                .status,
            OpenParseStatus::invalid);
  EXPECT_EQ(ParseNativeOpenArguments(
                std::vector<std::string>{"open", "--client", "bad\nname", "https://example.com"})
                .status,
            OpenParseStatus::invalid);

  // Read-only query parser accepts open with --client and rejects non-HTTP(S).
  const auto query = ParseNativeReadOnlyQuery(
      std::vector<std::string>{"open", "--client", "codex", "--", "https://example.com/path"});
  ASSERT_TRUE(query.has_value());
  EXPECT_EQ(query->kind, ReadOnlyQueryKind::open);
  EXPECT_EQ(query->destination.client, "codex");
  EXPECT_EQ(query->destination.url, "https://example.com/path");
  EXPECT_FALSE(WindowlessStatusBrowserState(*query, kNoVisibleNormalWindow, true));
  EXPECT_FALSE(ParseNativeReadOnlyQuery(
      std::vector<std::string>{"open", "--client", "codex", "file:///etc/passwd"}));
}

TEST(AuxCliToolFolderTest, ParsesClientFlagOnAskExecEvalAndOpenEnvelope) {
  const auto ask = ParseNativeAgentCommand(
      std::vector<std::string>{"ask", "--client", "claude-code", "--", "summarize this"});
  ASSERT_TRUE(ask.has_value());
  EXPECT_FALSE(ask->exec);
  EXPECT_FALSE(ask->evaluate);
  EXPECT_EQ(ask->client, "claude-code");
  EXPECT_EQ(ask->prompt, "summarize this");

  const auto exec = ParseNativeAgentCommand(
      std::vector<std::string>{"exec", "--client=grok-build", "--allow", "file:read", "check page"});
  ASSERT_TRUE(exec.has_value());
  EXPECT_TRUE(exec->exec);
  EXPECT_EQ(exec->client, "grok-build");

  const auto eval = ParseNativeAgentCommand(
      std::vector<std::string>{"eval", "--profile=Main", "--client", "codex", "--", "1 + 1"});
  ASSERT_TRUE(eval.has_value());
  EXPECT_TRUE(eval->evaluate);
  EXPECT_EQ(eval->profile, "Main");
  EXPECT_EQ(eval->client, "codex");
  EXPECT_EQ(eval->prompt, "1 + 1");

  // Duplicate/invalid --client rejected; eval still rejects --allow/--model.
  EXPECT_FALSE(ParseNativeAgentCommand(
      std::vector<std::string>{"eval", "--client", "a", "--client=b", "1"}));
  EXPECT_FALSE(ParseNativeAgentCommand(
      std::vector<std::string>{"eval", "--client", "", "1"}));
  EXPECT_FALSE(ParseNativeAgentCommand(
      std::vector<std::string>{"eval", "--allow", "file:read", "1"}));

  // Open envelope round-trips optional client cleanly.
  OpenArguments open_args;
  open_args.status = OpenParseStatus::accepted;
  open_args.url = "https://example.com/app";
  open_args.profile = "Default";
  open_args.client = "Grok Build";
  const auto encoded = EncodeNativeOpenEnvelope(open_args);
  ASSERT_TRUE(encoded.has_value());
  const auto decoded = ParseNativeOpenEnvelope(*encoded);
  EXPECT_EQ(decoded.status, OpenParseStatus::accepted);
  EXPECT_EQ(decoded.url, open_args.url);
  EXPECT_EQ(decoded.profile, open_args.profile);
  EXPECT_EQ(decoded.client, "Grok Build");

  // Whitespace-only client refuses encoding so round-trip cannot fail.
  open_args.client = "   ";
  EXPECT_FALSE(EncodeNativeOpenEnvelope(open_args).has_value());

  // Tool-routed open falls back to ordinary open only when daemon/window is unavailable.
  EXPECT_TRUE(ShouldFallbackToolOpenError("agent-locked-or-unbound"));
  EXPECT_TRUE(ShouldFallbackToolOpenError("no-visible-window"));
  EXPECT_FALSE(ShouldFallbackToolOpenError("profile-missing-or-ambiguous"));
  EXPECT_FALSE(ShouldFallbackToolOpenError("open-failed"));
  EXPECT_FALSE(ShouldFallbackToolOpenError(""));
}

}  // namespace
}  // namespace aux::cli
