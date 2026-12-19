import {createContext} from 'react';
import type {Chat} from '../session/store.ts';

export const McpAppChat = createContext<Chat | null>(null);
