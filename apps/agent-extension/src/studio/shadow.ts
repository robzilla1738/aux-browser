import type {Hidden} from './model.ts';

type Scope = Document | ShadowRoot;
type Target = HTMLElement | SVGElement;

// Important declarations in an anonymous layer beat unlayered author styles.
// Only touch an inline declaration when the page actually overrides our sheet.
// Keep the latest page-written value and priority for Undo, pause and navigation.
export function hideRules(rules: Hidden[]) {
  if (!rules.length) return;
  const entries = rules.map(rule => {
    const sheet = new CSSStyleSheet();
    // Only Hide Similar may match elements that arrive later. A single
    // selection follows the original node even if a sibling is inserted.
    if (rule.count > 1) sheet.replaceSync('@layer{' + rule.selector + '{display:none!important}}');
    return {rule, sheet, root: null as Scope | null, target: null as Element | null};
  });
  const singles = new Set<Element>();
  const overrides = new Map<Target, [string, string]>();
  const forced = (style: CSSStyleDeclaration) =>
    style.display === 'none' && style.getPropertyPriority('display') === 'important';
  function release(node: Target) {
    if (forced(node.style)) node.style.setProperty('display', ...overrides.get(node)!);
    overrides.delete(node);
  }
  function bind(entry: typeof entries[number], root: Scope | null) {
    const {root: old, sheet} = entry;
    if (old && old !== root) old.adoptedStyleSheets = old.adoptedStyleSheets.filter(item => item !== sheet);
    if (root && !root.adoptedStyleSheets.includes(sheet)) root.adoptedStyleSheets.push(sheet);
    entry.root = root;
  }

  let frame = 0;
  // CSS handles group additions. Only visit the changed subtree when
  // a fallback is needed, and re-resolve open shadow hosts once per frame.
  const changed = new Set<ParentNode>();
  const styled = new Set<Element>();
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') styled.add(record.target as Element);
      for (const node of record.addedNodes) if (node instanceof Element) changed.add(node);
    }
    if (!frame) frame = requestAnimationFrame(update);
  });
  function watch(scope: Scope) {
    observer.observe(scope, {childList: true, subtree: true, attributeFilter: [
      'style', 'class', 'id', 'data-testid', 'data-test', 'data-qa', 'data-component', 'name', 'role', 'aria-label',
    ]});
  }
  function update() {
    frame = 0;
    observer.disconnect();
    singles.clear();
    for (const entry of entries) {
      let scope: Scope | null = document;
      for (const host of entry.rule.hosts ?? []) {
        watch(scope);
        const hosts: NodeListOf<Element> = scope.querySelectorAll(host);
        scope = hosts.length === 1 ? hosts[0]!.shadowRoot : null;
        if (!scope) break;
      }
      if (scope && entry.root !== scope) changed.add(scope);
      bind(entry, scope);
      if (entry.rule.count > 1) continue;
      // A positional selector identifies the initial element. Reordering a
      // feed must never transfer the hide to its new first child.
      if (!scope || entry.target?.getRootNode() !== scope) {
        const matches = scope?.querySelectorAll(entry.rule.selector);
        entry.target = matches?.length === 1 ? matches[0]! : null;
      }
      if (entry.target) {
        singles.add(entry.target);
        styled.add(entry.target);
      }
    }
    const applies = (node: Target) => singles.has(node) || entries.some(({rule, root}) =>
      rule.count > 1 && root === node.getRootNode() && node.matches(rule.selector));
    for (const node of overrides.keys()) {
      if (!node.isConnected || !forced(node.style) || !applies(node)) release(node);
    }
    const visible = new Set<Target>();
    function consider(node: Element) {
      if (node.isConnected && (node instanceof HTMLElement || node instanceof SVGElement) && applies(node)
        && !overrides.has(node) && (singles.has(node) || getComputedStyle(node).display !== 'none')) visible.add(node);
    }
    for (const scope of changed) {
      if (scope instanceof Element) {
        if (!scope.isConnected) continue;
        // A framework can insert both a container and its children in one batch.
        let ancestor = scope.parentNode;
        while (ancestor && !changed.has(ancestor)) ancestor = ancestor.parentNode;
        if (ancestor) continue;
        consider(scope);
      }
      const tree = scope.getRootNode();
      for (const {root, rule} of entries) {
        if (rule.count > 1 && root === tree) for (const child of scope.querySelectorAll(rule.selector)) consider(child);
      }
    }
    changed.clear();
    for (const node of styled) consider(node);
    styled.clear();
    for (const node of visible) {
      overrides.set(node, [node.style.display, node.style.getPropertyPriority('display')]);
      node.style.setProperty('display', 'none', 'important');
    }
    for (const {root} of entries) if (root) watch(root);
  }
  update();
  return () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
    for (const entry of entries) bind(entry, null);
    for (const node of overrides.keys()) release(node);
  };
}
