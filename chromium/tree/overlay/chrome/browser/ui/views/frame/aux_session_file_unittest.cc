// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_session_file.h"

#include <sys/stat.h>

#include <string>

#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {

SessionFileTool Sniff(const char* name, const std::string& head, bool whole = true) {
  return SniffSessionFile(base::FilePath(name), head, whole);
}

// Claude Code's records as it writes them today: queue and attachment records
// around the first prompt, each with the session's ID.
constexpr char kClaude[] =
    R"({"type":"queue-operation","operation":"enqueue","sessionId":"0f6a"})" "\n"
    R"({"type":"queue-operation","operation":"dequeue","sessionId":"0f6a"})" "\n"
    R"({"parentUuid":null,"cwd":"/code/atlas","sessionId":"0f6a","type":"user","message":{"role":"user","content":"Fix the parser"}})" "\n"
    R"({"type":"attachment","sessionId":"0f6a"})" "\n";

constexpr char kCodex[] =
    R"({"timestamp":"2026-12-01T10:00:00Z","type":"session_meta","payload":{"id":"019a","cwd":"/code/atlas"}})" "\n"
    R"({"timestamp":"2026-12-01T10:00:01Z","type":"response_item","payload":{"type":"message"}})" "\n";

constexpr char kOpenCode[] = R"({
  "info": {"id": "ses_1", "title": "Fix the parser", "directory": "/code/atlas"},
  "messages": [{"info": {"id": "msg_1"}, "parts": []}]
})";

TEST(AuxSessionFileTest, NamesTheDaemonReads) {
  for (const char* name : {"a.jsonl", "/x/rollout-1.JSONL", "export.json", "E.Json"})
    EXPECT_TRUE(IsSessionFileName(base::FilePath(name))) << name;
  for (const char* name : {"rollout.jsonl.zst", "notes.md", "jsonl", "a.jsonl.txt", "/x/y"})
    EXPECT_FALSE(IsSessionFileName(base::FilePath(name))) << name;
}

TEST(AuxSessionFileTest, ClaudeCodeTranscript) {
  EXPECT_EQ(Sniff("0f6a.jsonl", kClaude), SessionFileTool::kClaudeCode);
  // An assistant record says it too, and a carriage return ends a line.
  EXPECT_EQ(Sniff("a.jsonl", "{\"type\":\"assistant\",\"sessionId\":\"s\"}\r\n"),
            SessionFileTool::kClaudeCode);
  // The ID must be a string, and the record a prompt or a reply.
  EXPECT_EQ(Sniff("a.jsonl", R"({"type":"user","sessionId":7})"), SessionFileTool::kNone);
  EXPECT_EQ(Sniff("a.jsonl", R"({"type":"summary","sessionId":"s"})"), SessionFileTool::kNone);
}

TEST(AuxSessionFileTest, CodexRollout) {
  EXPECT_EQ(Sniff("rollout-2026-12-01.jsonl", kCodex), SessionFileTool::kCodex);
  // The first session_meta decides, as the daemon's find() does: one without
  // an ID isn't a rollout, whatever a later one says.
  EXPECT_EQ(Sniff("r.jsonl", std::string(R"({"type":"session_meta","payload":{"id":""}})") + "\n" + kCodex),
            SessionFileTool::kNone);
  // Codex is looked for before Claude Code.
  EXPECT_EQ(Sniff("r.jsonl", std::string(kClaude) + kCodex), SessionFileTool::kCodex);
}

TEST(AuxSessionFileTest, OpenCodeExport) {
  EXPECT_EQ(Sniff("export.json", kOpenCode), SessionFileTool::kOpenCode);
  // Read whole, the keys may come in any order.
  EXPECT_EQ(Sniff("export.json", R"({"messages":[],"info":{"id":"ses_1"}})"),
            SessionFileTool::kOpenCode);
  EXPECT_EQ(Sniff("export.json", R"({"info":{"id":"ses_1"},"messages":{}})"), SessionFileTool::kNone);
  EXPECT_EQ(Sniff("export.json", R"({"info":{},"messages":[]})"), SessionFileTool::kNone);
  EXPECT_EQ(Sniff("package.json", R"({"name":"atlas","version":"1.0.0"})"), SessionFileTool::kNone);
  // The daemon reads `.json` as written: `.JSON` would be read as JSON lines.
  EXPECT_EQ(Sniff("export.JSON", kOpenCode), SessionFileTool::kNone);
}

