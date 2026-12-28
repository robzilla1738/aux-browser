import {t} from '../strings/t.ts';

// Names a framework or build makes up change between loads. A name someone
// wrote can end in a number too (`card__title-2`, `MuiTypography-h1`), so
// match only the shapes that generators produce.
const generated = [
  /(?:^|[-_])[:«]r[\da-z]*[:»]|_r_[\da-z]+_/i, // React's useId
  /^(?:ember|ext-gen|uid)[-_]?\d|^yui_\d|^mui-[\da-z]*\d|^(?:headlessui|radix|react-aria|react-select)-.*\d/i, // Counters
  /_[\w-]+__(?=[\w-]*[\dA-Z])[\w-]{5,8}$|^_[\w-]+_[\da-z]{5}_\d+$/, // CSS modules: file_name__hash, _name_hash_line
  /^:|^[\d-]+$|\d{5}|[\da-f]{9}|^css-|^sc-/i, // Hashes
];
export const stable = (name: string) => name.length <= 80 && !generated.some(shape => shape.test(name));

// Both paths resolve the same DOM identity. The picker itself lives outside
// body and must not count as a second match.
export function selectors(host?: Element, root: Document | ShadowRoot = document) {
  // Prefer identities that survive a reload. Only fall back to a sibling
  // position for levels that have no distinguishing tag, attribute or class.
  const matches = (selector: string) => [...root.querySelectorAll(selector)].filter(node => node !== host);
  const tag = (node: Element) => CSS.escape(node.localName);
  const classes = (node: Element) => [...node.classList]
    .filter(c => stable(c) && !/^(?:is-|has-|active$|selected$|hover$|focus$|open$|visible$)/.test(c))
    .map(c => '.' + CSS.escape(c));
  function tokens(node: Element) {
    const options: string[] = [];
    if (node.id && stable(node.id)) options.push('#' + CSS.escape(node.id));
    for (const attribute of ['data-testid', 'data-test', 'data-qa', 'data-component', 'name', 'role', 'aria-label']) {
      const value = node.getAttribute(attribute);
      if (value && stable(value)) options.push(tag(node) + '[' + attribute + '="' + CSS.escape(value) + '"]');
    }
    const names = classes(node);
    for (const c of names) options.push(tag(node) + c);
    if (names.length > 1) options.push(tag(node) + names.join(''));
    return options;
  }
  // What tells an element apart: a name of its own, or everything stable it
  // has together. A lone class or role that is unique now can belong to
  // something else on the next load, and hiding that would be worse than
  // letting this element come back.
  function identities(node: Element) {
    const own = node.id && stable(node.id) ? ['#' + CSS.escape(node.id)] : [];
    const attribute = (name: string) => {
      const value = node.getAttribute(name);
      return value && stable(value) ? '[' + name + '="' + CSS.escape(value) + '"]' : '';
    };
    for (const name of ['data-testid', 'data-test', 'data-qa', 'name']) if (attribute(name)) own.push(tag(node) + attribute(name));
    const label = node.ariaLabel;
    const rest = attribute('data-component') + (label && !/\d/.test(label) ? attribute('aria-label') : '') + classes(node).join('');
    if (rest) own.push(tag(node) + attribute('role') + rest);
    return own;
  }
  function unique(node: Element) {
    let path = '';
    for (let at: Element | null = node; at && at !== document.body; at = at.parentElement) {
      const parent = at.parentNode;
      if (!(parent instanceof Element || parent instanceof ShadowRoot)) break;
      const candidates = identities(at);
      for (const prefix of candidates) {
        // A lone class can be unique only until another card arrives. Anchor
        // the target to its parent unless it has a stable identifier.
        if (at === node && !prefix.startsWith('#') && !prefix.includes('[')) continue;
        const found = matches(prefix + path);
        if (found.length === 1 && found[0] === node) return prefix + path;
      }
      const siblings = [...parent.children].filter(sibling => sibling.localName === at?.localName);
      const local = candidates.find(part => !siblings.some(other => other !== at && other.matches(part)));
      const index = siblings.indexOf(at) + 1;
      const part = local ?? tag(at) + (siblings.length === 1 ? '' : ':nth-of-type(' + index + ')');
      // A direct shadow child has no element ancestor in its own tree.
      if (parent instanceof ShadowRoot) return part + ':not(* *)' + path;
      path = ' > ' + part + path;
    }
    return 'body' + path;
  }
  // A repeated row may contain several links or icons. Carry the path
  // inside each row so choosing its byline won't also hide its headline.
  function related(node: Element) {
    let suffix = '';
    let fallback = '';
    for (let at: Element | null = node; at && at !== document.body; at = at.parentElement) {
      const parent: Element | null = at.parentElement;
      if (!parent) break;
      const siblings = [...parent.children].filter(sibling => sibling.localName === at?.localName);
      const options = tokens(at).filter(part => !part.startsWith('#'));
      const repeated = options.find(part => siblings.some(other => other !== at && other.matches(part)));
      const generic = at.localName === 'div' || at.localName === 'span';
      if (siblings.length > 1 && (repeated || !generic || parent !== document.body)) {
        const scope = parent === document.body ? 'body' : unique(parent);
        const selector = scope + ' > ' + (repeated ?? tag(at)) + suffix;
        const found = matches(selector);
        if (found.length > 1 && found.includes(node)) {
          if (repeated || !generic) return selector;
          fallback ||= selector;
        }
      }
      suffix = ' > ' + (options[0] ?? tag(at)) + suffix;
    }
    return fallback;
  }
  const label = (node: Element) => {
    const names: Record<string, string> = {
      a: t('Link'), img: t('Image'), div: t('Block'), span: t('Text'), p: t('Paragraph'), li: t('List item'),
      ul: t('List'), ol: t('List'), nav: t('Navigation'), aside: t('Sidebar'), iframe: t('Frame'), svg: t('Graphic'),
    };
    const name = node.localName;
    return Object.hasOwn(names, name) ? names[name]! : name.charAt(0).toUpperCase() + name.slice(1);
  };

  return {matches, unique, related, label};
}
