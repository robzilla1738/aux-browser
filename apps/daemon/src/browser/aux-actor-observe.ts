// Unified native browser observation over `AuxActor.observeTarget` (S4): reads any web tab's
// browser-redacted AnnotatedPageContent (APC) without attaching `chrome.debugger` or injecting page
// script, so ordinary user tabs keep BFCache eligible. Consumers (Context Awareness capture & field
// probe, REPL `readPage`) layer their own domain formatting and capture redaction rules on top and
// fall back cleanly on older Chromium builds that lack `AuxActor.observeTarget`.
import {decodeApc} from '../aux-modules.ts';
import type {Block} from '../browse/read-page.ts';
import {fieldRule, REDACTED, redactValueShapes} from '../context-awareness/redaction.ts';
import {CdpError, type BrowserCdp} from './browser-cdp.ts';

export interface NativeObservation {
  url?: string;
  title?: string;
  settled?: boolean;
  apc: string;
  contentHash?: string;
  unchanged?: boolean;
  viewport?: {width?: number; height?: number; deviceScaleFactor?: number};
  ghost?: boolean;
  splitId?: string;
  pane?: 'left' | 'right';
}

export interface ApcNode {
  children_nodes?: ApcNode[];
  content_attributes?: {
    common_ancestor_dom_node_id?: number;
    attribute_type?: string;
    geometry?: {
      outer_bounding_box?: {x?: number; y?: number; width?: number; height?: number};
      visible_bounding_box?: {x?: number; y?: number; width?: number; height?: number};
    };
    table_data?: {table_name?: string};
    iframe_data?: {frame_data?: ApcFrameData; redacted_frame_metadata?: {reason?: string}};
    text_data?: {text_content?: string; text_style?: {text_size?: string; has_emphasis?: boolean}};
    image_data?: {image_caption?: string; url?: string};
    table_row_data?: {type?: string};
    anchor_data?: {url?: string};
    annotated_roles?: string[];
    label?: string;
    form_data?: {form_name?: string; action_url?: string};
    form_control_data?: ApcFormControlData;
    interaction_info?: {
      is_editable?: boolean;
      is_disabled?: boolean;
      is_clickable?: boolean;
      clickability_reasons?: string[];
      scroller_info?: {user_scrollable_horizontal?: boolean; user_scrollable_vertical?: boolean};
      aria_checked?: string;
      aria_pressed?: string;
      aria_selected?: string;
    };
    canvas_data?: {layout_width?: number; layout_height?: number};
    label_for_dom_node_id?: number;
    aria_role?: string;
    redaction_decision?: string;
  };
}

export interface ApcFormControlData {
  field_name?: string;
  field_value?: string;
  form_control_type?: string;
  select_options?: {value?: string; text?: string; is_selected?: boolean; is_disabled?: boolean}[];
  placeholder?: string;
  is_checked?: boolean;
  is_required?: boolean;
  is_readonly?: boolean;
  redaction_decision?: string;
  coarse_autofill_field_type?: string[];
}

export interface ApcFrameData {
  security_origin?: {value?: string};
  frame_interaction_info?: {
    focused_node_id?: number;
    selection?: {selected_text?: string};
  };
  document_identifier?: {serialized_token?: string};
  url?: string;
  title?: string;
}

export interface ApcMessage {
  root_node?: ApcNode;
  main_frame_data?: ApcFrameData;
  page_interaction_info?: {
    focused_node_id?: number;
    focused_frame?: {serialized_token?: string};
  };
}

export interface ObservedTarget {
  observation: NativeObservation;
  apc: ApcMessage;
}

export interface CaptureSnapshotResult {
  tree: string;
  redactions: {inspected: number; byRule: Record<string, number>};
}

export interface ExtractedBlocksResult {
  loading?: boolean;
  title: string;
  url: string;
  blocks: Block[];
  cut: boolean;
  skipped?: number;
  tableHeader?: Block;
}

type Observer = Pick<BrowserCdp, 'send'> & Partial<Pick<BrowserCdp, 'onEvent' | 'onOpen'>>;
interface PendingObservation {targetId: string; invalidated: boolean}
interface ObserverState {
  pending: Set<PendingObservation>;
  generation: number;
  unsupported?: boolean;
  last?: {key: string; targetId: string; hash: string; decoded: WeakRef<ObservedTarget>};
}
const observers = new WeakMap<Observer, ObserverState>();

// Reuse only the last live decode on this connection. The browser always takes a fresh,
// redacted, scoped observation and verifies its digest (including the document token).
function observerFor(client: Observer): ObserverState {
  const existing = observers.get(client);
  if (existing) return existing;
  const state: ObserverState = {generation: 0, pending: new Set()};
  const invalidate = () => {
    state.generation++;
    delete state.last;
    delete state.unsupported;
  };
  client.onOpen?.(invalidate);
  client.onEvent?.(({method, params}) => {
    if (method === 'Target.targetDestroyed' || method === 'Target.targetInfoChanged' || method === 'Target.targetCrashed') {
      const target = params.targetId ?? (params.targetInfo as {targetId?: string} | undefined)?.targetId;
      for (const pending of state.pending) if (pending.targetId === target) pending.invalidated = true;
      if (!state.last || state.last.targetId === target) invalidate();
    }
  });
  observers.set(client, state);
  return state;
}

const strip = (value: string | undefined, prefix: string): string => (value ? value.replace(prefix, '') : '');
const flat = (value: string | null | undefined): string => (value ?? '').replace(/\s+/g, ' ').trim();
const quote = (value: string): string => JSON.stringify(value);
const splitIdentifiers = (value: string): string => value.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');

const isMethodMissing = (error: unknown): boolean => {
  const code = (error as {code?: unknown} | null)?.code;
  if (code === -32601) return true;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /'AuxActor\.observeTarget' wasn't found|Method not found|unknown command/i.test(message);
};

