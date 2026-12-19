import type {ReactNode} from 'react';

/** A sentence with its `backticked` parts as code. */
export const withCode = (text: string): ReactNode[] => text.split(/(`[^`]+`)/).map((part, index) => (part.startsWith('`') ? <code key={index}>{part.slice(1, -1)}</code> : part));
