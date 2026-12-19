---
name: "skill-creator"
description: "Create or revise an Aux account skill with reusable instructions, trigger descriptions and its supporting files."
icon: "/builtin-skills/v1/skill-creator.jpg"
---

# Writing account skills

Save reusable preferences or a worked procedure under `<accountRoot>/skills/user/<slug>/SKILL.md`. Use the account or Project named in the request. Read an existing skill first and edit it in place. Use a short lowercase slug with hyphens and keep the displayed name stable when updating it.

A simple skill starts like this:

```yaml
---
name: "meeting-prep"
description: "Prepare for upcoming project meetings using the agenda and the team's decisions."
---
```

The description helps Aux decide when to load the skill. Put the decisions and actions in the body. Include examples or separate `references/`, `scripts/` or `assets/` files only when they clarify a real step. Keep procedures useful without relying on the conversation where they were written. Use double-quoted YAML string values, escaping internal quotes and backslashes.

Write or edit the actual file when tools permit. Validate it by running `node <skill-creator-folder>/scripts/validate-frontmatter.mjs <path-to-SKILL.md>` from the shell. If you have no shell, inspect the first and closing `---` lines and check that `name` and `description` are nonempty quoted strings. Use the skill draft card if the user wants a preview rather than an edit. Check that the requested skill and its supporting files are in the target location before reporting the result.
