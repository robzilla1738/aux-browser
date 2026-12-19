// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_dropped_session.h"

#include <algorithm>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/files/file_path.h"
#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/supports_user_data.h"
#include "base/task/thread_pool.h"
#include "base/time/time.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "chrome/browser/ui/views/frame/aux_dropped_session_store.h"
#include "chrome/browser/ui/views/frame/aux_session_file.h"
#include "content/public/browser/page_navigator.h"
#include "content/public/browser/web_contents.h"
#include "content/public/common/drop_data.h"
#include "net/base/filename_util.h"
#include "ui/base/window_open_disposition.h"

namespace aux {
namespace {

constexpr char kDroppedSessionsKey[] = "aux-dropped-sessions";

// How long after a drop its files' openings are taken as the drop's: the
// renderer opens them as soon as the page's drop handlers have run, so this
// only keeps a page from having a file it was given continued much later.
constexpr base::TimeDelta kDropOpensWithin = base::Seconds(10);

// The sessions of the last drop on a page.
struct DroppedSessions final : base::SupportsUserData::Data {
  DroppedSessions(std::vector<base::FilePath> files, base::TimeTicks at)
      : files(std::move(files)), at(at) {}
  const std::vector<base::FilePath> files;
  const base::TimeTicks at;
  bool continued = false;
};

std::vector<base::FilePath> SessionsAmong(std::vector<base::FilePath> files) {
  std::vector<base::FilePath> sessions;
  for (base::FilePath& file : files) {
    const std::optional<SessionFileHead> head = ReadSessionFileHead(file);
    // Not a regular file, unreadable, or cut short while being read.
    if (!head || (!head->whole && head->bytes.size() < kSessionFileHeadBytes)) continue;
    if (SniffSessionFile(file, head->bytes, head->whole) != SessionFileTool::kNone)
      sessions.push_back(std::move(file));
  }
  return sessions;
}

void Remember(base::WeakPtr<content::WebContents> contents,
              base::TimeTicks at,
              base::OnceClosure proceed,
              std::vector<base::FilePath> sessions) {
  if (contents && !sessions.empty()) {
    contents->SetUserData(kDroppedSessionsKey,
                          std::make_unique<DroppedSessions>(std::move(sessions), at));
  }
  std::move(proceed).Run();
}

}  // namespace

void ReadDroppedSessions(content::WebContents& contents,
                         const content::DropData& drop,
                         base::OnceClosure proceed) {
  // A drop replaces what the one before it left.
  contents.RemoveUserData(kDroppedSessionsKey);
  std::vector<base::FilePath> files;
  if (!Profile::FromBrowserContext(contents.GetBrowserContext())->IsOffTheRecord()) {
    for (const auto& file : drop.filenames)
      if (IsSessionFileName(file.path)) files.push_back(file.path);
  }
  if (files.empty()) {
    std::move(proceed).Run();
    return;
  }
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE,
      {base::MayBlock(), base::TaskPriority::USER_BLOCKING,
       base::TaskShutdownBehavior::SKIP_ON_SHUTDOWN},
      base::BindOnce(&SessionsAmong, std::move(files)),
      base::BindOnce(&Remember, contents.GetWeakPtr(), base::TimeTicks::Now(),
                     std::move(proceed)));
}

bool ContinueDroppedSession(BrowserWindowInterface& browser,
                            content::WebContents* source,
                            const content::OpenURLParams& params) {
  if (!source || !params.is_renderer_initiated || !params.url.SchemeIsFile() ||
      (params.disposition != WindowOpenDisposition::kNewForegroundTab &&
       params.disposition != WindowOpenDisposition::kNewBackgroundTab)) {
    return false;
  }
  auto* dropped =
      static_cast<DroppedSessions*>(source->GetUserData(kDroppedSessionsKey));
  base::FilePath file;
  if (!dropped || !net::FileURLToFilePath(params.url, &file) ||
      !std::ranges::contains(dropped->files, file)) {
    return false;
  }
  if (base::TimeTicks::Now() - dropped->at > kDropOpensWithin) {
    source->RemoveUserData(kDroppedSessionsKey);
    return false;
  }
  if (dropped->continued) return true;
  if (!CanOpenNewChat(browser) || !browser.GetProfile()->IsRegularProfile())
    return false;
  dropped->continued = true;
  // The files stay in the browser; the Chats page takes them by the token.
  OpenDroppedSessions(browser,
                      KeepDroppedSessions(*browser.GetProfile(), dropped->files));
  return true;
}

}  // namespace aux
