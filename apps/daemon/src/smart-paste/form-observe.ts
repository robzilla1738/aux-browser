// Native web form extraction over `AuxActor.observeTarget` APC (zero DevTools attach, keeping BFCache
// and password managers completely untouched). Identifies the focused form and its fillable controls.
import type {ApcFormControlData, ApcMessage, ApcNode} from '../browser/aux-actor-observe.ts';

export type SmartPasteControlType =
  | 'text'
  | 'email'
  | 'tel'
  | 'url'
  | 'number'
  | 'date'
  | 'datetime-local'
  | 'month'
  | 'time'
  | 'textarea'
  | 'select'
  | 'checkbox'
  | 'radio'
  | 'contenteditable'
  | 'search';

export interface SmartPasteOption {
  value: string;
  text: string;
  disabled?: boolean;
}

export interface SmartPasteField {
  fieldId: string;
  domNodeId?: number;
  controlType: SmartPasteControlType;
  name: string;
  label: string;
  placeholder: string;
  autofillHints: string[];
  options?: SmartPasteOption[];
  currentValue?: string;
  checked?: boolean;
  focused?: boolean;
  required?: boolean;
  isSensitive?: boolean;
  bounds?: {x: number; y: number; width: number; height: number};
  index: number;
}

export interface ObservedForm {
  formName?: string;
  url?: string;
  title?: string;
  focusedFieldId?: string;
  fields: SmartPasteField[];
}

const strip = (value: string | undefined, prefix: string): string => (value ? value.replace(prefix, '') : '');
const flat = (value: string | null | undefined): string => (value ?? '').replace(/\s+/g, ' ').trim();

const SKIP_CONTROL_TYPES = new Set([
  'BUTTON_BUTTON',
  'BUTTON_SUBMIT',
  'BUTTON_RESET',
  'BUTTON_POPOVER',
  'INPUT_BUTTON',
  'INPUT_SUBMIT',
  'INPUT_RESET',
  'INPUT_IMAGE',
  'INPUT_FILE',
  'INPUT_HIDDEN',
  'INPUT_RANGE',
  'INPUT_COLOR',
]);

function mapControlType(rawType: string | undefined, node: ApcNode): SmartPasteControlType | null {
  const type = strip(rawType, 'FORM_CONTROL_TYPE_');
  if (SKIP_CONTROL_TYPES.has(type)) return null;
  switch (type) {
    case 'INPUT_TEXT': return 'text';
    case 'INPUT_EMAIL': return 'email';
    case 'INPUT_TELEPHONE': return 'tel';
    case 'INPUT_URL': return 'url';
    case 'INPUT_NUMBER': return 'number';
    case 'INPUT_DATE': return 'date';
    case 'INPUT_DATETIME_LOCAL': return 'datetime-local';
    case 'INPUT_MONTH': return 'month';
    case 'INPUT_TIME': return 'time';
    case 'INPUT_SEARCH': return 'search';
    case 'TEXT_AREA': return 'textarea';
    case 'SELECT_ONE':
    case 'SELECT_MULTIPLE': return 'select';
    case 'INPUT_CHECKBOX': return 'checkbox';
    case 'INPUT_RADIO': return 'radio';
    case 'CONTENT_EDITABLE': return 'contenteditable';
    case 'INPUT_PASSWORD': return null;
    default: {
      if (node.content_attributes?.interaction_info?.is_editable) return 'contenteditable';
      return null;
    }
  }
}

