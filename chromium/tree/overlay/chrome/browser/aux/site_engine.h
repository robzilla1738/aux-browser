// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_AUX_SITE_ENGINE_H_
#define CHROME_BROWSER_AUX_SITE_ENGINE_H_

#include <string>

#include "base/functional/callback_forward.h"
#include "url/gurl.h"

class PrefRegistrySimple;
class PrefService;
namespace content {
class NavigationHandle;
class WebContents;
}  // namespace content

namespace security_state {
struct VisibleSecurityState;
}

namespace aux::site_engine {
void ReadConnection(content::WebContents* page,
                    security_state::VisibleSecurityState& state);
enum class Choice { kOnce, kAlways, kChromium };
void RegisterLocalState(PrefRegistrySimple* registry);
void RegisterProfile(PrefRegistrySimple* registry);
void Initialize(PrefService* state);
bool Enabled();
bool ShouldOffer();
bool Enabling();
void Enable(base::OnceCallback<void(bool)> completed);
void Disable(base::OnceCallback<void(bool)> completed);

bool IsWebKit(content::WebContents* contents);
bool PerformExtensionAction(content::WebContents* contents,
                            const std::string& extension_id);
GURL PageURL(content::WebContents* contents);
std::u16string StreamingServices();
void Choose(content::WebContents* contents, Choice choice);
void AcceptOffer(content::WebContents* contents,
                 bool explicit_choice,
                 base::OnceCallback<void(bool)> completed);
void DismissOffer(content::WebContents* contents, bool all);

// An already loaded Little Aux tab changes window without another navigation.
// Observe the current document without replaying its request.
void OnPreviewPromoted(content::WebContents* page);
// Response URLs can differ from the initial request after a redirect.
void ObserveStreamingResponse(content::NavigationHandle* handle);

// Called by the existing top-level Aux navigation policy. True means that
// the native pane took responsibility for the independent GET.
bool Route(content::NavigationHandle* handle);
}  // namespace aux::site_engine
#endif
