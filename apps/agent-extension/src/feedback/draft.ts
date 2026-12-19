// The feedback form's draft, kept on this device: what the form (Feedback.tsx) reads and saves, and what `/feedback <text>`
// in a chat adds its text to (chat/frame/feedback.ts). One definition, so the two cannot drift.

export const DRAFT_KEY = 'aux.feedback.draft.v1';
export const MAX_MESSAGE = 4000;
export type Category = 'bug' | 'idea' | 'question' | 'other';
export type Draft = {category: Category; message: string; contact: string};
