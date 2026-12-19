// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_session_file.h"

#include <fcntl.h>
#include <sys/stat.h>

#include <algorithm>
#include <cmath>
#include <optional>
#include <string>

#include "base/containers/span.h"
#include "base/files/file.h"
#include "base/files/file_path.h"
#include "base/files/scoped_file.h"
#include "base/posix/eintr_wrapper.h"
#include "base/json/json_reader.h"
#include "base/strings/string_util.h"
#include "base/values.h"

namespace aux {
namespace {

// The records the daemon reads to tell a JSON lines file (`heads(file, 40)`).
constexpr int kHeadRecords = 40;

// JavaScript's truthiness, which the daemon's checks use.
bool Truthy(const base::Value* value) {
  if (!value) return false;
  switch (value->type()) {
    case base::Value::Type::NONE: return false;
    case base::Value::Type::BOOLEAN: return value->GetBool();
    case base::Value::Type::INTEGER: return value->GetInt() != 0;
    case base::Value::Type::DOUBLE:
      return value->GetDouble() != 0 && !std::isnan(value->GetDouble());
    case base::Value::Type::STRING: return !value->GetString().empty();
    default: return true;
  }
}

bool IsOpenCodeExport(const base::DictValue& exported) {
  const base::DictValue* info = exported.FindDict("info");
  return info && Truthy(info->Find("id")) && exported.FindList("messages");
}

void SkipSpace(std::string_view text, size_t& at) {
  while (at < text.size() && base::IsAsciiWhitespace(text[at])) ++at;
}

// Where the string or bracketed value starting at `text[at]` ends, its
// strings' escapes skipped; npos when it runs past `text`.
size_t ValueEnd(std::string_view text, size_t at) {
  int depth = 0;
  bool in_string = false;
  for (size_t i = at; i < text.size(); ++i) {
    const char c = text[i];
    if (in_string) {
      if (c == '\\') {
        ++i;
      } else if (c == '"') {
        in_string = false;
        if (depth == 0) return i + 1;
      }
    } else if (c == '"') {
      in_string = true;
    } else if (c == '{' || c == '[') {
      ++depth;
    } else if ((c == '}' || c == ']') && --depth == 0) {
      return i + 1;
    }
  }
  return std::string_view::npos;
}

// Reads the object key `name` and its colon at `at`, moving past them; false
// when another key, or anything else, is there.
bool TakeKey(std::string_view text, size_t& at, std::string_view name) {
  SkipSpace(text, at);
  if (at >= text.size() || text[at] != '"') return false;
  const size_t end = ValueEnd(text, at);
  if (end == std::string_view::npos ||
      text.substr(at + 1, end - at - 2) != name) return false;
  at = end;
  SkipSpace(text, at);
  if (at >= text.size() || text[at] != ':') return false;
  ++at;
  SkipSpace(text, at);
  return true;
}

// An export too large to read whole, from its first record: `opencode export`
// writes `{"info": {...}, "messages": [` before the messages themselves.
bool IsOpenCodeExportHead(std::string_view head) {
  size_t at = 0;
  SkipSpace(head, at);
  if (at >= head.size() || head[at] != '{') return false;
  ++at;
  if (!TakeKey(head, at, "info") || at >= head.size() || head[at] != '{')
    return false;
  const size_t end = ValueEnd(head, at);
  if (end == std::string_view::npos) return false;
  const auto info = base::JSONReader::ReadDict(head.substr(at, end - at),
                                               base::JSON_PARSE_RFC);
  if (!info || !Truthy(info->Find("id"))) return false;
  at = end;
  SkipSpace(head, at);
  if (at >= head.size() || head[at] != ',') return false;
  ++at;
  return TakeKey(head, at, "messages") && at < head.size() && head[at] == '[';
}

SessionFileTool SniffLines(std::string_view head, bool whole) {
  // The first `session_meta` record decides Codex, as the daemon's `find`
  // does; Claude Code is looked for only when there is none.
  bool meta_seen = false, claude = false;
  for (int records = 0; !head.empty() && records < kHeadRecords;) {
    const size_t end = head.find('\n');
    if (end == std::string_view::npos && !whole) break;
    std::string_view line = head.substr(0, end);
    head = end == std::string_view::npos ? std::string_view() : head.substr(end + 1);
    line = base::TrimWhitespaceASCII(line, base::TRIM_ALL);
    if (line.empty()) continue;
    const std::optional<base::Value> record =
        base::JSONReader::Read(line, base::JSON_PARSE_RFC);
    if (!record) continue;
    ++records;
    const base::DictValue* dict = record->GetIfDict();
    const std::string* type = dict ? dict->FindString("type") : nullptr;
    if (!type) continue;
    if (*type == "session_meta" && !meta_seen) {
      meta_seen = true;
      const base::DictValue* payload = dict->FindDict("payload");
      if (payload && Truthy(payload->Find("id"))) return SessionFileTool::kCodex;
    } else if ((*type == "user" || *type == "assistant") && dict->FindString("sessionId")) {
      claude = true;
    }
  }
  return claude ? SessionFileTool::kClaudeCode : SessionFileTool::kNone;
}

}  // namespace

std::optional<SessionFileHead> ReadSessionFileHead(const base::FilePath& file) {
  base::ScopedFD fd(HANDLE_EINTR(open(file.value().c_str(), O_RDONLY | O_NONBLOCK | O_CLOEXEC)));
  struct stat info;
  if (!fd.is_valid() || fstat(fd.get(), &info) != 0 || !S_ISREG(info.st_mode))
    return std::nullopt;
  const uint64_t size = static_cast<uint64_t>(info.st_size);
  SessionFileHead head;
  head.bytes.resize(std::min<uint64_t>(size, kSessionFileHeadBytes));
  const std::optional<size_t> read =
      base::File(std::move(fd)).Read(0, base::as_writable_byte_span(head.bytes));
  if (!read) return std::nullopt;
  head.bytes.resize(*read);
  head.whole = *read == size;
  return head;
}

bool IsSessionFileName(const base::FilePath& file) {
  const base::FilePath::StringType extension = file.FinalExtension();
  return base::EqualsCaseInsensitiveASCII(extension, ".jsonl") ||
         base::EqualsCaseInsensitiveASCII(extension, ".json");
}

SessionFileTool SniffSessionFile(const base::FilePath& file,
                                 std::string_view head,
                                 bool whole) {
  // The daemon reads a file named `.json` as an export and anything else as
  // JSON lines, by the name as written.
  if (!file.value().ends_with(".json")) return SniffLines(head, whole);
  if (whole) {
    const auto exported = base::JSONReader::ReadDict(head, base::JSON_PARSE_RFC);
    return exported && IsOpenCodeExport(*exported) ? SessionFileTool::kOpenCode
                                                   : SessionFileTool::kNone;
  }
  return IsOpenCodeExportHead(head) ? SessionFileTool::kOpenCode
                                    : SessionFileTool::kNone;
}

}  // namespace aux