/** Calls `AuxActor.observeTarget` on `client` and decodes its redacted APC proto. Returns `null`
 * when the connected browser (or test stand-in) does not implement `AuxActor.observeTarget` or
 * returned no APC content; rethrows genuine connection/target failures. */
export async function observeTargetNative(
  client: Observer,
  targetId: string,
  options?: {scope?: 'viewport' | 'page'; partition?: string},
): Promise<ObservedTarget | null> {
  const state = observerFor(client);
  if (state.unsupported) return null;
  const key = JSON.stringify([options?.partition, targetId, options?.scope ?? 'page']);
  const previous = state.last?.key === key && state.last.decoded.deref() ? state.last : undefined;
  const pending = {targetId, invalidated: false};
  state.pending.add(pending);
  const generation = ++state.generation;
  const read = (sinceHash?: string) => client.send<{observation?: NativeObservation}>('AuxActor.observeTarget', {
    targetId, ...(options?.scope && {scope: options.scope}), ...(sinceHash && {sinceHash}),
  });
  try {
    const reply = await read(previous?.hash);
    if (!reply || typeof reply !== 'object' || !('observation' in reply)) {
      // Test stand-ins can answer an unknown method with an empty object.
      if (generation === state.generation) state.unsupported = true;
      return null;
    }
    let observation: NativeObservation | undefined = reply.observation;
    if (!pending.invalidated && observation?.unchanged && previous) {
      const held = previous.decoded.deref();
      if (held && generation === state.generation && observation.contentHash === previous.hash) {
        return {observation: {...observation, apc: held.observation.apc}, apc: held.apc};
      }
    }
    // An in-flight full reply can belong to the old document too. Re-read the current target
    // without a digest, even when this is the first read or another tab owns the cache.
    if (pending.invalidated || observation?.unchanged && previous) {
      pending.invalidated = false;
      observation = (await read()).observation;
      if (pending.invalidated) return null;
    }
    if (!observation?.apc || typeof observation.apc !== 'string') return null;
    const decoded = {observation, apc: decodeApc(observation.apc) as ApcMessage};
    if (generation === state.generation) {
      if (observation.contentHash && decoded.apc.main_frame_data?.document_identifier?.serialized_token) {
        state.last = {key, targetId, hash: observation.contentHash, decoded: new WeakRef(decoded)};
      } else delete state.last;
    }
    return decoded;
  } catch (error) {
    if (generation === state.generation) delete state.last;
    if (isMethodMissing(error)) {
      if (generation === state.generation) state.unsupported = true;
      return null;
    }
    if (error instanceof CdpError && /no page content/i.test(error.message)) return null;
    throw error;
  } finally {
    state.pending.delete(pending);
  }
}

// ---- Shared APC helpers ----

const TEXT_CONTROL_TYPES = new Set([
  'INPUT_TEXT', 'INPUT_EMAIL', 'INPUT_TELEPHONE', 'INPUT_URL', 'INPUT_SEARCH',
  'INPUT_PASSWORD', 'INPUT_NUMBER', 'TEXT_AREA', 'CONTENT_EDITABLE',
]);

const CONTROL_ROLES: Record<string, string> = {
  INPUT_TEXT: 'textbox', INPUT_EMAIL: 'textbox', INPUT_TELEPHONE: 'textbox', INPUT_URL: 'textbox',
  INPUT_SEARCH: 'searchbox', INPUT_PASSWORD: 'textbox', INPUT_NUMBER: 'spinbutton',
  TEXT_AREA: 'textbox', CONTENT_EDITABLE: 'textbox',
  SELECT_ONE: 'combobox', SELECT_MULTIPLE: 'listbox',
  INPUT_CHECKBOX: 'checkbox', INPUT_RADIO: 'radio', INPUT_RANGE: 'slider', INPUT_FILE: 'button',
  BUTTON_BUTTON: 'button', BUTTON_SUBMIT: 'button', BUTTON_RESET: 'button', BUTTON_POPOVER: 'button',
  INPUT_BUTTON: 'button', INPUT_SUBMIT: 'button', INPUT_RESET: 'button', INPUT_IMAGE: 'button',
};

const PRESSED_CONTROL = /^(BUTTON_|INPUT_(BUTTON|SUBMIT|RESET|IMAGE)$)/;
const AUX_TEACH_OVERLAY_LABEL = 'Aux Fast Action recording';

/** Exact predicate for Aux's own Teach recording pill in APC so it never leaks into page reads or captures. */
export function isAuxOverlayApcNode(node: ApcNode | undefined): boolean {
  const attrs = node?.content_attributes;
  if (!attrs || attrs.aria_role !== 'AX_ROLE_STATUS') return false;
  if (attrs.label === AUX_TEACH_OVERLAY_LABEL) return true;
  let hasStop = false;
  let hasCancel = false;
  const stack: ApcNode[] = [...(node?.children_nodes ?? [])];
  while (stack.length && !(hasStop && hasCancel)) {
    const cur = stack.pop()!;
    const ca = cur.content_attributes;
    if (!ca) continue;
    if (ca.form_control_data?.form_control_type === 'FORM_CONTROL_TYPE_BUTTON_BUTTON') {
      const label = flat(ca.label) || flat((cur.children_nodes ?? []).map(k => k.content_attributes?.text_data?.text_content ?? '').join(' '));
      if (label === 'Stop & save') hasStop = true;
      else if (label === 'Cancel recording') hasCancel = true;
    } else if (cur.children_nodes?.length) {
      for (const child of cur.children_nodes) stack.push(child);
    }
  }
  return hasStop && hasCancel;
}