function textUnder(node: ApcNode, limit = 200): string {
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

function collectLabels(root: ApcNode): Map<number, string> {
  const labels = new Map<number, string>();
  const stack: ApcNode[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    const attrs = node.content_attributes ?? {};
    if (attrs.iframe_data) continue;
    if (attrs.label_for_dom_node_id) {
      const text = textUnder(node, 160);
      if (text) {
        const prev = labels.get(attrs.label_for_dom_node_id);
        labels.set(attrs.label_for_dom_node_id, prev ? `${prev} ${text}` : text);
      }
    }
    const kids = node.children_nodes ?? [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
  return labels;
}

function isSensitiveControl(control: ApcFormControlData, nodeRedaction: string | undefined): boolean {
  const type = strip(control.form_control_type, 'FORM_CONTROL_TYPE_');
  const decision = strip(control.redaction_decision ?? nodeRedaction, 'REDACTION_DECISION_');
  const autofill = control.coarse_autofill_field_type ?? [];
  if (type === 'INPUT_PASSWORD' || (/_PASSWORD/.test(decision) && !/^NO_REDACTION/.test(decision))) return true;
  if (autofill.includes('COARSE_AUTOFILL_FIELD_TYPE_OTP') || (/_OTP/.test(decision) && !/^NO_REDACTION/.test(decision))) return true;
  return false;
}

function collectFieldsInScope(
  scope: ApcNode,
  labels: ReadonlyMap<number, string>,
  focusedNodeId: number | undefined,
): SmartPasteField[] {
  const fields: SmartPasteField[] = [];
  const stack: ApcNode[] = [scope];
  while (stack.length) {
    const node = stack.pop()!;
    const attrs = node.content_attributes ?? {};
    const roles = attrs.annotated_roles ?? [];
    if (roles.includes('ANNOTATED_ROLE_CONTENT_HIDDEN') || attrs.iframe_data) continue;

    const control = attrs.form_control_data;
    const controlType = mapControlType(control?.form_control_type, node);
    const disabled = attrs.interaction_info?.is_disabled === true;
    const readonly = control?.is_readonly === true;
    const domNodeId = attrs.common_ancestor_dom_node_id;

    if (controlType && !disabled && !readonly) {
      const wiredLabel = domNodeId !== undefined ? labels.get(domNodeId) ?? '' : '';
      const label = flat(wiredLabel || attrs.label || (controlType === 'checkbox' || controlType === 'radio' ? textUnder(node, 120) : ''));
      const box = attrs.geometry?.outer_bounding_box;
      const options = control?.select_options?.length
        ? control.select_options.map(opt => ({
            value: opt.value ?? opt.text ?? '',
            text: flat(opt.text ?? opt.value),
            ...(opt.is_disabled ? {disabled: true} : {}),
          }))
        : undefined;
      const hints = (control?.coarse_autofill_field_type ?? []).map(hint =>
        strip(hint, 'COARSE_AUTOFILL_FIELD_TYPE_').toLowerCase(),
      );
      const isFocused = focusedNodeId !== undefined && domNodeId === focusedNodeId;
      fields.push({
        fieldId: domNodeId !== undefined ? `apc:${domNodeId}` : `idx:${fields.length}`,
        ...(domNodeId !== undefined ? {domNodeId} : {}),
        controlType,
        name: flat(control?.field_name),
        label,
        placeholder: flat(control?.placeholder),
        autofillHints: hints,
        ...(options ? {options} : {}),
        ...(control?.field_value !== undefined ? {currentValue: control.field_value} : {}),
        ...(control?.is_checked !== undefined ? {checked: control.is_checked} : {}),
        ...(isFocused ? {focused: true} : {}),
        ...(control?.is_required ? {required: true} : {}),
        ...(control && isSensitiveControl(control, attrs.redaction_decision) ? {isSensitive: true} : {}),
        ...(box && typeof box.x === 'number' && typeof box.y === 'number' && typeof box.width === 'number' && typeof box.height === 'number'
          ? {bounds: {x: box.x, y: box.y, width: box.width, height: box.height}}
          : {}),
        index: fields.length,
      });
      // Do not descend into form controls for nested controls.
      continue;
    }

    const kids = node.children_nodes ?? [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
  return fields;
}

/** Extracts the focused form (or page form controls when no `<form>` wraps them) from a native `AuxActor.observeTarget` APC tree. */
export function extractFormFromApc(apc: ApcMessage, meta?: {url?: string; title?: string}): ObservedForm | null {
  const root = apc.root_node;
  if (!root) return null;

  const focusedNodeId = apc.main_frame_data?.frame_interaction_info?.focused_node_id ?? apc.page_interaction_info?.focused_node_id;
  const labels = collectLabels(root);

  // Locate the closest enclosing FORM / DIALOG ancestor of the focused node, if any.
  let enclosingForm: ApcNode | undefined;
  let enclosingDialog: ApcNode | undefined;
  const formNodes: ApcNode[] = [];

  const stack: {node: ApcNode; form?: ApcNode | undefined; dialog?: ApcNode | undefined}[] = [{node: root}];
  while (stack.length) {
    const {node, form, dialog} = stack.pop()!;
    const attrs = node.content_attributes ?? {};
    if (attrs.iframe_data) continue;
    const attrType = strip(attrs.attribute_type, 'CONTENT_ATTRIBUTE_');
    const nextForm = attrType === 'FORM' ? node : form;
    const nextDialog = attrType === 'DIALOG_MODAL' || attrType === 'DIALOG_MODELESS' ? node : dialog;
    if (attrType === 'FORM') formNodes.push(node);
    if (focusedNodeId && attrs.common_ancestor_dom_node_id === focusedNodeId) {
      enclosingForm = nextForm;
      enclosingDialog = nextDialog;
      break;
    }
    const kids = node.children_nodes ?? [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push({node: kids[i]!, form: nextForm, dialog: nextDialog});
  }

  let scope: ApcNode = enclosingForm ?? enclosingDialog ?? root;
  let fields = collectFieldsInScope(scope, labels, focusedNodeId);

  // If the enclosing scope had only 0-1 fields (e.g. a search form) and there's a multi-field form on the page,
  // keep the focused form when the user actually focused a control inside it; otherwise pick the richest form.
  if (fields.length === 0 && formNodes.length > 0) {
    let bestFields: SmartPasteField[] = [];
    for (const candidate of formNodes) {
      const found = collectFieldsInScope(candidate, labels, focusedNodeId);
      if (found.length > bestFields.length) {
        bestFields = found;
        scope = candidate;
      }
    }
    fields = bestFields;
  }

  if (fields.length === 0) return null;
  const focused = fields.find(field => field.focused);
  const formName = flat(scope.content_attributes?.form_data?.form_name) || undefined;
  return {
    ...(formName ? {formName} : {}),
    ...(meta?.url ? {url: meta.url} : apc.main_frame_data?.url ? {url: apc.main_frame_data.url} : {}),
    ...(meta?.title ? {title: meta.title} : apc.main_frame_data?.title ? {title: apc.main_frame_data.title} : {}),
    ...(focused ? {focusedFieldId: focused.fieldId} : {}),
    fields,
  };
}
