import {DRAFT_KEY, MAX_MESSAGE, type Draft} from '../../feedback/draft.ts';

export const FEEDBACK_PAGE = 'aux-feedback.html';

export function offerFeedback(storage: Pick<Storage, 'getItem' | 'setItem'> | undefined, comment: string, open: (address: string) => void): void {
  const text = comment.trim();
  if (text) {
    // Storage that cannot be read or written (a private window) still opens the form, empty.
    try {
      const kept = (JSON.parse(storage?.getItem(DRAFT_KEY) ?? 'null') ?? {}) as Partial<Draft>;
      const message = [typeof kept.message === 'string' ? kept.message.trim() : '', text].filter(Boolean).join('\n\n').slice(0, MAX_MESSAGE);
      const draft: Draft = {category: kept.category ?? 'bug', message, contact: typeof kept.contact === 'string' ? kept.contact : ''};
      storage?.setItem(DRAFT_KEY, JSON.stringify(draft));
    } catch {}
  }
  open(FEEDBACK_PAGE);
}