function textUnder(node: ApcNode, limit = 512): string {
  let out = '';
  const stack: ApcNode[] = [node];
  while (stack.length && out.length <= limit) {
    const current = stack.pop()!;
    const attrs = current.content_attributes ?? {};
    if (current !== node && (attrs.form_control_data || attrs.iframe_data)) continue;
    if (attrs.text_data?.text_content) out += `${attrs.text_data.text_content} `;
    const kids = current.children_nodes ?? [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
  return flat(out).slice(0, limit);
}

function collectLabels(apc: ApcMessage): Map<string, string> {
  const labels = new Map<string, string>();
  const root = apc.root_node;
  if (!root) return labels;
  const mainDoc = apc.main_frame_data?.document_identifier?.serialized_token ?? 'main';
  const stack: {node: ApcNode; doc: string}[] = [{node: root, doc: mainDoc}];
  while (stack.length) {
    const {node, doc} = stack.pop()!;
    const attrs = node.content_attributes ?? {};
    const innerDoc = attrs.iframe_data?.frame_data?.document_identifier?.serialized_token ?? doc;
    if (attrs.label_for_dom_node_id) {
      const key = `${doc}:${attrs.label_for_dom_node_id}`;
      const text = textUnder(node, 200);
      if (text) labels.set(key, labels.has(key) ? `${labels.get(key)} ${text}` : text);
    }
    const kids = node.children_nodes ?? [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push({node: kids[i]!, doc: innerDoc});
  }
  return labels;
}

/** Secret field classification over APC metadata + Context Awareness `redaction.ts` field rules. */
function secretFieldRule(control: ApcFormControlData, nodeRedaction: string | undefined, label: string): string | null {
  const controlType = strip(control.form_control_type, 'FORM_CONTROL_TYPE_');
  const decision = strip(control.redaction_decision ?? nodeRedaction, 'REDACTION_DECISION_');
  const autofill = control.coarse_autofill_field_type ?? [];
  if (controlType === 'INPUT_PASSWORD' || /_PASSWORD/.test(decision)) return 'input-type:password';
  if (autofill.includes('COARSE_AUTOFILL_FIELD_TYPE_OTP') || /_OTP/.test(decision)) return 'autocomplete:one-time-code';
  if (autofill.includes('COARSE_AUTOFILL_FIELD_TYPE_CREDIT_CARD') || /_PAYMENT_FIELD/.test(decision)) return 'autocomplete:cc-number';
  const combined = flat(`${label} ${splitIdentifiers(label)}`);
  if (combined) {
    const byLabel = fieldRule({label: combined});
    if (byLabel) return byLabel;
  }
  return null;
}

function isEditableFormControl(node: ApcNode): boolean {
  const attrs = node.content_attributes;
  const control = attrs?.form_control_data;
  if (control) {
    const type = strip(control.form_control_type, 'FORM_CONTROL_TYPE_');
    if (TEXT_CONTROL_TYPES.has(type)) return true;
  }
  if (attrs?.interaction_info?.is_editable) return true;
  return (attrs?.interaction_info?.clickability_reasons ?? []).includes('CLICKABILITY_REASON_EDITABLE');
}

// ---- Context Awareness Capture & Field Probe ----

interface AriaTreeNode {
  role: string;
  name: string;
  text?: string;
  attrs: string[];
  children: AriaTreeNode[];
}

function landmarkRoleOf(annotatedRoles: readonly string[] | undefined): string | undefined {
  if (!annotatedRoles?.length) return undefined;
  for (const role of annotatedRoles) {
    switch (role) {
      case 'ANNOTATED_ROLE_MAIN': return 'main';
      case 'ANNOTATED_ROLE_NAV': return 'navigation';
      case 'ANNOTATED_ROLE_HEADER': return 'banner';
      case 'ANNOTATED_ROLE_FOOTER': return 'contentinfo';
      case 'ANNOTATED_ROLE_ASIDE': return 'complementary';
      case 'ANNOTATED_ROLE_ARTICLE': return 'article';
      case 'ANNOTATED_ROLE_SECTION': return 'region';
      case 'ANNOTATED_ROLE_SEARCH': return 'search';
    }
  }
  return undefined;
}

function captureRoleOf(attrs: NonNullable<ApcNode['content_attributes']>): string {
  const type = strip(attrs.attribute_type, 'CONTENT_ATTRIBUTE_');
  const control = attrs.form_control_data;
  if (control) {
    const controlType = strip(control.form_control_type, 'FORM_CONTROL_TYPE_');
    const mapped = CONTROL_ROLES[controlType];
    if (mapped) return mapped;
  }
  if (attrs.anchor_data) return 'link';
  switch (type) {
    case 'HEADING': return 'heading';
    case 'PARAGRAPH': return 'paragraph';
    case 'ORDERED_LIST':
    case 'UNORDERED_LIST': return 'list';
    case 'LIST_ITEM': return 'listitem';
    case 'FORM': return 'form';
    case 'TABLE': return 'table';
    case 'TABLE_ROW': return 'row';
    case 'TABLE_CELL': return 'cell';
    case 'IFRAME': return 'iframe';
    case 'CANVAS': return 'canvas';
    case 'DIALOG_MODAL':
    case 'DIALOG_MODELESS': return 'dialog';
    case 'IMAGE': return attrs.image_data?.image_caption || attrs.label ? 'image' : 'none';
  }
  const landmark = landmarkRoleOf(attrs.annotated_roles);
  if (landmark) return landmark;
  const aria = strip(attrs.aria_role, 'AX_ROLE_').toLowerCase();
  if (aria && aria !== 'none' && aria !== 'unknown' && aria !== 'genericcontainer' && aria !== 'rootwebarea' && aria !== 'document' && aria !== 'statictext' && aria !== 'inlinetextbox') {
    return aria;
  }
  if (attrs.interaction_info?.is_editable || (attrs.interaction_info?.clickability_reasons ?? []).includes('CLICKABILITY_REASON_EDITABLE')) {
    return 'textbox';
  }
  return 'generic';
}

/** Renders a redacted APC tree into Context Awareness's `aria` capture format, applying every
 * `context-awareness/redaction.ts` field rule and value-shape rule on top of `apc_redaction.cc`. */
export function renderCaptureSnapshot(_observation: NativeObservation, apc: ApcMessage): CaptureSnapshotResult {
  const root = apc.root_node;
  const redactions: {inspected: number; byRule: Record<string, number>} = {inspected: 0, byRule: {}};
  if (!root) return {tree: '', redactions};

  const labels = collectLabels(apc);
  const mainFrame = apc.main_frame_data ?? {};
  const focusedFrame = apc.page_interaction_info?.focused_frame?.serialized_token;
  let captureIframeCount = 0;

  const bumpRule = (rule: string) => {
    redactions.byRule[rule] = (redactions.byRule[rule] ?? 0) + 1;
  };

  const finalizeNode = (role: string, name: string, text: string | undefined, nodeAttrs: string[], rawKids: AriaTreeNode[], target: AriaTreeNode[]) => {
    // Merge adjacent text leaves and collapse single-text nodes identically to page-script.ts.
    let kids = rawKids.reduce<AriaTreeNode[]>((merged, kid) => {
      const last = merged.at(-1);
      if (kid.role === 'text' && last?.role === 'text') last.text = `${last.text} ${kid.text}`;
      else merged.push(kid);
      return merged;
    }, []);
    let finalText = text;
    if (kids.length === 1 && kids[0]!.role === 'text' && finalText === undefined) {
      if (role === 'paragraph' && !name && !nodeAttrs.length) {
        target.push(kids[0]!);
        return;
      }
      if (kids[0]!.text !== name) finalText = kids[0]!.text;
      kids = [];
    } else if (kids.length && kids.every(kid => kid.role === 'text') && kids.map(kid => kid.text).join(' ') === name) {
      kids = [];
    }
    target.push({role, name, ...(finalText !== undefined ? {text: finalText} : {}), attrs: nodeAttrs, children: kids});
  };

  type CaptureFrame =
    | {kind: 'enter'; node: ApcNode; frame: ApcFrameData; target: AriaTreeNode[]}
    | {kind: 'finish'; role: string; name: string; text: string | undefined; nodeAttrs: string[]; kids: AriaTreeNode[]; target: AriaTreeNode[]};
  const treeNodes: AriaTreeNode[] = [];
  const walkStack: CaptureFrame[] = [{kind: 'enter', node: root, frame: mainFrame, target: treeNodes}];
  while (walkStack.length) {
    const entry = walkStack.pop()!;
    if (entry.kind === 'finish') {
      finalizeNode(entry.role, entry.name, entry.text, entry.nodeAttrs, entry.kids, entry.target);
      continue;
    }
    const {node, frame, target} = entry;
    if (isAuxOverlayApcNode(node)) continue;
    const attrs = node.content_attributes ?? {};
    const roles = attrs.annotated_roles ?? [];
    if (roles.includes('ANNOTATED_ROLE_CONTENT_HIDDEN')) continue;

    const type = strip(attrs.attribute_type, 'CONTENT_ATTRIBUTE_');
    const doc = frame.document_identifier?.serialized_token ?? 'main';
    const id = attrs.common_ancestor_dom_node_id;
    const refKey = id !== undefined ? `${doc}:${id}` : '';

    if (type === 'TEXT') {
      const value = flat(attrs.text_data?.text_content);
      if (value) target.push({role: 'text', name: '', text: value, attrs: [], children: []});
      continue;
    }

    const control = attrs.form_control_data;
    const controlType = strip(control?.form_control_type, 'FORM_CONTROL_TYPE_');
    const role = captureRoleOf(attrs);
    if (role === 'none') continue;

    const childFrame = attrs.iframe_data?.frame_data ?? frame;
    const pushChildren = (dest: AriaTreeNode[]) => {
      const children = node.children_nodes ?? [];
      for (let i = children.length - 1; i >= 0; i--) {
        walkStack.push({kind: 'enter', node: children[i]!, frame: childFrame, target: dest});
      }
    };

    const isEditableTextNode = Boolean(
      (control && (role === 'textbox' || role === 'searchbox' || role === 'spinbutton' || TEXT_CONTROL_TYPES.has(controlType)))
      || (!control && (role === 'textbox' || role === 'searchbox' || isEditableFormControl(node))),
    );

    if (type === 'ROOT' || (role === 'generic' && !attrs.label && !control && !isEditableTextNode && !attrs.interaction_info?.scroller_info)) {
      pushChildren(target);
      continue;
    }

    const wiredLabel = refKey ? labels.get(refKey) ?? '' : '';
    const pressed = PRESSED_CONTROL.test(controlType);
    const fromText = !isEditableTextNode && (!control || pressed || role === 'heading' || role === 'link');
    const name = flat(wiredLabel || attrs.label || (fromText ? textUnder(node, 300) : '') || control?.placeholder || control?.field_name || attrs.image_data?.image_caption);
    const nodeAttrs: string[] = [];

    if (role === 'iframe') nodeAttrs.push(`[ref=c${++captureIframeCount}]`);
    if (attrs.interaction_info?.scroller_info && (attrs.interaction_info.scroller_info.user_scrollable_vertical || attrs.interaction_info.scroller_info.user_scrollable_horizontal)) {
      nodeAttrs.push('[scrollable]');
    }
    const checked = attrs.interaction_info?.aria_checked;
    if (checked === 'ARIA_STATE_FALSE') nodeAttrs.push('[unchecked]');
    else if (checked === 'ARIA_STATE_MIXED') nodeAttrs.push('[mixed]');
    else if (control?.is_checked || checked === 'ARIA_STATE_TRUE') nodeAttrs.push('[checked]');
    if (attrs.interaction_info?.aria_pressed === 'ARIA_STATE_TRUE') nodeAttrs.push('[pressed]');
    else if (attrs.interaction_info?.aria_pressed === 'ARIA_STATE_FALSE') nodeAttrs.push('[pressed=false]');
    else if (attrs.interaction_info?.aria_pressed === 'ARIA_STATE_MIXED') nodeAttrs.push('[pressed=mixed]');
    if (attrs.interaction_info?.aria_selected === 'ARIA_STATE_TRUE') nodeAttrs.push('[selected]');
    else if (attrs.interaction_info?.aria_selected === 'ARIA_STATE_FALSE') nodeAttrs.push('[selected=false]');
    if (attrs.interaction_info?.is_disabled) nodeAttrs.push('[disabled]');
    const focused = id !== undefined && frame.frame_interaction_info?.focused_node_id === id && (!focusedFrame || focusedFrame === doc);
    if (focused) nodeAttrs.push('[focused]');
    const reasons = attrs.interaction_info?.clickability_reasons ?? [];
    if (reasons.includes('CLICKABILITY_REASON_ARIA_EXPANDED_TRUE')) nodeAttrs.push('[expanded]');
    if (control?.placeholder) nodeAttrs.push(`[placeholder=${quote(control.placeholder)}]`);
    if (role === 'canvas' && attrs.canvas_data) {
      nodeAttrs.push(`[size=${attrs.canvas_data.layout_width ?? 0}x${attrs.canvas_data.layout_height ?? 0}]`);
    }
    if (role === 'link' && attrs.anchor_data?.url) nodeAttrs.push(`[url=${quote(attrs.anchor_data.url)}]`);

    let text: string | undefined;
    if (isEditableTextNode) {
      const decision = strip(control?.redaction_decision ?? attrs.redaction_decision, 'REDACTION_DECISION_');
      const redactedByBrowser = decision.startsWith('REDACTED_');
      // `FORM_CONTROL_TYPE_CONTENT_EDITABLE` and editable containers keep their text in TEXT children rather than `field_value`.
      const rawValue = control?.field_value || (controlType === 'CONTENT_EDITABLE' || !control ? textUnder(node, 64_000) : '');
      if (rawValue || redactedByBrowser) {
        redactions.inspected++;
        const combinedLabel = [wiredLabel, attrs.label, control?.field_name, control?.placeholder].filter(Boolean).join(' ');
        const fieldMatch = secretFieldRule(control ?? {}, attrs.redaction_decision, combinedLabel);
        if (fieldMatch) {
          bumpRule(fieldMatch);
          text = REDACTED;
        } else if (redactedByBrowser) {
          bumpRule('input-type:password');
          text = REDACTED;
        } else {
          const shaped = redactValueShapes(rawValue);
          if (shaped.rule) bumpRule(shaped.rule);
          text = shaped.text;
        }
      }
      finalizeNode(role, name, text, nodeAttrs, [], target);
    } else if (control && control.select_options?.length) {
      const kids = control.select_options.map(option => ({
        role: 'option',
        name: flat(option.text ?? option.value),
        attrs: [...(option.is_selected ? ['[selected]'] : []), ...(option.is_disabled ? ['[disabled]'] : [])],
        children: [],
      }));
      finalizeNode(role, name, text, nodeAttrs, kids, target);
    } else if (!control) {
      const kids: AriaTreeNode[] = [];
      walkStack.push({kind: 'finish', role, name, text, nodeAttrs, kids, target});
      pushChildren(kids);
    } else {
      finalizeNode(role, name, text, nodeAttrs, [], target);
    }
  }

  const lines: string[] = [];
  const renderStack: {node: AriaTreeNode; depth: number}[] = [];
  for (let i = treeNodes.length - 1; i >= 0; i--) renderStack.push({node: treeNodes[i]!, depth: 0});
  while (renderStack.length) {
    const {node, depth} = renderStack.pop()!;
    const indent = '  '.repeat(depth);
    if (node.role === 'text') {
      lines.push(`${indent}- text: ${quote(node.text ?? '')}`);
      continue;
    }
    const head = [`${indent}- ${node.role}`, node.name ? quote(node.name) : '', ...node.attrs].filter(Boolean).join(' ');
    lines.push(node.children.length ? `${head}:` : node.text !== undefined ? `${head}: ${quote(node.text)}` : head);
    for (let i = node.children.length - 1; i >= 0; i--) renderStack.push({node: node.children[i]!, depth: depth + 1});
  }
  return {tree: lines.join('\n'), redactions};
}

/** Determines whether the currently focused element in an APC observation is a sensitive input
 * field (2.4 / 2.7), or `null` when nothing editable has focus. */
export function probeFocusedFieldFromApc(apc: ApcMessage): {sensitive: boolean} | null {
  const root = apc.root_node;
  const mainFrame = apc.main_frame_data;
  if (!root || !mainFrame) return null;
  const mainDoc = mainFrame.document_identifier?.serialized_token ?? 'main';
  const focusedFrameToken = apc.page_interaction_info?.focused_frame?.serialized_token ?? mainDoc;
  // Context Awareness probes the main frame's focused editable field.
  if (focusedFrameToken !== mainDoc) return null;
  const focusedId = mainFrame.frame_interaction_info?.focused_node_id ?? apc.page_interaction_info?.focused_node_id;
  if (!focusedId || focusedId <= 0) return null;

  let found: ApcNode | undefined;
  const searchStack: ApcNode[] = [root];
  while (searchStack.length && !found) {
    const node = searchStack.pop()!;
    const attrs = node.content_attributes ?? {};
    if (attrs.common_ancestor_dom_node_id === focusedId) {
      found = node;
      break;
    }
    if (attrs.iframe_data) continue;
    const kids = node.children_nodes ?? [];
    for (let i = kids.length - 1; i >= 0; i--) searchStack.push(kids[i]!);
  }
  if (!found || !isEditableFormControl(found)) return null;

  const attrs = found.content_attributes ?? {};
  const control = attrs.form_control_data ?? {};
  const labels = collectLabels(apc);
  const wiredLabel = labels.get(`${mainDoc}:${focusedId}`) ?? '';
  const combinedLabel = [wiredLabel, attrs.label, control.field_name, control.placeholder].filter(Boolean).join(' ');
  const rule = secretFieldRule(control, attrs.redaction_decision, combinedLabel);
  return {sensitive: rule !== null};
}

// ---- REPL `readPage` Native APC Block Extraction ----

const READ_SKIP_TYPES = new Set([
  'FORM_CONTROL', 'IFRAME', 'CANVAS', 'SVG_ROOT', 'VIDEO',
]);
const READ_CHROME_ROLES = new Set([
  'ANNOTATED_ROLE_NAV', 'ANNOTATED_ROLE_FOOTER', 'ANNOTATED_ROLE_ASIDE', 'ANNOTATED_ROLE_SEARCH',
]);

function apcTextLength(node: ApcNode): number {
  let total = 0;
  const stack: ApcNode[] = [node];
  while (stack.length) {
    const current = stack.pop()!;
    if (isAuxOverlayApcNode(current)) continue;
    const attrs = current.content_attributes ?? {};
    if ((attrs.annotated_roles ?? []).includes('ANNOTATED_ROLE_CONTENT_HIDDEN')) continue;
    if (READ_SKIP_TYPES.has(strip(attrs.attribute_type, 'CONTENT_ATTRIBUTE_'))) continue;
    if (attrs.text_data?.text_content) total += attrs.text_data.text_content.length;
    const kids = current.children_nodes ?? [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
  return total;
}

function headingHashes(node: ApcNode): string {
  let foundSize: string | undefined;
  const stack: ApcNode[] = [node];
  while (stack.length) {
    const current = stack.pop()!;
    const size = current.content_attributes?.text_data?.text_style?.text_size;
    if (size) {
      foundSize = size;
      break;
    }
    const kids = current.children_nodes ?? [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
  switch (foundSize) {
    case 'TEXT_SIZE_XL': return '#';
    case 'TEXT_SIZE_L': return '##';
    case 'TEXT_SIZE_M_DEFAULT': return '###';
    case 'TEXT_SIZE_S': return '####';
    case 'TEXT_SIZE_XS': return '#####';
    default: return '##';
  }
}

/** Converts a browser-redacted APC observation into `readPage`'s exact `Extracted` block format
 * (headings, paragraphs, lists, tables, blockquotes, code blocks, optional links, and part cursor). */
export function extractBlocksFromApc(
  observation: NativeObservation,
  apc: ApcMessage,
  options: {links?: boolean; part?: {offset: number; chars: number; charOffset?: number}} = {},
): ExtractedBlocksResult {
  const main = apc.main_frame_data ?? {};
  const title = observation.title ?? main.title ?? '';
  const url = observation.url ?? main.url ?? '';
  const root = apc.root_node;
  if (!root) return {title, url, blocks: [], cut: false, ...(observation.settled === false ? {loading: true} : {})};

  let pageOrigin: string | undefined;
  try { pageOrigin = new URL(url).origin; } catch {}

  const pageLength = apcTextLength(root);
  const mains: ApcNode[] = [], articles: ApcNode[] = [];
  const landmarkStack: ApcNode[] = [root];
  while (landmarkStack.length) {
    const node = landmarkStack.pop()!;
    const attrs = node.content_attributes ?? {};
    const roles = attrs.annotated_roles ?? [];
    if (roles.includes('ANNOTATED_ROLE_CONTENT_HIDDEN') || attrs.iframe_data) continue;
    if (roles.includes('ANNOTATED_ROLE_MAIN')) mains.push(node);
    if (roles.includes('ANNOTATED_ROLE_ARTICLE')) articles.push(node);
    const kids = node.children_nodes ?? [];
    for (let i = kids.length - 1; i >= 0; i--) landmarkStack.push(kids[i]!);
  }
  mains.sort((a, b) => apcTextLength(b) - apcTextLength(a));

  let startNode: ApcNode = root;
  let stripChrome = false;
  if (mains[0] && apcTextLength(mains[0]) >= Math.min(1500, pageLength / 4)) {
    startNode = mains[0];
  } else if (articles.length === 1 && apcTextLength(articles[0]!) >= pageLength / 2) {
    startNode = articles[0]!;
  } else {
    stripChrome = true;
  }

  const collect = (shouldStripChrome: boolean): ExtractedBlocksResult => {
    const skippedNode = (node: ApcNode, inMainOrArticle: boolean): boolean => {
      if (isAuxOverlayApcNode(node)) return true;
      const attrs = node.content_attributes ?? {};
      const roles = attrs.annotated_roles ?? [];
      if (roles.includes('ANNOTATED_ROLE_CONTENT_HIDDEN')) return true;
      const type = strip(attrs.attribute_type, 'CONTENT_ATTRIBUTE_');
      if (READ_SKIP_TYPES.has(type)) return true;
      if (!shouldStripChrome) return false;
      if (roles.some(role => READ_CHROME_ROLES.has(role))) return true;
      if (roles.includes('ANNOTATED_ROLE_HEADER') && !inMainOrArticle) return true;
      return false;
    };

    const blocks: Block[] = [];
    const {links = false, part} = options;
    let skipped = 0, inPart = 0, cut = false, tables = 0;
    let priorHeader: Block | undefined, tableHeader: Block | undefined;

  const push = (block: Block) => {
    if (cut || !block.text.trim()) return;
    if (!part) {
      blocks.push(block);
      return;
    }
    if (skipped < part.offset) {
      skipped++;
      if (block.header) priorHeader = block;
      return;
    }
    if (inPart >= part.chars) { cut = true; return; }
    const charStart = !blocks.length ? Math.min(part.charOffset ?? 0, block.text.length) : 0;
    if (!blocks.length && block.type === 'row' && priorHeader?.table === block.table) tableHeader = priorHeader;
    let end = Math.min(block.text.length, charStart + part.chars - inPart);
    if (end < block.text.length && end > charStart && /[\uD800-\uDBFF]/.test(block.text[end - 1]!)) end--;
    const text = block.text.slice(charStart, end);
    cut = end < block.text.length;
    blocks.push({...block, text, charStart, moreText: cut});
    inPart += text.length + 2;
  };

  const tidy = (text: string): string => text.split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');

  const inline = (start: ApcNode, initialInMain: boolean): string => {
    const rootParts: string[] = [];
    type InlineFrame =
      | {done: false; node: ApcNode; inMain: boolean; target: string[]}
      | {done: true; type: string; attrs: NonNullable<ApcNode['content_attributes']>; parts: string[]; target: string[]};
    const stack: InlineFrame[] = [{done: false, node: start, inMain: initialInMain, target: rootParts}];
    while (stack.length) {
      const frame = stack.pop()!;
      if (frame.done) {
        const inner = frame.parts.join('');
        if (frame.attrs.aria_role === 'AX_ROLE_CODE' && inner.trim()) {
          frame.target.push(`\`${inner.trim()}\``);
        } else if (frame.type === 'ANCHOR' && links && frame.attrs.anchor_data?.url && inner.trim()) {
          let href = frame.attrs.anchor_data.url;
          try {
            const parsed = new URL(href, url || undefined);
            if (pageOrigin && parsed.origin === pageOrigin) href = `${parsed.pathname}${parsed.search}${parsed.hash}`;
            else href = parsed.href;
          } catch {}
          frame.target.push(`[${inner.trim()}](${href})`);
        } else if (inner) {
          frame.target.push(inner);
        }
        continue;
      }
      const {node, inMain, target} = frame;
      if (skippedNode(node, inMain)) continue;
      const attrs = node.content_attributes ?? {};
      const type = strip(attrs.attribute_type, 'CONTENT_ATTRIBUTE_');
      if (type === 'TEXT') {
        target.push((attrs.text_data?.text_content ?? '').replace(/\s+/g, ' '));
        continue;
      }
      if (type === 'IMAGE') {
        if (attrs.image_data?.image_caption) target.push(`[image: ${attrs.image_data.image_caption}]`);
        continue;
      }
      const nextInMain = inMain || (attrs.annotated_roles ?? []).some(r => r === 'ANNOTATED_ROLE_MAIN' || r === 'ANNOTATED_ROLE_ARTICLE');
      const parts: string[] = [];
      stack.push({done: true, type, attrs, parts, target});
      const kids = node.children_nodes ?? [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push({done: false, node: kids[i]!, inMain: nextInMain, target: parts});
    }
    return rootParts.join('');
  };

  const isBlockNode = (node: ApcNode): boolean => {
    const attrs = node.content_attributes ?? {};
    const type = strip(attrs.attribute_type, 'CONTENT_ATTRIBUTE_');
    if (['CONTAINER', 'HEADING', 'PARAGRAPH', 'ORDERED_LIST', 'UNORDERED_LIST', 'LIST_ITEM', 'TABLE', 'FORM', 'DIALOG_MODAL', 'DIALOG_MODELESS'].includes(type)) return true;
    return attrs.aria_role === 'AX_ROLE_BLOCKQUOTE';
  };

  const tableOf = (tableNode: ApcNode, inMainOrArticle: boolean) => {
    const caption = tableNode.content_attributes?.table_data?.table_name;
    if (caption) push({type: 'para', text: flat(caption)});
    const rows: ApcNode[] = [];
    const rowStack: ApcNode[] = [];
    const topKids = tableNode.children_nodes ?? [];
    for (let i = topKids.length - 1; i >= 0; i--) rowStack.push(topKids[i]!);
    while (rowStack.length) {
      const child = rowStack.pop()!;
      if (skippedNode(child, inMainOrArticle)) continue;
      const type = strip(child.content_attributes?.attribute_type, 'CONTENT_ATTRIBUTE_');
      if (type === 'TABLE_ROW') rows.push(child);
      else if (type !== 'TABLE') {
        const kids = child.children_nodes ?? [];
        for (let i = kids.length - 1; i >= 0; i--) rowStack.push(kids[i]!);
      }
    }
    const parsedRows = rows.map(row => {
      const cells = (row.children_nodes ?? []).filter(c => strip(c.content_attributes?.attribute_type, 'CONTENT_ATTRIBUTE_') === 'TABLE_CELL');
      return {
        rowType: row.content_attributes?.table_row_data?.type,
        cells,
        values: cells.map(cell => tidy(inline(cell, inMainOrArticle)).replace(/\n/g, ' ').replace(/\|/g, '\\|')),
      };
    });
    const columns = parsedRows.reduce((width, row) => Math.max(width, row.cells.length), 0);
    const id = tables++;
    for (const [index, row] of parsedRows.entries()) {
      if (cut) break;
      if (parsedRows.length < 2 || columns < 2) {
        push({type: 'para', text: row.values.filter(Boolean).join(' · ')});
        continue;
      }
      const header = index === 0 && (
        row.rowType === 'TABLE_ROW_TYPE_HEADER'
        || row.cells.some(c => c.content_attributes?.aria_role === 'AX_ROLE_COLUMNHEADER')
      );
      const line = `| ${[...row.values, ...Array<string>(columns - row.values.length).fill('')].join(' | ')} |`;
      push({type: 'row', table: id, header, text: header ? `${line}\n| ${Array<string>(columns).fill('---').join(' | ')} |` : line});
    }
  };

  type ApcTask =
    | {kind: 'walk'; children: ApcNode[]; index: number; run: string; inMain: boolean; list?: {depth: number}}
    | {kind: 'list'; children: ApcNode[]; index: number; ordered: boolean; number: number; depth: number; inMain: boolean};
  const nextMainOf = (node: ApcNode, inMain: boolean) =>
    inMain || (node.content_attributes?.annotated_roles ?? []).some(r => r === 'ANNOTATED_ROLE_MAIN' || r === 'ANNOTATED_ROLE_ARTICLE');
  const tasks: ApcTask[] = [{kind: 'walk', children: startNode.children_nodes ?? [], index: 0, run: '', inMain: nextMainOf(startNode, !shouldStripChrome)}];
  while (tasks.length && !cut) {
    const task = tasks.pop()!;
    if (task.kind === 'walk') {
      let {index, run} = task;
      const {children, inMain, list} = task;
      let paused = false;
      while (index < children.length && !cut) {
        const child = children[index++]!;
        if (skippedNode(child, inMain)) continue;
        const attrs = child.content_attributes ?? {};
        const type = strip(attrs.attribute_type, 'CONTENT_ATTRIBUTE_');
        if (!isBlockNode(child)) {
          run += inline(child, inMain);
          continue;
        }
        const pendingText = tidy(run);
        run = '';
        if (pendingText) push({type: 'para', text: pendingText});
        if (cut) break;
        if (type === 'HEADING') {
          const text = (tidy(inline(child, inMain)) || flat(attrs.label)).replace(/\n/g, ' ');
          if (text) push({type: 'heading', text: `${headingHashes(child)} ${text}`});
        } else if (attrs.aria_role === 'AX_ROLE_BLOCKQUOTE') {
          const text = tidy(inline(child, inMain));
          if (text) push({type: 'quote', text: text.split('\n').map(line => `> ${line}`).join('\n')});
        } else if (type === 'ORDERED_LIST' || type === 'UNORDERED_LIST') {
          tasks.push({kind: 'walk', children, index, run: '', inMain, ...list ? {list} : {}});
          tasks.push({kind: 'list', children: child.children_nodes ?? [], index: 0, ordered: type === 'ORDERED_LIST', number: 1, depth: list ? list.depth + 1 : 0, inMain});
          paused = true;
          break;
        } else if (type === 'TABLE') {
          tableOf(child, inMain);
        } else {
          tasks.push({kind: 'walk', children, index, run: '', inMain, ...list ? {list} : {}});
          tasks.push({kind: 'walk', children: child.children_nodes ?? [], index: 0, run: '', inMain: nextMainOf(child, inMain), ...list ? {list} : {}});
          paused = true;
          break;
        }
      }
      if (!paused && !cut) {
        const trailing = tidy(run);
        if (trailing) push({type: 'para', text: trailing});
      }
      continue;
    }
    let {index, number} = task;
    const {children, ordered, depth, inMain} = task;
    while (index < children.length && !cut) {
      const child = children[index++]!;
      if (skippedNode(child, inMain)) continue;
      const type = strip(child.content_attributes?.attribute_type, 'CONTENT_ATTRIBUTE_');
      if (type !== 'LIST_ITEM') {
        tasks.push({kind: 'list', children, index, ordered, number, depth, inMain});
        tasks.push({kind: 'walk', children: child.children_nodes ?? [], index: 0, run: '', inMain: nextMainOf(child, inMain), list: {depth}});
        break;
      }
      const pieces: string[] = [];
      let run = '';
      const nested: {node: ApcNode; ordered: boolean}[] = [];
      for (const grand of child.children_nodes ?? []) {
        if (skippedNode(grand, inMain)) continue;
        const gType = strip(grand.content_attributes?.attribute_type, 'CONTENT_ATTRIBUTE_');
        if (gType === 'ORDERED_LIST' || gType === 'UNORDERED_LIST') {
          nested.push({node: grand, ordered: gType === 'ORDERED_LIST'});
        } else if (isBlockNode(grand)) {
          if (tidy(run)) pieces.push(tidy(run));
          run = '';
          const piece = tidy(inline(grand, inMain));
          if (piece) pieces.push(piece);
        } else {
          run += inline(grand, inMain);
        }
      }
      if (tidy(run)) pieces.push(tidy(run));
      const few = pieces.length > 1 && pieces.length <= 5 && pieces.every(piece => piece.length <= 80 && !piece.includes('\n'));
      const text = (few ? pieces.join(' · ') : pieces.join(' ')).replace(/\n/g, ' ');
      const marker = ordered ? `${number++}. ` : '- ';
      if (text) push({type: 'item', text: `${'  '.repeat(depth)}${marker}${text}`});
      if (nested.length && !cut) {
        tasks.push({kind: 'list', children, index, ordered, number, depth, inMain});
        for (let i = nested.length - 1; i >= 0; i--) {
          const sub = nested[i]!;
          tasks.push({kind: 'list', children: sub.node.children_nodes ?? [], index: 0, ordered: sub.ordered, number: 1, depth: depth + 1, inMain});
        }
        break;
      }
    }
  }
    return {title, url, blocks, cut, ...(skipped ? {skipped} : {}), ...(tableHeader ? {tableHeader} : {})};
  };

  let extracted = collect(stripChrome);
  if (stripChrome && !extracted.blocks.length && !extracted.skipped && observation.settled !== false) {
    extracted = collect(false);
  }
  if (!extracted.blocks.length && !extracted.skipped && observation.settled === false) {
    return {loading: true, title, url, blocks: [], cut: false};
  }
  return extracted;
}
