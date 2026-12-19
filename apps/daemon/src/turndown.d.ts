// turndown 7.2.4 ships no types; the part Aux's page reader uses.
declare module 'turndown' {
  type Filter = string | string[] | ((node: Node, options: TurndownOptions) => boolean);
  export interface TurndownOptions { headingStyle?: string; hr?: string; bulletListMarker?: string; codeBlockStyle?: string; emDelimiter?: string; preformattedCode?: boolean; [option: string]: unknown }
  export interface Rule { filter: Filter; replacement: (content: string, node: Node, options: TurndownOptions) => string }
  export default class TurndownService {
    constructor(options?: TurndownOptions);
    addRule(key: string, rule: Rule): this;
    keep(filter: Filter): this;
    remove(filter: Filter): this;
    turndown(html: string | Node): string;
  }
}
