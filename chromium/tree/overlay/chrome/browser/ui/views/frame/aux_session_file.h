// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SESSION_FILE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SESSION_FILE_H_

#include <cstddef>
#include <optional>
#include <string>
#include <string_view>

namespace base {
class FilePath;
}

namespace aux {

// A session file another coding tool wrote, told apart the way Aux's daemon
// tells a dropped file apart before continuing it (apps/daemon/src/
// native-sessions/import-file.mjs `detectFile`):
// - `.json`: an `opencode export`, `{info: {id, …}, messages: [...]}`;
// - otherwise JSON lines, of which the first 40 records are read: a Codex
//   rollout has a `session_meta` record with a `payload.id`, a Claude Code
//   transcript a `user` or `assistant` record with a string `sessionId`.
enum class SessionFileTool { kNone, kClaudeCode, kCodex, kOpenCode };

// How much of a file is read to tell: a Claude Code transcript's first prompt
// can carry pasted images, so its first `user` record can run to megabytes.
inline constexpr size_t kSessionFileHeadBytes = 8 * 1024 * 1024;

// The first kSessionFileHeadBytes of a file, and whether that is all of it.
struct SessionFileHead {
  std::string bytes;
  bool whole = false;
};

// Reads `file`'s head, or nothing when it isn't a readable regular file: a
// folder, a device, or a FIFO named `x.jsonl`, which is opened without waiting
// for a writer and refused, so a drop never waits on it.
std::optional<SessionFileHead> ReadSessionFileHead(const base::FilePath& file);

// Whether `file` is named as a session the daemon reads and Aux's pages take
// when dropped (`isSessionFile`): `.jsonl` or `.json`, in any case. A
// compressed rollout (`.jsonl.zst`) can't be told from its first bytes.
bool IsSessionFileName(const base::FilePath& file);

// What `head`, the first bytes of `file` (all of it when `whole`), says wrote
// it. A JSON line cut off at the end of `head` is not read.
SessionFileTool SniffSessionFile(const base::FilePath& file,
                                 std::string_view head,
                                 bool whole);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SESSION_FILE_H_
