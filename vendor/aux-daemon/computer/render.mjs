import defaultApcSchema from './apc-schema.json' with {type: 'json'};
import {decode} from './apc.mjs';

const strip = (value, prefix) => String(value ?? '').replace(prefix, '');
/** Normalizes proto AriaState (UNSPECIFIED/absent -> undefined, FALSE -> false, TRUE -> true, MIXED -> 'mixed'). */
function ariaState(value) {
  if (value === 'ARIA_STATE_TRUE' || value === 2) return true;
  if (value === 'ARIA_STATE_FALSE' || value === 1) return false;
  if (value === 'ARIA_STATE_MIXED' || value === 3) return 'mixed';
  return undefined;
}
const ROLES = {INPUT_TEXT: 'textbox', INPUT_EMAIL: 'textbox', INPUT_TELEPHONE: 'textbox', INPUT_URL: 'textbox', INPUT_SEARCH: 'searchbox', INPUT_PASSWORD: 'password',
  INPUT_NUMBER: 'spinbutton', TEXT_AREA: 'textbox', CONTENT_EDITABLE: 'textbox', SELECT_ONE: 'combobox', SELECT_MULTIPLE: 'listbox', INPUT_CHECKBOX: 'checkbox',
  INPUT_RADIO: 'radio', INPUT_RANGE: 'slider', INPUT_FILE: 'file', BUTTON_BUTTON: 'button', BUTTON_SUBMIT: 'button', BUTTON_RESET: 'button', BUTTON_POPOVER: 'button',
  INPUT_BUTTON: 'button', INPUT_SUBMIT: 'button', INPUT_RESET: 'button', INPUT_IMAGE: 'button'};
const SUBMITS = new Set(['BUTTON_SUBMIT', 'INPUT_SUBMIT', 'INPUT_IMAGE']);
/** The controls that are pressed, and named by what they say. */
const PRESSED = /^(BUTTON_|INPUT_(BUTTON|SUBMIT|RESET|IMAGE)$)/;
// A button or custom ARIA widget that acts as a toggle or choice reads as that role.
const CHOICE_ROLES = {switch: 'switch', checkbox: 'checkbox', radiobutton: 'radio', tab: 'tab', menuitemcheckbox: 'menuitemcheckbox', menuitemradio: 'menuitemradio'};
const COMBOBOX_ARIA = new Set(['combobox', 'comboboxgrouping', 'comboboxselect', 'comboboxmenubutton', 'textfieldwithcombobox']);
const OPTION_ARIA = new Set(['listboxoption', 'menulistoption']);
// The controls whose whole text the page content carries (including contenteditable, whose text lives in TEXT children).
const TEXT_FIELDS = new Set(['INPUT_TEXT', 'INPUT_EMAIL', 'INPUT_TELEPHONE', 'INPUT_URL', 'INPUT_SEARCH', 'INPUT_NUMBER', 'TEXT_AREA', 'CONTENT_EDITABLE']);
// Native scopes match Chromium apc_redaction.cc ScopeRole (used in recordPath); extra scopes enrich daemon within/disambiguation.
const NATIVE_SCOPE_ROLES = {TABLE_ROW: 'row', FORM: 'form', DIALOG_MODAL: 'dialog', DIALOG_MODELESS: 'dialog'};
const EXTRA_SCOPE_TYPES = {LIST_ITEM: 'listitem'};
const EXTRA_SCOPE_ARIA = {listitem: 'listitem', article: 'article', treeitem: 'treeitem', grid: 'grid', treegrid: 'grid', row: 'row', dialog: 'dialog', alertdialog: 'dialog', form: 'form'};
const SECTIONS = new Set(['HEADING', 'FORM', 'IFRAME', 'DIALOG_MODAL', 'DIALOG_MODELESS', 'CANVAS', 'TABLE', 'VIDEO']);
const CHROME = new Set(['ANNOTATED_ROLE_NAV', 'ANNOTATED_ROLE_HEADER', 'ANNOTATED_ROLE_FOOTER', 'ANNOTATED_ROLE_ASIDE']);
const NAME_CHARS = 300, LABEL_CHARS = 200, SCOPE_CHARS = 1000, VIEW_VALUE_CHARS = 1000, DEPTH_MAX = 32, CONTENT_EDITABLE_CHARS = 64_000;
/** Native <select> elements beyond this many options show selected + sample inline; full list stays on target.options for find/select. */
const SELECT_INLINE_LIMIT = 15, SELECT_SAMPLE = 8;

