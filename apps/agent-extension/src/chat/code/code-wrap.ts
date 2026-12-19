// Code block line-wrap preference, kept apart from code.ts so MarkdownRenderer does not pull git/code logic.
import {CODE_WRAP_KEY} from '../../../../shared/page-storage-keys.ts';
import {setStored, useStored} from './stored.ts';

export const useCodeWrap = () => useStored(CODE_WRAP_KEY, '1') === '1';
export const setCodeWrap = (wrap: boolean) => setStored(CODE_WRAP_KEY, wrap ? '1' : '0');
