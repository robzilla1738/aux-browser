---
name: github
siteSpecific: true
description: "Use GitHub to find repositories, review pull requests, inspect files and triage issues."
icon: "/builtin-skills/v1/github.svg"
autoInject:
  keywords: ["GitHub"]
  url: ["github.com"]
---

# GitHub repositories, issues and reviews

Use `https://github.com/<owner>/<repository>` with `/issues/<n>`, `/pull/<n>` or `/blob/<ref>/<path>` to open a known object directly. Review changes on the PR's Files changed tab. Press `Y` on a file page for a commit permalink before citing specific lines. Check the signed-in identity and repository owner before posting or changing anything.

Search from `/search?q=<encoded query>&type=<type>`. Types include `repositories`, `issues`, `pullrequests` and `code`.`/notifications` opens Inbox. `?` shows shortcuts, `/` focuses search and `. ` opens the browser editor. On issue lists `O` or `Enter` opens the selected row. A login flow may offer `/login?passkey=true` for a passkey.
