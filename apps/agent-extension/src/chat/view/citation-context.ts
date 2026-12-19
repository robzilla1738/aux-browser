import {createContext} from 'react';
import type {Source} from '../citations.ts';

export const CitationSourcesContext = createContext<Readonly<Record<string, Source>>>({});
