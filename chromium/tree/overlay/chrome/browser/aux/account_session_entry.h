// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ACCOUNT_SESSION_ENTRY_H_
#define CHROME_BROWSER_AUX_ACCOUNT_SESSION_ENTRY_H_

#include <string>

#include "base/values.h"

namespace aux {

// Whether a row of `sessions` in accounts.json stands for a signed-in session.
// The daemon keeps the tokens in the Keychain and leaves a marker in the file
// ({"custody":"keychain","version":1}); a home the Keychain has not taken yet
// still holds both tokens in the row itself. Presence only: no token is read
// into anything that outlives this call.
inline bool SessionEntryPresent(const base::DictValue* row) {
  if (!row) {
    return false;
  }
  const std::string* custody = row->FindString("custody");
  if (custody && *custody == "keychain" && row->FindInt("version") == 1) {
    return true;
  }
  const std::string* access = row->FindString("accessToken");
  const std::string* refresh = row->FindString("refreshToken");
  return access && !access->empty() && refresh && !refresh->empty();
}

}  // namespace aux

#endif  // CHROME_BROWSER_AUX_ACCOUNT_SESSION_ENTRY_H_
