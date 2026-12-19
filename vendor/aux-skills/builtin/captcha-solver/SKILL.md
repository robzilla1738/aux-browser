---
name: captcha-solver
description: "Handle a browser verification prompt, CAPTCHA or security checkpoint when it interrupts a page task."
icon: "/builtin-skills/v1/captcha-resolver.jpg"
autoInject:
  keywords: ["captcha", "recaptcha", "turnstile", "hcaptcha", "i'm not a robot", "verify you are human", "challenge"]
---

# Browser verification

Read the latest page report and distinguish a challenge asking for interaction from an outright refusal. A check already running may finish by itself. Allow it to settle and check whether the requested page opened.

When the site needs a person to verify, call `handoff` on the affected tab and tell the user which site is waiting. Keep their place in the workflow. After Continue, take a fresh snapshot and verify the expected URL or page content before resuming. If the site says access is blocked, stop that route and report the block.
