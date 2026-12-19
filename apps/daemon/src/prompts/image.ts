export const IMAGE_TOOL_NAME = 'generate_image';
export const IMAGE_TOOL = Object.freeze({
  description: 'Make a picture from a prompt, or edit pictures you pass, with the image model set in Settings › Models. The prompt and those pictures go to that provider, at the user’s cost. Each result is saved in artifacts/ and shown to the user; you get its path. Not for charts, screenshots or drawing in an app.',
  params: Object.freeze({
    prompt: 'Subject, style, composition, any text to render.',
    images: 'Paths of up to 16 pictures to edit or follow (PNG, JPEG, WebP).',
    count: '1 to 10; default 1.',
    shape: 'Default: the model’s own.',
    name: 'File name stem.',
  }),
});
