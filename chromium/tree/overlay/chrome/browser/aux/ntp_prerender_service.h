// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#ifndef CHROME_BROWSER_AUX_NTP_PRERENDER_SERVICE_H_
#define CHROME_BROWSER_AUX_NTP_PRERENDER_SERVICE_H_

#include <memory>

class BrowserWindowInterface;
class GURL;
class Profile;

namespace content {
class WebContents;
}

namespace aux {

bool IsNtpPrerenderFeatureEnabled();
void SetNtpPrerenderEnabled(Profile* profile, bool enabled);

void ScheduleNtpPrerender(BrowserWindowInterface* window);
bool IsEligibleNtpPrerenderUrl(Profile* profile, const GURL& destination);
std::unique_ptr<content::WebContents> TakePrerenderedNewTab(
    BrowserWindowInterface* window,
    const GURL& destination);

bool IsNtpPrerenderContents(content::WebContents* page);
bool IsNtpPrerenderBackgroundReady(content::WebContents* page);

}  // namespace aux

#endif  // CHROME_BROWSER_AUX_NTP_PRERENDER_SERVICE_H_