function sensitive(control) {
  if (!control) return false;
  const decision = strip(control.redaction_decision, 'REDACTION_DECISION_');
  if (/_PASSWORD|_OTP/.test(decision) && !/^NO_REDACTION/.test(decision)) return true;
  if (control.form_control_type === 'FORM_CONTROL_TYPE_INPUT_PASSWORD') return true;
  return (control.coarse_autofill_field_type ?? []).some(type => /OTP/.test(type));
}

const visible = box => box && box.width > 0 && box.height > 0;
const AUX_TEACH_OVERLAY_LABEL = 'Aux Fast Action recording';
/** Whether an APC node is Aux's own Teach recording pill overlay (never real page content). */
function isAuxOverlayNode(node) {
  const a = node?.content_attributes;
  if (!a || a.aria_role !== 'AX_ROLE_STATUS') return false;
  if (a.label === AUX_TEACH_OVERLAY_LABEL) return true;
  let hasStop = false, hasCancel = false;
  const stack = [...(node.children_nodes ?? [])];
  while (stack.length && !(hasStop && hasCancel)) {
    const cur = stack.pop(), ca = cur?.content_attributes;
    if (!ca) continue;
    if (ca.form_control_data?.form_control_type === 'FORM_CONTROL_TYPE_BUTTON_BUTTON') {
      const label = (ca.label || '').trim();
      const text = (cur.children_nodes ?? []).map(k => k.content_attributes?.text_data?.text_content ?? '').join(' ').replace(/\s+/g, ' ').trim();
      const name = label || text;
      if (name === 'Stop & save') hasStop = true;
      else if (name === 'Cancel recording') hasCancel = true;
    } else if (cur.children_nodes?.length) {
      for (const child of cur.children_nodes) stack.push(child);
    }
  }
  return hasStop && hasCancel;
}
/** A link's address as the model reads it: the path on the page's own site, the whole address elsewhere. */
function address(url, pageOrigin) {
  try {
    const parsed = new URL(url);
    return parsed.origin === pageOrigin ? `${parsed.pathname}${parsed.search}${parsed.hash}` : url;
  } catch { return url; }
}
/** A control's text as the browser's own role and name check reads it (contract revision 12; apc_redaction.cc TextOf): the
 * text under it up to `limit` bytes, ASCII white space folded, cut to `limit` UTF-8 bytes without splitting a character. */
