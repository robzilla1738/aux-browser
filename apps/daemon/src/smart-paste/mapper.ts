// Smart Paste deterministic structured parser & field mapper (Tier 1, <5ms, 0 LLM tokens)
// plus model-assisted extraction coordinator (Tier 2 for unstructured emails, PDFs, and screenshots).
// NEVER emits any form submission action.
import {US_STATES} from '../us-states.ts';
import type {NormalizedClipboard} from './clipboard.ts';
import type {ObservedForm, SmartPasteField, SmartPasteOption} from './form-observe.ts';

export interface SmartPasteFill {
  fieldId: string;
  domNodeId?: number;
  controlType: SmartPasteField['controlType'];
  name: string;
  label: string;
  placeholder: string;
  index: number;
  bounds?: SmartPasteField['bounds'];
  value: string | boolean;
  confidence: number;
  source: 'deterministic' | 'model' | 'memory';
}

export interface SmartPastePlan {
  sourceKind: 'structured' | 'email' | 'table' | 'pdf' | 'image' | 'text' | 'empty';
  usedModel: boolean;
  autoSubmit: false;
  fills: SmartPasteFill[];
}

export type ModelFieldExtractor = (request: {
  form: ObservedForm;
  clipboard: NormalizedClipboard;
  spaceMemoryContext?: string | undefined;
}) => Promise<Array<{fieldId: string; value: string | boolean; confidence?: number}>>;

type CanonicalKey =
  | 'fullName'
  | 'firstName'
  | 'lastName'
  | 'email'
  | 'phone'
  | 'company'
  | 'jobTitle'
  | 'website'
  | 'street'
  | 'street2'
  | 'city'
  | 'state'
  | 'postalCode'
  | 'country'
  | 'date'
  | 'amount'
  | 'invoiceNumber'
  | 'subject'
  | 'notes';

const CANONICAL_PATTERNS: ReadonlyArray<[CanonicalKey, RegExp]> = [
  ['firstName', /\b(first[\s_-]?name|given[\s_-]?name|fname|forename)\b/i],
  ['lastName', /\b(last[\s_-]?name|family[\s_-]?name|surname|lname)\b/i],
  ['fullName', /\b(full[\s_-]?name|your[\s_-]?name|contact[\s_-]?name|recipient|billing[\s_-]?name|customer[\s_-]?name|^name$)\b/i],
  ['email', /\b(e?[\s_-]?mail|email[\s_-]?address)\b/i],
  ['phone', /\b(phone|tel|telephone|mobile|cell|fax)\b/i],
  ['company', /\b(company|organization|organisation|org|employer|business|vendor|merchant|firm)\b/i],
  ['jobTitle', /\b(job[\s_-]?title|role|position|occupation|title)\b/i],
  ['website', /\b(website|web[\s_-]?site|url|homepage|domain|linkedin|github)\b/i],
  ['street2', /\b(address[\s_-]?2|addr2|apt|suite|unit|floor|building)\b/i],
  ['street', /\b(street|address[\s_-]?1|addr1|mailing[\s_-]?address|street[\s_-]?address|^address$)\b/i],
  ['city', /\b(city|town|locality|municipality)\b/i],
  ['state', /\b(state|province|region|prefecture)\b/i],
  ['postalCode', /\b(zip|postal|postcode|zip[\s_-]?code|postal[\s_-]?code)\b/i],
  ['country', /\b(country|nation)\b/i],
  ['invoiceNumber', /\b(invoice|order|receipt|reference|po|confirmation|tracking|ticket|account)[\s_-]*(no|num|number|id|#)\b/i],
  ['amount', /\b(total|amount|subtotal|price|cost|balance|grand[\s_-]?total|amount[\s_-]?due)\b/i],
  ['date', /\b(date|dob|birth[\s_-]?date|due[\s_-]?date|invoice[\s_-]?date|start[\s_-]?date|end[\s_-]?date)\b/i],
  ['subject', /\b(subject|summary|headline|topic)\b/i],
  ['notes', /\b(notes?|message|description|comments?|details|memo|body|bio)\b/i],
];

const normalizeKey = (raw: string): string =>
  raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const canonicalOf = (raw: string): CanonicalKey | undefined => {
  const clean = normalizeKey(raw);
  if (!clean) return undefined;
  for (const [canonical, pattern] of CANONICAL_PATTERNS) {
    if (pattern.test(clean)) return canonical;
  }
  return undefined;
};

const decodeEntities = (raw: string): string =>
  raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const stripTags = (html: string): string => decodeEntities(html.replace(/<[^>]+>/g, ' '));

/** Parses an RFC-4180 CSV or TSV line into cell strings. */
function splitDelimitedLine(line: string, delimiter: ',' | '\t'): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"' && current.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function tableToRecord(rows: string[][]): Record<string, string> {
  const clean = rows.map(row => row.map(cell => cell.trim())).filter(row => row.some(Boolean));
  if (clean.length < 2) return {};
  const record: Record<string, string> = {};
  // Horizontal header row + first data row (e.g. copied spreadsheet row or Markdown table).
  const [header, second] = clean;
  if (header && second && header.length >= 2 && header.length === second.length && (clean.length === 2 || header.length > 2)) {
    for (let i = 0; i < header.length; i++) {
      if (header[i] && second[i]) record[header[i]!] = second[i]!;
    }
    if (Object.keys(record).length >= 2) return record;
  }
  // Vertical 2-column Key | Value table.
  if (clean.every(row => row.length === 2)) {
    for (const [k, v] of clean) {
      if (k && v) record[k] = v;
    }
  }
  return record;
}

function parseHtmlTable(html: string): Record<string, string> {
  const tableMatch = /<table\b[^>]*>([\s\S]*?)<\/table>/i.exec(html);
  if (!tableMatch) return {};
  const rows: string[][] = [];
  for (const rowMatch of tableMatch[1]!.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells: string[] = [];
    for (const cellMatch of rowMatch[1]!.matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)) {
      cells.push(stripTags(cellMatch[1]!));
    }
    if (cells.length) rows.push(cells);
  }
  return tableToRecord(rows);
}