TEST(AuxSessionFileTest, OpenCodeExportTooLargeToReadWhole) {
  const std::string head = std::string(kOpenCode).substr(0, std::string(kOpenCode).find("\"parts\""));
  EXPECT_EQ(Sniff("export.json", head, /*whole=*/false), SessionFileTool::kOpenCode);
  // Escaped quotes and braces inside the info's strings.
  EXPECT_EQ(Sniff("export.json", R"({"info":{"id":"ses_1","title":"say \"}{\" twice"},"messages":[{"in)", false),
            SessionFileTool::kOpenCode);
  // Cut before the messages begin, with them first, or with no ID: not told.
  EXPECT_EQ(Sniff("export.json", R"({"info":{"id":"ses_1"},"mess)", false), SessionFileTool::kNone);
  EXPECT_EQ(Sniff("export.json", R"({"messages":[{"info":{"id":"m"}},)", false), SessionFileTool::kNone);
  EXPECT_EQ(Sniff("export.json", R"({"info":{"title":"x"},"messages":[)", false), SessionFileTool::kNone);
  EXPECT_EQ(Sniff("export.json", R"({"info":{"id":"ses_1")", false), SessionFileTool::kNone);
}

TEST(AuxSessionFileTest, LinesCutOffOrBeyondTheFirstForty) {
  // A head that ends inside the prompt's record can't say: the record isn't read.
  const std::string claude(kClaude);
  const size_t prompt = claude.find("\"message\"");
  EXPECT_EQ(Sniff("a.jsonl", claude.substr(0, prompt), /*whole=*/false), SessionFileTool::kNone);
  EXPECT_EQ(Sniff("a.jsonl", claude, /*whole=*/false), SessionFileTool::kClaudeCode);
  // A last line without its newline counts when the file was read whole.
  EXPECT_EQ(Sniff("a.jsonl", R"({"type":"user","sessionId":"s"})", /*whole=*/true),
            SessionFileTool::kClaudeCode);
  EXPECT_EQ(Sniff("a.jsonl", R"({"type":"user","sessionId":"s"})", /*whole=*/false),
            SessionFileTool::kNone);
  // Blank and unreadable lines don't count toward the forty records: here the
  // prompt is the fortieth record, and one more record pushes it out.
  std::string padded;
  for (int i = 0; i < 37; ++i) padded += "{\"type\":\"summary\"}\n\nnot json\n";
  EXPECT_EQ(Sniff("a.jsonl", padded + kClaude), SessionFileTool::kClaudeCode);
  EXPECT_EQ(Sniff("a.jsonl", padded + "{}\n" + kClaude), SessionFileTool::kNone);
}

TEST(AuxSessionFileTest, OtherFiles) {
  EXPECT_EQ(Sniff("a.jsonl", ""), SessionFileTool::kNone);
  EXPECT_EQ(Sniff("a.jsonl", "[1,2]\n\"text\"\n{\"type\":7}\n"), SessionFileTool::kNone);
  EXPECT_EQ(Sniff("log.jsonl", R"({"level":"info","msg":"started"})" "\n"), SessionFileTool::kNone);
  // An export's shape, but named as JSON lines: the daemon wouldn't read it so.
  EXPECT_EQ(Sniff("export.jsonl", kOpenCode), SessionFileTool::kNone);
  EXPECT_EQ(Sniff("export.json", "{", /*whole=*/false), SessionFileTool::kNone);
  EXPECT_EQ(Sniff("export.json", "", /*whole=*/false), SessionFileTool::kNone);
}

TEST(AuxSessionFileTest, ReadsOnlyRegularFiles) {
  base::ScopedTempDir dir;
  ASSERT_TRUE(dir.CreateUniqueTempDir());
  const base::FilePath transcript = dir.GetPath().Append("a.jsonl");
  ASSERT_TRUE(base::WriteFile(transcript, kClaude));
  const auto head = ReadSessionFileHead(transcript);
  ASSERT_TRUE(head);
  EXPECT_EQ(head->bytes, kClaude);
  EXPECT_TRUE(head->whole);

  // Larger than the head: its first bytes, not whole.
  const base::FilePath large = dir.GetPath().Append("large.jsonl");
  ASSERT_TRUE(base::WriteFile(large, std::string(kSessionFileHeadBytes + 1, 'x')));
  const auto cut = ReadSessionFileHead(large);
  ASSERT_TRUE(cut);
  EXPECT_EQ(cut->bytes.size(), kSessionFileHeadBytes);
  EXPECT_FALSE(cut->whole);

  // A named pipe with no writer is refused at once rather than waited on.
  const base::FilePath fifo = dir.GetPath().Append("x.jsonl");
  ASSERT_EQ(mkfifo(fifo.value().c_str(), 0600), 0);
  EXPECT_FALSE(ReadSessionFileHead(fifo));
  const base::FilePath folder = dir.GetPath().Append("folder.jsonl");
  ASSERT_TRUE(base::CreateDirectory(folder));
  EXPECT_FALSE(ReadSessionFileHead(folder));
  EXPECT_FALSE(ReadSessionFileHead(dir.GetPath().Append("missing.jsonl")));
}

}  // namespace
}  // namespace aux
