---
name: Image Generation
description: "Create or edit a standalone picture with generate_image."
icon: "/builtin-skills/v1/image-generation.jpg"
---

# Image creation and editing

When the user names a desktop editor and asks you to draw, paint or edit in it, follow the Mac app workflow. Start by opening the editor with mac_open. Use an attached image as visual guidance unless the task calls for opening or importing it.

For a standalone picture, call generate_image. It uses the image model set in Settings › Models and the user's own provider key: the prompt and any picture you pass go to that provider, and the user pays for each picture.

- Write the prompt as a description of the finished picture: subject, setting, style, composition, lighting, and any text to render in quotes. State what must not change when editing.
- To edit or follow a picture, pass its path in `images` (up to 3; PNG, JPEG or WebP, 8 MB each): a file from `attachments/`, or an earlier result from `artifacts/`.
- `count` makes up to 4 variations. Ask for more than one only when the user wants choices.
- `shape` is square, landscape or portrait. Some providers have no shape option; the result says when it was not applied.
- Under Ask before acting, a picture that is not the user's attachment or an earlier result asks the user before it is sent.

Each result is saved in `artifacts/` and shown to the user with the turn's files. Name the file and the model in your reply, and the cost when the result gives one. Use read_file on a result only when you need to check it. The browser REPL cannot generate pictures.

When generation fails, report the reason the tool gave and what the user can do about it. If generate_image is not among this chat's tools, say that image generation needs a connected provider with an image model (Settings › Models) and a chat that is not Read only.
