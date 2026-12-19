// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_AUX_PRIMARY_PASSWORD_SHEET_H_
#define CHROME_BROWSER_UI_AUX_PRIMARY_PASSWORD_SHEET_H_

#include <string>

#include "base/functional/callback.h"
#include "chrome/browser/extensions/api/aux_browser_import/captured_source_password.h"

class Profile;

namespace aux {

// Each password typed, as UTF-8 that is wiped however it is let go (a callback
// dropped unrun included); `answer(true)` when it opened the saved passwords
// and the sheet can go, `answer(false)` to say it was wrong and ask again.
using PrimaryPasswordCheck =
    base::RepeatingCallback<void(aux_import::CapturedSourcePassword password,
                                 base::OnceCallback<void(bool opened)> answer)>;

// Asks for the primary password that protects a Firefox-family browser's saved
// passwords, in Aux's sheet: over setup's window while it is open, else over
// `profile`'s browser window, else on its own. A wrong one is said in place.
// Skip, Escape, or the window or profile going away all run `skipped`, so the
// import always goes on; `skipped` never runs after a password opened them.
// Running the returned closure closes the sheet without running either (the
// import was cancelled); it does nothing once the sheet is gone.
[[nodiscard]] base::OnceClosure AskPrimaryPassword(Profile& profile,
                                                   const std::u16string& browser_name,
                                                   PrimaryPasswordCheck check,
                                                   base::OnceClosure skipped);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_AUX_PRIMARY_PASSWORD_SHEET_H_