function browserText(node, limit) {
  let out = '', bytes = 0, needSpace = false, done = false;
  (function walk(n) {
    if (done) return;
    const a = n.content_attributes ?? {};
    if (n !== node && (a.form_control_data || a.iframe_data)) return;
    const s = a.text_data?.text_content;
    if (s) {
      for (let i = 0; i < s.length;) {
        const code = s.charCodeAt(i);
        if (code === 32 || (code >= 9 && code <= 13)) {
          if (bytes > 0) needSpace = true;
          i++;
          continue;
        }
        if (needSpace) {
          if (bytes + 1 > limit) { done = true; return; }
          out += ' ';
          bytes++;
          needSpace = false;
        }
        if (code < 0x80) {
          if (bytes + 1 > limit) { done = true; return; }
          out += s[i++];
          bytes++;
          continue;
        }
        const cp = s.codePointAt(i);
        const step = cp > 0xffff ? 2 : 1;
        const width = cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
        if (bytes + width > limit) { done = true; return; }
        out += step === 2 ? s.slice(i, i + 2) : s[i];
        bytes += width;
        i += step;
      }
      if (bytes > 0) needSpace = true;
    }
    for (const child of n.children_nodes ?? []) {
      walk(child);
      if (done) return;
    }
  })(node);
  return out;
}
/** A contenteditable editor's plain text from its child TEXT nodes (mirrors Chromium apc_redaction.cc RawText). */
function rawTextOf(node, limit = CONTENT_EDITABLE_CHARS) {
  let text = '';
  (function walk(n) {
    if (text.length >= limit) return;
    const a = n.content_attributes ?? {};
    if (n !== node && a.iframe_data) return;
    if (a.text_data?.text_content) text += a.text_data.text_content;
    for (const child of n.children_nodes ?? []) walk(child);
  })(node);
  return text.trim().slice(0, limit);
}
/** Formats a <select>'s options for inline display; large lists show selected + sample while target.options keeps all. */
function formatSelectOptions(choices) {
  if (!choices?.length) return '';
  const labelCounts = new Map();
  for (const option of choices) labelCounts.set(option.text, (labelCounts.get(option.text) ?? 0) + 1);
  const show = o => {
    const distinction = labelCounts.get(o.text) > 1 || !o.text ? ` [value=${JSON.stringify(o.value ?? '')}]` : '';
    return `${o.is_selected ? '*' : ''}${o.text ?? ''}${distinction}${o.is_disabled ? ' [disabled]' : ''}`;
  };
  if (choices.length <= SELECT_INLINE_LIMIT) return ` (${choices.map(show).join(' | ')})`;
  const picked = [], seen = new Set();
  for (let i = 0; i < choices.length; i++) if (choices[i].is_selected) { picked.push(choices[i]); seen.add(i); }
  for (let i = 0; i < choices.length && picked.length < SELECT_SAMPLE; i++) if (!seen.has(i)) { picked.push(choices[i]); seen.add(i); }
  const omitted = choices.length - picked.length;
  return ` (${picked.map(show).join(' | ')}${omitted > 0 ? ` | +${omitted} more of ${choices.length}; use find` : ''})`;
}
/** How much of a label and of a control's own text the browser's check names it by. */
const BROWSER_LABEL_BYTES = 60, BROWSER_NAME_BYTES = 80;
const clock = ms => { const s = Math.max(0, Math.round(Number(ms) / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
/** Which ways a scroll container has more than it shows, from its scroller info; empty when it shows everything. */
function moreOf(scroller) {
  if (!scroller) return [];
  const bounds = scroller.scrolling_bounds ?? {}, area = scroller.visible_area ?? {}, x = area.x ?? 0, y = area.y ?? 0;
  return [
    scroller.user_scrollable_vertical && y > 0 && 'more above',
    scroller.user_scrollable_vertical && y + (area.height ?? 0) < (bounds.height ?? 0) - 1 && 'more below',
    scroller.user_scrollable_horizontal && x > 0 && 'more left',
    scroller.user_scrollable_horizontal && x + (area.width ?? 0) < (bounds.width ?? 0) - 1 && 'more right',
  ].filter(Boolean);
}

/** Decodes a base64-encoded AnnotatedPageContent protobuf using Chromium's bundled schema. */
export function decodeApc(base64, schema = defaultApcSchema) {
  return decode(schema, Buffer.from(base64, 'base64'), 'AnnotatedPageContent');
}

export function createRenderer(schema = defaultApcSchema) {
  // The viewport and whole page share the decoded tree, labels, geometry and names.
  const prepared = new WeakMap();
  function pageContent(observation) {
    const cached = prepared.get(observation);
    if (cached) return cached;
    const apc = decode(schema, Buffer.from(observation.apc, 'base64'), 'AnnotatedPageContent');
    // `known`: the labels as the browser's check reads them, the first for each control.
    const root = apc.root_node ?? {}, labels = new Map(), known = new Map(), names = new WeakMap();
    let shift;
    const textOf = (node, limit = NAME_CHARS) => {
      const at = names.get(node) ?? names.set(node, new Map()).get(node);
      if (at.has(limit)) return at.get(limit);
      let text = '';
      (function walk(n) {
        if (text.length > limit) return;
        const a = n.content_attributes ?? {};
        if (n !== node && (a.form_control_data || a.iframe_data)) return;
        if (a.text_data?.text_content) text += `${a.text_data.text_content} `;
        for (const child of n.children_nodes ?? []) walk(child);
      })(node);
      const name = text.replace(/\s+/g, ' ').trim().slice(0, limit);
      at.set(limit, name);
      return name;
    };
    // A node wholly in view gives the offset between document and viewport coordinates.
    // A label names its control by DOM id, within its document.
    const frames = [];
    (function collect(n, doc) {
      const a = n.content_attributes ?? {}, inner = a.iframe_data?.frame_data?.document_identifier?.serialized_token ?? doc;
      const framed = a.iframe_data?.frame_data;
      if (framed) frames.push(framed.url || framed.security_origin?.value || '');
      const outer = a.geometry?.outer_bounding_box, seen = a.geometry?.visible_bounding_box;
      if (shift === undefined && n !== root && visible(seen) && outer && outer.width === seen.width && outer.height === seen.height) shift = (outer.y ?? 0) - (seen.y ?? 0);
      if (a.label_for_dom_node_id) {
        const control = `${doc}:${a.label_for_dom_node_id}`;
        labels.set(control, textOf(n, LABEL_CHARS));
        if (!known.has(control)) known.set(control, browserText(n, BROWSER_LABEL_BYTES));
      }
      for (const child of n.children_nodes ?? []) collect(child, inner);
    })(root, apc.main_frame_data?.document_identifier?.serialized_token ?? 'main');
    const content = {apc, root, labels, known, shift: shift ?? 0, textOf, frames: frames.filter(Boolean)};
    prepared.set(observation, content);
    return content;
  }

  /** {text, targets, rows, frames, view}; frames: the addresses of the page's frames. scope "viewport" (default), "page", or
   * "both" (the view, with the whole page as `page`, from one walk). Targets are keyed by the contract's ref.
   * rows: one per line under the title and address, {text, ref?, part?, top, width, height, seen}; view: {height}. */
  return function render(observation, {scope = 'viewport', alias = token => token, visual = false} = {}) {
    const {apc, root, labels, known, shift, textOf, frames} = pageContent(observation);
    const main = apc.main_frame_data ?? {}, pageUrl = observation.url ?? main.url ?? '';
    let pageOrigin = null;
    try { pageOrigin = new URL(pageUrl).origin; } catch {}
    const head = [`# ${observation.title ?? main.title ?? ''}`, pageUrl];
    // What the page's main frame says of itself, under its title and address: the text selected, and what it plays.
    const selected = main.frame_interaction_info?.selection?.selected_text?.trim();
    if (selected) head.push(`selected text: "${selected.length > VIEW_VALUE_CHARS ? `${selected.slice(0, VIEW_VALUE_CHARS)}…` : selected}"`);
    const media = main.media_data;
    if (media && (media.title || media.duration_milliseconds)) {
      const what = [media.title && `"${media.title}"`, media.artist && `by ${media.artist}`].filter(Boolean).join(' ');
      head.push(`media${what ? ` ${what}` : ''} ${media.is_playing ? 'playing' : 'paused'}${media.duration_milliseconds ? ` ${clock(media.current_position_milliseconds ?? 0)} / ${clock(media.duration_milliseconds)}` : ''}`);
    }
    const focusedFrame = apc.page_interaction_info?.focused_frame?.serialized_token;
    const wantView = scope !== 'page', wantPage = scope !== 'viewport';
    const bodyText = [], tables = [];
    let completeText = true;
    const viewOut = wantView ? {lines: [...head], targets: new Map(), rows: []} : null;
    const pageOut = wantPage ? {lines: [...head], targets: new Map(), rows: []} : null;
    const place = node => {
      const outer = node.content_attributes?.geometry?.outer_bounding_box, seen = node.content_attributes?.geometry?.visible_bounding_box;
      return {top: (outer?.y ?? 0) - shift, width: outer?.width ?? 0, height: outer?.height ?? 0, seen: visible(seen)};
    };

    // Per output, its own depth and quiet (the text below a node whose name was taken from that text, or below a <label>):
    // a node out of view gives the view no line, so its children sit higher there and its text isn't hushed.
    (function walk(n, viewDepth, pageDepth, frame, form, viewQuiet, pageQuiet, scopes, part, table, row, cell) {
      if (isAuxOverlayNode(n)) return;
      const a = n.content_attributes ?? {}, type = strip(a.attribute_type, 'CONTENT_ATTRIBUTE_'), id = a.common_ancestor_dom_node_id;
      const aria = strip(a.aria_role, 'AX_ROLE_').toLowerCase();
      // The main content keeps what is inside it, its own header and footer included.
      const roles = a.annotated_roles ?? [];
      if (roles.includes('ANNOTATED_ROLE_MAIN')) part = 'main';
      else if (!part && roles.some(role => CHROME.has(role))) part = 'chrome';
      const doc = frame.document_identifier?.serialized_token ?? 'main', ref = `${doc}:${id}`, reasons = (a.interaction_info?.clickability_reasons ?? []).map(r => strip(r, 'CLICKABILITY_REASON_'));
      const control = a.form_control_data, controlType = strip(control?.form_control_type, 'FORM_CONTROL_TYPE_');
      const fieldset = controlType === 'FIELDSET';
      const actionable = !!(control || a.anchor_data || reasons.length || a.interaction_info?.is_editable);
      const nativeScopeRole = NATIVE_SCOPE_ROLES[type];
      const scopeRole = nativeScopeRole ?? EXTRA_SCOPE_TYPES[type] ?? EXTRA_SCOPE_ARIA[aria];
      if (type === 'TABLE' || (!table && (aria === 'grid' || aria === 'treegrid' || aria === 'table'))) {
        table = [];
        tables.push(table);
        row = cell = undefined;
      } else if (table && (type === 'TABLE_ROW' || aria === 'row')) {
        const hasHeaderCell = n.children_nodes?.some(c => c.content_attributes?.aria_role === 'AX_ROLE_COLUMNHEADER') ?? false;
        row = {header: a.table_row_data?.type === 'TABLE_ROW_TYPE_HEADER' || hasHeaderCell, cells: []};
        table.push(row);
        cell = undefined;
      } else if (row && (type === 'TABLE_CELL' || aria === 'gridcell' || aria === 'cell' || aria === 'columnheader' || aria === 'rowheader')) {
        cell = [];
        row.cells.push(cell);
      }
      if (a.iframe_data?.redacted_frame_metadata) completeText = false;
      if (type === 'TEXT' && a.text_data?.text_content) bodyText.push(a.text_data.text_content);
      if (scopeRole) {
        const text = [a.label, browserText(n, SCOPE_CHARS)].filter(Boolean).join(' ');
        let anchor = a.label;
        if (!anchor && scopeRole === 'row') {
          for (const child of n.children_nodes ?? []) {
            const ca = child.content_attributes;
            const isCell = ca?.attribute_type === 'CONTENT_ATTRIBUTE_TABLE_CELL'
              || ca?.aria_role === 'AX_ROLE_GRIDCELL' || ca?.aria_role === 'AX_ROLE_CELL' || ca?.aria_role === 'AX_ROLE_ROWHEADER';
            if (!isCell) continue;
            anchor = browserText(child, SCOPE_CHARS);
            if (anchor) break;
          }
        }
        scopes = [...scopes, {role: scopeRole, text, anchor, ...(!nativeScopeRole && {native: false})}];
      }
      const inView = visible(a.geometry?.visible_bounding_box), more = n === root ? [] : moreOf(a.interaction_info?.scroller_info);
      const visibleBox = a.geometry?.visible_bounding_box, dpr = observation.viewport?.deviceScaleFactor || 1;
      const point = inView ? {x: Math.round(((visibleBox.x ?? 0) + visibleBox.width / 2) / dpr), y: Math.round(((visibleBox.y ?? 0) + visibleBox.height / 2) / dpr)} : undefined;
      // What the node reads as, the same in both outputs but for a long field's value, which the view shortens.
      let body, viewBody, hushes = false, target;
      if (type === 'TEXT') body = a.text_data?.text_content;
      else if (actionable) {
        const pressed = PRESSED.test(controlType);
        const browserChoice = pressed ? CHOICE_ROLES[aria] : undefined;
        const choice = !control || pressed ? CHOICE_ROLES[aria] : undefined;
        const isEditable = !!(controlType === 'CONTENT_EDITABLE' || a.interaction_info?.is_editable || reasons.includes('EDITABLE'));
        const contentEditable = controlType === 'CONTENT_EDITABLE' || (!control && isEditable);
        const mappedAria = !control && COMBOBOX_ARIA.has(aria) ? 'combobox' : !control && OPTION_ARIA.has(aria) ? 'option' : aria;
        const role = choice ?? ROLES[controlType] ?? (a.anchor_data ? 'link' : mappedAria && mappedAria !== 'unknown' && mappedAria !== 'none' && mappedAria !== 'generic' ? mappedAria : isEditable ? 'textbox' : 'clickable');
        const browserRole = browserChoice ?? ROLES[controlType] ?? (a.anchor_data ? 'link' : aria && aria !== 'unknown' && aria !== 'none' && aria !== 'generic' ? aria : reasons.includes('EDITABLE') ? 'textbox' : 'clickable');
        const fromText = !control || pressed;
        const explicitLabel = labels.get(ref) || a.label;
        const name = explicitLabel || (fromText ? textOf(n) : control.placeholder || control.field_name) || '';
        if (fromText && name && !explicitLabel) hushes = true;
        const secret = sensitive(control);
        // A toggle named by a label says its state in its own text (a switch's "On"), which is not read as its children.
        const said = choice && explicitLabel ? textOf(n) : '';
        if (said && said !== name) hushes = true;
        const field = controlType === 'CONTENT_EDITABLE' ? (control.field_value || rawTextOf(n))
          : contentEditable ? rawTextOf(n) : control?.field_value;
        const showField = !!(field && !pressed && (!contentEditable || explicitLabel || field !== name));
        if (contentEditable && showField) hushes = true;
        const shown = value => (said && said !== name ? ` = "${said}"` : showField ? (secret ? ' = [redacted]' : ` = "${value}"`) : '');
        const url = a.anchor_data?.url ? address(a.anchor_data.url, frame.security_origin?.value ?? pageOrigin) : '';
        const choices = !secret && control?.select_options;
        const options = formatSelectOptions(choices);
        const focused = frame.frame_interaction_info?.focused_node_id === id && (!focusedFrame || focusedFrame === doc);
        const ariaChecked = ariaState(a.interaction_info?.aria_checked);
        const ariaPressed = ariaState(a.interaction_info?.aria_pressed);
        const ariaSelected = ariaState(a.interaction_info?.aria_selected);
        const isNativeCheckable = controlType === 'INPUT_CHECKBOX' || controlType === 'INPUT_RADIO';
        const checked = ariaChecked ?? (isNativeCheckable ? control.is_checked === true : undefined);
        const open = reasons.includes('ARIA_EXPANDED_TRUE'), closed = reasons.includes('ARIA_EXPANDED_FALSE');
        const expanded = open === closed ? undefined : open;
        const states = [
          checked === true && 'checked',
          ariaChecked === false && 'unchecked',
          checked === 'mixed' && 'mixed',
          ariaPressed === true && 'pressed',
          ariaPressed === false && 'pressed=false',
          ariaPressed === 'mixed' && 'pressed=mixed',
          ariaSelected === true && 'selected',
          ariaSelected === false && 'selected=false',
          expanded === true && 'expanded',
          expanded === false && 'collapsed',
          a.interaction_info?.is_disabled && 'disabled',
          control?.is_required && 'required',
          control?.is_readonly && 'readonly',
          focused && 'focused',
          more.length && `scrolls (${more.join(', ')})`,
        ].filter(Boolean);
        const line = value => `${fieldset ? 'fieldset' : role}${name ? ` "${name}"` : ''}${url ? ` → ${url}` : ''}${shown(value)}${options}${states.map(s => ` ${s}`).join('')} [${alias(doc)}:${id}]`;
        body = line(field);
        if (showField && field.length > VIEW_VALUE_CHARS) viewBody = line(`${field.slice(0, VIEW_VALUE_CHARS)}…`);
        // A <button> with no type is BUTTON_SUBMIT even outside a form, where it submits nothing.
        target = {found: true, ref, role, name, scopes, checked,
          ...(expanded !== undefined && {expanded}),
          ...(ariaPressed !== undefined && {pressed: ariaPressed}),
          ...(ariaSelected !== undefined && {selected: ariaSelected}),
          tag: type.toLowerCase(), ...(form?.action_url && {formAction: form.action_url}),
          ...((TEXT_FIELDS.has(controlType) || contentEditable) && !secret && {value: field ?? ''}),
          ...(controlType.startsWith('SELECT_') && !secret && {options: control.select_options ?? []}),
          ...(a.anchor_data?.url && {url: a.anchor_data.url}), ...(control?.is_required && {required: true}), ...(control?.is_readonly && {readonly: true}),
          ...(focused && {focused: true}), ...(more.length && {scrolls: more}),
          isSubmit: !!form && SUBMITS.has(controlType), autofillTypes: (control?.coarse_autofill_field_type ?? []).map(t => strip(t, 'COARSE_AUTOFILL_FIELD_TYPE_')).filter(t => t !== 'UNSUPPORTED'),
          origin: frame.security_origin?.value ?? null, editable: isEditable, disabled: !!a.interaction_info?.is_disabled, redacted: secret,
          // How the browser names this control in its role and name check, sent with the ref (contract revision 12).
          browser: {role: browserRole, name: known.get(ref) || a.label || (fromText ? browserText(n, BROWSER_NAME_BYTES) : control.placeholder || control.field_name) || ''},
          ...(point && {point})};
      } else if (more.length) {
        // A container that scrolls (a chat log, a side list, a code view): its own line and ref, for a scroll aimed at it.
        const label = a.label || '';
        body = `scroll area${label ? ` "${label}"` : ''} (${more.join(', ')}) [${alias(doc)}:${id}]`;
        target = {found: true, ref, role: 'scrollarea', name: label, scopes, checked: false, tag: type.toLowerCase(), scrolls: more, isSubmit: false, autofillTypes: [],
          origin: frame.security_origin?.value ?? null, editable: false, disabled: false, redacted: false, ...(point && {point})};
      } else if (SECTIONS.has(type) || visual && type === 'IMAGE') {
        const redactedFrame = a.iframe_data?.redacted_frame_metadata, label = a.label || (type === 'HEADING' ? textOf(n) : '');
        const source = type === 'VIDEO' && a.video_data?.url ? ` → ${address(a.video_data.url, pageOrigin)}` : '';
        if (type === 'HEADING' && label) hushes = true;
        body = `${type.toLowerCase()}${label ? ` "${label}"` : ''}${source}${redactedFrame ? ' (content withheld by the browser)' : ''}`;
      }
      if (body && visual && (['CANVAS', 'IMAGE'].includes(type) || actionable && !fieldset && !target?.name)) {
        const box = a.geometry?.visible_bounding_box, scale = observation.viewport?.deviceScaleFactor || 1;
        if (visible(box)) {
          const x = Math.max(0, Math.ceil((box.x ?? 0) / scale)), y = Math.max(0, Math.ceil((box.y ?? 0) / scale));
          const viewport = observation.viewport ?? {};
          const width = Math.min(viewport.width ?? Infinity, Math.floor(((box.x ?? 0) + box.width) / scale)) - x;
          const height = Math.min(viewport.height ?? Infinity, Math.floor(((box.y ?? 0) + box.height) / scale)) - y;
          if (width > 0 && height > 0) {
            const coords = ` (${x},${y} ${width}x${height})`;
            body += coords;
            if (viewBody) viewBody += coords;
          }
        }
      }
      const isLabel = !!a.label_for_dom_node_id;
      let nextViewDepth = viewDepth, nextViewQuiet = viewQuiet, nextPageDepth = pageDepth, nextPageQuiet = pageQuiet;
      let placed;
      if (viewOut) {
        const has = !!body && inView && !(viewQuiet && type === 'TEXT');
        nextViewDepth = has ? viewDepth + 1 : viewDepth;
        nextViewQuiet = viewQuiet || isLabel || (inView && hushes);
        if (has) {
          const text = `${'  '.repeat(Math.min(viewDepth, DEPTH_MAX))}${viewBody || body}`;
          viewOut.lines.push(text);
          if (target) viewOut.targets.set(ref, target);
          placed = place(n);
          viewOut.rows.push({text, ...(target && {ref}), ...(part && {part}), ...placed});
        }
      }
      if (pageOut) {
        const has = !!body && !(pageQuiet && type === 'TEXT');
        nextPageDepth = has ? pageDepth + 1 : pageDepth;
        nextPageQuiet = pageQuiet || isLabel || hushes;
        if (has) {
          const text = `${'  '.repeat(Math.min(pageDepth, DEPTH_MAX))}${body}`;
          pageOut.lines.push(text);
          if (target) pageOut.targets.set(ref, target);
          placed ??= place(n);
          const line = {text, ...(target && {ref}), ...(part && {part}), ...placed};
          pageOut.rows.push(line);
          if (cell && (line.width || line.height)) cell.push(line);
        }
      }
      // An iframe's content is its children, in that frame's own document.
      const childFrame = a.iframe_data?.frame_data ?? frame, childForm = type === 'FORM' ? a.form_data ?? {} : form;
      if (!control || fieldset) {
        const enterFrame = !!a.iframe_data;
        const cViewQuiet = nextViewQuiet && !enterFrame, cPageQuiet = nextPageQuiet && !enterFrame;
        const cScopes = enterFrame ? [] : scopes;
        for (const child of n.children_nodes ?? []) walk(child, nextViewDepth, nextPageDepth, childFrame, childForm, cViewQuiet, cPageQuiet, cScopes, part, table, row, cell);
      }
    })(root, 0, 0, main, null, false, false, [], undefined);

    const documentPixels = root.content_attributes?.interaction_info?.scroller_info?.scrolling_bounds;
    const viewHeight = apc.viewport_geometry?.height ?? observation.viewport?.height ?? 0;
    const docToken = main.document_identifier?.serialized_token;
    const makeResult = (into, lazyText) => {
      let joined;
      const out = {bodyText, completeText, tables, documentPixels, document: docToken, targets: into.targets, rows: into.rows, frames, view: {height: viewHeight}};
      if (lazyText) {
        Object.defineProperty(out, 'text', {enumerable: true, get() { return (joined ??= into.lines.filter(Boolean).join('\n')); }});
      } else {
        out.text = into.lines.filter(Boolean).join('\n');
      }
      return out;
    };
    return scope === 'both' ? {...makeResult(viewOut, false), page: makeResult(pageOut, true)} : makeResult(wantView ? viewOut : pageOut, false);
  };
}
