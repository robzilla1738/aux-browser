// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DROPPED_SESSION_STORE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DROPPED_SESSION_STORE_H_

#include <functional>
#include <map>
#include <string>
#include <string_view>
#include <vector>

#include "base/files/file_path.h"
#include "base/supports_user_data.h"
#include "base/time/time.h"

// A web page's dropped session files (aux_dropped_session.h) go to Aux's Chats
// page by a token, never in its address: the browser keeps the files it read
// under a one-time, unguessable token, and the page takes them with that token
// through Aux's private API (auxBrowserPreferences.takeDroppedSessions). So no
// address, link or navigation can make Aux read a local file; one carrying a
// token it didn't just get from the browser yields nothing.

namespace aux {

// How long the Chats page has to take a drop's files.
inline constexpr base::TimeDelta kDroppedSessionsLifetime = base::Minutes(1);

// One profile's kept drops, in memory only.
class DroppedSessionStore final {
 public:
  DroppedSessionStore();
  DroppedSessionStore(const DroppedSessionStore&) = delete;
  DroppedSessionStore& operator=(const DroppedSessionStore&) = delete;
  ~DroppedSessionStore();

  // Keeps `files` under a new unguessable token (128 random bits, as 32
  // hexadecimal digits) and returns it.
  std::string Keep(std::vector<base::FilePath> files, base::TimeTicks now);
  // The files kept under `token`, which is then spent. None for a token never
  // given, already taken, or given kDroppedSessionsLifetime or more ago.
  std::vector<base::FilePath> Take(std::string_view token, base::TimeTicks now);

 private:
  struct Kept {
    std::vector<base::FilePath> files;
    base::TimeTicks at;
  };
  void ForgetExpired(base::TimeTicks now);
  std::map<std::string, Kept, std::less<>> kept_;
};

// The store of `profile` (its user data): Keep and Take at the current time.
std::string KeepDroppedSessions(base::SupportsUserData& profile,
                                std::vector<base::FilePath> files);
std::vector<base::FilePath> TakeDroppedSessions(base::SupportsUserData& profile,
                                                std::string_view token);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DROPPED_SESSION_STORE_H_