function parseMarkdownTable(text: string): Record<string, string> {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line => line.includes('|'));
  if (lines.length < 2) return {};
  const rows = lines
    .filter(line => !/^\|?[\s:-]+\|[\s|:-]*$/.test(line))
    .map(line => line.replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim()));
  return tableToRecord(rows);
}

function parseCsvOrTsv(text: string): Record<string, string> {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length < 2 || lines.length > 40) return {};
  const delimiter: ',' | '\t' | null = lines[0]!.includes('\t') ? '\t' : lines[0]!.includes(',') ? ',' : null;
  if (!delimiter) return {};
  const rows = lines.map(line => splitDelimitedLine(line, delimiter));
  const width = rows[0]!.length;
  if (width < 2 || !rows.every(row => row.length === width)) return {};
  return tableToRecord(rows);
}

function flattenJson(value: unknown, prefix = '', out: Record<string, string> = {}): Record<string, string> {
  if (Array.isArray(value)) {
    if (value.length > 0 && value[0] && typeof value[0] === 'object') flattenJson(value[0], prefix, out);
    return out;
  }
  if (!value || typeof value !== 'object') return out;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const full = prefix ? `${prefix} ${key}` : key;
    if (entry === null || entry === undefined) continue;
    if (typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean') {
      const str = String(entry).trim();
      if (str) {
        out[key] = out[key] ?? str;
        out[full] = str;
      }
    } else if (typeof entry === 'object' && !Array.isArray(entry)) {
      flattenJson(entry, full, out);
    }
  }
  return out;
}

function parseJsonClipboard(text: string): Record<string, string> {
  const trimmed = text.trim();
  if (!(trimmed.startsWith('{') && trimmed.endsWith('}')) && !(trimmed.startsWith('[') && trimmed.endsWith(']'))) return {};
  try {
    return flattenJson(JSON.parse(trimmed));
  } catch {
    return {};
  }
}

function parseKeyValueLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // Skip URL lines like "https://example.com"
    if (/^https?:\/\//i.test(line)) continue;
    const match = /^([A-Za-z][A-Za-z0-9\s/_#.-]{0,40})\s*[:=]\s*(.+)$/.exec(line);
    if (!match) continue;
    const key = match[1]!.trim();
    const val = match[2]!.trim();
    if (key && val && !out[key]) out[key] = val;
  }
  return out;
}

const MONTHS: Readonly<Record<string, string>> = {
  jan: '01', january: '01', feb: '02', february: '02', mar: '03', march: '03', apr: '04', april: '04',
  may: '05', jun: '06', june: '06', jul: '07', july: '07', aug: '08', august: '08',
  sep: '09', sept: '09', september: '09', oct: '10', october: '10', nov: '11', november: '11', dec: '12', december: '12',
};

/** Normalizes common ISO, US (MM/DD/YYYY), and natural dates ("March 14, 2026") to `YYYY-MM-DD`. */
export function formatIsoDate(raw: string): string | null {
  const trimmed = raw.trim();
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(trimmed);
  if (iso) return `${iso[1]}-${iso[2]!.padStart(2, '0')}-${iso[3]!.padStart(2, '0')}`;
  const us = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/.exec(trimmed);
  if (us) {
    const year = us[3]!.length === 2 ? `20${us[3]}` : us[3]!;
    const month = Number(us[1]), day = Number(us[2]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }
  const named = /^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/.exec(trimmed);
  if (named) {
    const month = MONTHS[named[1]!.toLowerCase()];
    if (month) return `${named[3]}-${month}-${named[2]!.padStart(2, '0')}`;
  }
  return null;
}

function extractInlineEntities(text: string): Partial<Record<CanonicalKey, string>> {
  const found: Partial<Record<CanonicalKey, string>> = {};
  const email = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/.exec(text);
  if (email) found.email = email[0];

  const phone = /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}\b/.exec(text);
  if (phone) found.phone = phone[0].trim();

  const url = /\bhttps?:\/\/[^\s<>()]+/i.exec(text);
  if (url) found.website = url[0].replace(/[.,;]+$/, '');

  const dateMatch = /\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4}|(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2},?\s+\d{4})\b/i.exec(text);
  if (dateMatch) found.date = dateMatch[0];

  const cityStateZip = /\b([A-Z][a-zA-Z .'-]{1,30}),\s*([A-Z]{2})\s+(\d{5}(?:-\d{4})?)\b/.exec(text);
  if (cityStateZip) {
    found.city = cityStateZip[1]!.trim();
    found.state = cityStateZip[2]!;
    found.postalCode = cityStateZip[3]!;
  }

  const amount = /\$\s*(\d{1,3}(?:,\d{3})*(?:\.\d{2})?|\d+(?:\.\d{2})?)/.exec(text);
  if (amount) found.amount = amount[1]!.replace(/,/g, '');

  const inv = /\b(?:invoice|order|receipt|po)\s*(?:#|no\.?|number)?\s*[:#-]?\s*([A-Z0-9-]{3,24})\b/i.exec(text);
  if (inv) found.invoiceNumber = inv[1]!;

  // Email header "From: Ada Lovelace <ada@example.com>"
  const from = /^From:\s*([^<\n]+?)\s*<([^>\n]+)>/im.exec(text);
  if (from) {
    const senderName = from[1]!.replace(/^["']|["']$/g, '').trim();
    if (senderName) found.fullName = senderName;
    if (!found.email && from[2]) found.email = from[2].trim();
  }
  const subj = /^Subject:\s*(.+)$/im.exec(text);
  if (subj) found.subject = subj[1]!.trim();

  return found;
}

export interface ParsedClipboardData {
  kind: SmartPastePlan['sourceKind'];
  rawPairs: Record<string, string>;
  canonical: Partial<Record<CanonicalKey, string>>;
}

/** Parses structured data (JSON, HTML/Markdown/CSV/TSV table, PDF fields, KV lines, inline entities) locally. */
export function parseClipboardDeterministic(clipboard: NormalizedClipboard): ParsedClipboardData {
  let kind: SmartPastePlan['sourceKind'] = clipboard.sourceKind === 'empty' ? 'empty' : 'text';
  const rawPairs: Record<string, string> = {...(clipboard.pdfFields ?? {})};

  if (clipboard.sourceKind === 'pdf') kind = 'pdf';
  else if (clipboard.sourceKind === 'image') kind = 'image';

  const jsonPairs = clipboard.text ? parseJsonClipboard(clipboard.text) : {};
  if (Object.keys(jsonPairs).length) {
    Object.assign(rawPairs, jsonPairs);
    if (kind === 'text') kind = 'structured';
  }

  const htmlTable = clipboard.html ? parseHtmlTable(clipboard.html) : {};
  if (Object.keys(htmlTable).length) {
    Object.assign(rawPairs, htmlTable);
    if (kind === 'text' || clipboard.sourceKind === 'html') kind = 'table';
  }

  if (clipboard.text && !Object.keys(htmlTable).length) {
    const mdTable = parseMarkdownTable(clipboard.text);
    if (Object.keys(mdTable).length) {
      Object.assign(rawPairs, mdTable);
      if (kind === 'text') kind = 'table';
    } else {
      const csvTable = parseCsvOrTsv(clipboard.text);
      if (Object.keys(csvTable).length) {
        Object.assign(rawPairs, csvTable);
        if (kind === 'text') kind = 'table';
      }
    }
  }

  if (clipboard.text) {
    const kv = parseKeyValueLines(clipboard.text);
    for (const [k, v] of Object.entries(kv)) {
      if (!(k in rawPairs)) rawPairs[k] = v;
    }
    if (kind === 'text' && Object.keys(kv).length >= 2) {
      kind = /^From:|^Subject:/im.test(clipboard.text) ? 'email' : 'structured';
    } else if (kind === 'text' && /^From:|^Subject:/im.test(clipboard.text)) {
      kind = 'email';
    }
  }

  const canonical: Partial<Record<CanonicalKey, string>> = {};
  for (const [key, val] of Object.entries(rawPairs)) {
    const mapped = canonicalOf(key);
    if (mapped && !canonical[mapped]) canonical[mapped] = val;
  }
  if (clipboard.text) {
    const entities = extractInlineEntities(clipboard.text);
    for (const [k, v] of Object.entries(entities) as Array<[CanonicalKey, string]>) {
      if (!canonical[k]) canonical[k] = v;
    }
  }

  // Derive first/last name from fullName (and vice versa).
  if (canonical.fullName && (!canonical.firstName || !canonical.lastName)) {
    const parts = canonical.fullName.trim().split(/\s+/);
    if (parts.length >= 2) {
      canonical.firstName ??= parts[0]!;
      canonical.lastName ??= parts.slice(1).join(' ');
    }
  } else if (!canonical.fullName && canonical.firstName && canonical.lastName) {
    canonical.fullName = `${canonical.firstName} ${canonical.lastName}`;
  }

  return {kind, rawPairs, canonical};
}

function matchSelectOption(options: readonly SmartPasteOption[], raw: string): string | null {
  const needle = raw.trim().toLowerCase();
  if (!needle) return null;
  const enabled = options.filter(opt => !opt.disabled);
  const stateExpanded = US_STATES[raw.trim().toUpperCase()]?.toLowerCase();
  const stateCode = Object.entries(US_STATES).find(([, name]) => name.toLowerCase() === needle)?.[0]?.toLowerCase();

  for (const opt of enabled) {
    if (opt.value.trim().toLowerCase() === needle || opt.text.trim().toLowerCase() === needle) return opt.value;
  }
  if (stateExpanded || stateCode) {
    for (const opt of enabled) {
      const val = opt.value.trim().toLowerCase();
      const txt = opt.text.trim().toLowerCase();
      if ((stateExpanded && (val === stateExpanded || txt === stateExpanded)) || (stateCode && (val === stateCode || txt === stateCode))) {
        return opt.value;
      }
    }
  }
  const partials = enabled.filter(opt => opt.text.trim().toLowerCase().includes(needle) || needle.includes(opt.text.trim().toLowerCase()));
  return partials.length === 1 ? partials[0]!.value : null;
}

function parseBooleanValue(raw: string | boolean): boolean | null {
  if (typeof raw === 'boolean') return raw;
  const clean = raw.trim().toLowerCase();
  if (['true', 'yes', 'y', '1', 'on', 'checked', 'agree'].includes(clean)) return true;
  if (['false', 'no', 'n', '0', 'off', 'unchecked'].includes(clean)) return false;
  return null;
}

/** Coerces a candidate value to match the target control's native format (dates, selects, checkboxes, numbers). */
export function coerceFieldValue(field: SmartPasteField, raw: string | boolean): string | boolean | null {
  if (field.controlType === 'checkbox') {
    const bool = parseBooleanValue(raw);
    return bool !== null ? bool : null;
  }
  if (field.controlType === 'radio') {
    const str = String(raw).trim().toLowerCase();
    const label = field.label.toLowerCase();
    const name = field.name.toLowerCase();
    if (typeof raw === 'boolean') return raw;
    if (str && (label === str || label.includes(str) || name === str)) return true;
    return null;
  }
  const text = String(raw).trim();
  if (!text) return null;
  if (field.controlType === 'select') {
    if (!field.options?.length) return text;
    return matchSelectOption(field.options, text);
  }
  if (field.controlType === 'date') {
    return formatIsoDate(text);
  }
  if (field.controlType === 'number') {
    const cleaned = text.replace(/[$,\s]/g, '');
    return /^-?\d+(?:\.\d+)?$/.test(cleaned) ? cleaned : null;
  }
  return text;
}

function fieldCanonical(field: SmartPasteField): CanonicalKey | undefined {
  if (field.controlType === 'email') return 'email';
  if (field.controlType === 'tel') return 'phone';
  if (field.controlType === 'url') return 'website';
  if (field.controlType === 'date') return 'date';
  for (const hint of field.autofillHints) {
    if (hint.includes('email')) return 'email';
    if (hint.includes('phone')) return 'phone';
    if (hint.includes('name')) return canonicalOf(field.label || field.name || field.placeholder) ?? 'fullName';
    if (hint.includes('address')) return canonicalOf(field.label || field.name || field.placeholder) ?? 'street';
  }
  return canonicalOf(`${field.label} ${field.name} ${field.placeholder}`);
}

function tokenOverlap(a: string, b: string): number {
  const ta = new Set(normalizeKey(a).split(' ').filter(w => w.length > 1));
  const tb = new Set(normalizeKey(b).split(' ').filter(w => w.length > 1));
  if (!ta.size || !tb.size) return 0;
  let hits = 0;
  for (const word of ta) if (tb.has(word)) hits++;
  return hits / Math.max(ta.size, tb.size);
}

/** Deterministic mapping of parsed clipboard pairs & entities into observed form fields. */
export function matchFieldsDeterministic(
  form: ObservedForm,
  parsed: ParsedClipboardData,
  source: 'deterministic' | 'memory' = 'deterministic',
): SmartPasteFill[] {
  const fills: SmartPasteFill[] = [];
  const rawEntries = Object.entries(parsed.rawPairs).map(([key, value]) => ({
    key,
    norm: normalizeKey(key),
    value,
  }));

  for (const field of form.fields) {
    if (field.isSensitive && source === 'memory') continue;
    const fieldKey = normalizeKey(field.label || field.name || field.placeholder);
    const fieldNameNorm = normalizeKey(field.name);
    let bestValue: string | null = null;
    let bestConfidence = 0;

    // 1. Exact or high-overlap key match from structured pairs (tables, JSON, KV lines, PDF AcroForm).
    for (const entry of rawEntries) {
      if (!entry.norm) continue;
      if (entry.norm === fieldKey || (fieldNameNorm && entry.norm === fieldNameNorm)) {
        bestValue = entry.value;
        bestConfidence = 0.96;
        break;
      }
      const overlap = Math.max(tokenOverlap(entry.key, field.label), tokenOverlap(entry.key, field.name), tokenOverlap(entry.key, field.placeholder));
      if (overlap >= 0.65 && overlap > bestConfidence) {
        bestValue = entry.value;
        bestConfidence = overlap * 0.9;
      }
    }

    // 2. Canonical semantic match (e.g. "First Name", "Email", "Postal Code", "State", "Date").
    if (bestValue === null) {
      const canonical = fieldCanonical(field);
      if (canonical && parsed.canonical[canonical]) {
        bestValue = parsed.canonical[canonical]!;
        bestConfidence = 0.88;
      }
    }

    if (bestValue === null) continue;
    const coerced = coerceFieldValue(field, bestValue);
    if (coerced === null) continue;

    fills.push({
      fieldId: field.fieldId,
      ...(field.domNodeId !== undefined ? {domNodeId: field.domNodeId} : {}),
      controlType: field.controlType,
      name: field.name,
      label: field.label,
      placeholder: field.placeholder,
      index: field.index,
      ...(field.bounds ? {bounds: field.bounds} : {}),
      value: coerced,
      confidence: Number(bestConfidence.toFixed(2)),
      source,
    });
  }

  return fills;
}

/** Runs Tier 1 deterministic parsing, escalating to Tier 2 model extraction for screenshots, PDFs, or unstructured prose. */
export async function buildSmartPastePlan({
  form,
  clipboard,
  spaceMemoryContext,
  modelExtractor,
}: {
  form: ObservedForm;
  clipboard: NormalizedClipboard;
  spaceMemoryContext?: string | undefined;
  modelExtractor?: ModelFieldExtractor | undefined;
}): Promise<SmartPastePlan> {
  if (clipboard.sourceKind === 'empty' && !spaceMemoryContext) {
    return {sourceKind: 'empty', usedModel: false, autoSubmit: false, fills: []};
  }

  const parsed = parseClipboardDeterministic(clipboard);
  const fillsById = new Map<string, SmartPasteFill>();

  for (const fill of matchFieldsDeterministic(form, parsed, 'deterministic')) {
    fillsById.set(fill.fieldId, fill);
  }

  // Optional supplemental Space Memory context: fills ONLY fields not already satisfied by the clipboard.
  if (spaceMemoryContext && fillsById.size < form.fields.length) {
    const memoryParsed = parseClipboardDeterministic({text: spaceMemoryContext, sourceKind: 'text'});
    for (const fill of matchFieldsDeterministic(form, memoryParsed, 'memory')) {
      if (!fillsById.has(fill.fieldId)) fillsById.set(fill.fieldId, fill);
    }
  }

  const fillableCount = form.fields.filter(field => !field.isSensitive).length;
  const needsModel = Boolean(
    modelExtractor && (
      clipboard.imageDataUrl ||
      (clipboard.sourceKind === 'pdf' && fillsById.size < Math.min(2, fillableCount)) ||
      (clipboard.text.length >= 40 && fillsById.size < Math.min(2, fillableCount) && fillableCount > 1)
    ),
  );

  let usedModel = false;
  if (needsModel && modelExtractor) {
    try {
      const extracted = await modelExtractor({form, clipboard, spaceMemoryContext});
      usedModel = true;
      const fieldsById = new Map(form.fields.map(field => [field.fieldId, field]));
      for (const item of extracted) {
        if (fillsById.has(item.fieldId)) continue;
        const field = fieldsById.get(item.fieldId);
        if (!field || field.isSensitive) continue;
        const coerced = coerceFieldValue(field, item.value);
        if (coerced === null) continue;
        fillsById.set(field.fieldId, {
          fieldId: field.fieldId,
          ...(field.domNodeId !== undefined ? {domNodeId: field.domNodeId} : {}),
          controlType: field.controlType,
          name: field.name,
          label: field.label,
          placeholder: field.placeholder,
          index: field.index,
          ...(field.bounds ? {bounds: field.bounds} : {}),
          value: coerced,
          confidence: typeof item.confidence === 'number' ? Math.min(1, Math.max(0, item.confidence)) : 0.85,
          source: 'model',
        });
      }
    } catch {
      // Model extraction failure degrades gracefully to deterministic fills without crashing Smart Paste.
      usedModel = false;
    }
  }

  return {
    sourceKind: parsed.kind,
    usedModel,
    autoSubmit: false,
    fills: [...fillsById.values()].sort((a, b) => a.index - b.index),
  };
}
