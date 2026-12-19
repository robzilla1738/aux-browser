// The rich editor loader context, kept free of React DOM / rich.css so pages without an active rich field do not pay for it.
import {createContext} from 'react';
import type * as Rich from './editor.ts';

export type RichModule = typeof Rich;
export const RichEditorContext = createContext<(() => Promise<RichModule>) | undefined>(undefined);
/** What a page passes to load the editor. */
export const loadRichEditor = (): Promise<RichModule> => import('./editor.ts');
