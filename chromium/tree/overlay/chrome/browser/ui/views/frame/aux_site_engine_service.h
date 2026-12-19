// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SITE_ENGINE_SERVICE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SITE_ENGINE_SERVICE_H_
#include <optional>
#include <string_view>

#include "base/functional/callback.h"
#include "base/values.h"
#include "chrome/browser/aux/AuxWebKit.h"
#include "chrome/browser/aux/site_engine.h"

namespace aux::site_engine {
std::string_view Service(const GURL& url);
std::string SiteKey(const GURL& url);
bool PrefersWebKit(const GURL& url,
                   std::optional<bool> site_rule,
                   bool automatic_streaming);
base::DictValue Settings(content::WebContents* page, bool success);
void ChangeRule(content::WebContents* page,
                const base::DictValue& request,
                base::OnceCallback<void(bool)> done);
void OpenSettings(content::WebContents* page);
void LoadComponent(base::OnceCallback<void(const AuxWKAPI*)> done);
void ReturnToChromium();
AuxWKMediaState MediaState(content::WebContents* page);
void MediaCommand(content::WebContents* page, AuxWKMediaCommand command);
}  // namespace aux::site_engine
#endif
