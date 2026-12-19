// Typed re-export of Aux's canonical search-URL / tab-normalization helpers (single source of truth shared with computer/operator.mjs).
import {isSearchResultsUrl as rawIsSearchResultsUrl, normalizeNavUrl as rawNormalizeNavUrl, searchEngineOf as rawSearchEngineOf} from '../../../../vendor/aux-daemon/computer/search-url.mjs';

export const normalizeNavUrl: (raw: string) => string = rawNormalizeNavUrl;
export const searchEngineOf: (raw: string) => string | undefined = rawSearchEngineOf;
export const isSearchResultsUrl: (raw: string) => boolean = rawIsSearchResultsUrl;
