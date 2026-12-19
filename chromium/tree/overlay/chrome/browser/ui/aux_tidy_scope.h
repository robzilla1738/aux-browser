#ifndef CHROME_BROWSER_UI_AUX_TIDY_SCOPE_H_
#define CHROME_BROWSER_UI_AUX_TIDY_SCOPE_H_
#include <cstddef>
#include <set>
#include <string>
#include "base/values.h"
class BrowserWindowInterface;
class Profile;
bool CanCreateAuxTidyScope(BrowserWindowInterface* browser);
// What Tidy is for: the loose tabs selected in the sidebar (in the window's
// Space, in no folder, not protected) when there are two or more of them, a
// split counting once and bringing all its tabs; else none, the whole Space.
std::set<std::string> GetAuxTidySelection(BrowserWindowInterface* browser);
// `selection` is GetAuxTidySelection's: empty tidies the whole Space.
std::string CreateAuxTidyScope(BrowserWindowInterface* browser, std::set<std::string> selection);
BrowserWindowInterface* GetAuxTidyScopeBrowser(Profile* profile, const std::string& token);
base::DictValue ConstrainAuxTidySnapshot(Profile* profile, const std::string& token,
                                        base::DictValue snapshot);
#endif
