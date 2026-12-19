// Smart Paste clipboard & PDF reader: accepts Chromium's NSPasteboard snapshot (or falls back to
// reading macOS NSPasteboard locally) and extracts PDF text / form fields / rendered page images
// using Aux's native `aux-pdf.node` (`process._linkedBinding('aux_pdf_builtin')`).
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {Launcher} from '../tools/shell.ts';

export interface ClipboardInput {
  text?: string | undefined;
  html?: string | undefined;
  imageDataUrl?: string | undefined;
  pdfFilePaths?: string[] | undefined;
  pdfBase64?: string | undefined;
}

export interface NormalizedClipboard {
  text: string;
  html?: string;
  imageDataUrl?: string;
  pdfText?: string;
  pdfFields?: Record<string, string>;
  sourceKind: 'pdf' | 'image' | 'html' | 'text' | 'empty';
}

export interface PdfBuiltin {
  extractText(options: {filePath: string; pages?: number[]}): {pageCount?: number; pages?: Array<{page?: number; text?: string}> | string[]};
  getFormFields?(options: {filePath: string}): {fields?: Array<{name?: string; field_id?: string; value?: unknown}>};
  renderPages?(options: {filePath: string; outputDir: string; pages?: number[]; maxDimension?: number}): {pages?: Array<{path?: string; filePath?: string}>};
}

const MAX_PDF_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.tiff', '.tif']);

/** Reads the packaged native PDF add-on binding (`aux-pdf.node`) when running inside Aux. */
export function pdfBuiltin(): PdfBuiltin | undefined {
  const linked = (process as unknown as {_linkedBinding?: (name: string) => PdfBuiltin})._linkedBinding;
  if (typeof linked !== 'function') return undefined;
  try {
    const binding = linked.call(process, 'aux_pdf_builtin');
    return typeof binding?.extractText === 'function' ? binding : undefined;
  } catch {
    return undefined;
  }
}

const IMAGE_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.tiff': 'image/tiff',
  '.tif': 'image/tiff',
};

function joinPdfPages(raw: {pages?: Array<{page?: number; text?: string}> | string[]}): string {
  const pages = raw?.pages;
  if (!Array.isArray(pages)) return '';
  return pages
    .map(entry => (typeof entry === 'string' ? entry : typeof entry?.text === 'string' ? entry.text : ''))
    .map(page => page.replace(/\r\n?/g, '\n').trim())
    .filter(Boolean)
    .join('\n\n');
}

/** Extracts text, AcroForm values, and (if scanned/image-only) a rendered PNG page from a PDF file via `aux-pdf.node`. */
export async function extractPdfSource(
  filePath: string,
  addon: PdfBuiltin | undefined = pdfBuiltin(),
): Promise<{text: string; fields: Record<string, string>; renderedImageDataUrl?: string}> {
  if (!addon) return {text: '', fields: {}};
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile() || info.size === 0 || info.size > MAX_PDF_BYTES) return {text: '', fields: {}};

  let text = '';
  try {
    text = joinPdfPages(addon.extractText({filePath, pages: [1, 2, 3, 4, 5]}));
  } catch {
    try {
      text = joinPdfPages(addon.extractText({filePath}));
    } catch {
      text = '';
    }
  }

  const fields: Record<string, string> = {};
  if (typeof addon.getFormFields === 'function') {
    try {
      const form = addon.getFormFields({filePath});
      for (const field of form?.fields ?? []) {
        const key = (field.name || field.field_id || '').trim();
        const val = field.value === undefined || field.value === null ? '' : String(field.value).trim();
        if (key && val) fields[key] = val;
      }
    } catch {
      // Non-form PDFs throw or return empty; ignore cleanly.
    }
  }

  let renderedImageDataUrl: string | undefined;
  if (text.trim().length < 24 && Object.keys(fields).length === 0 && typeof addon.renderPages === 'function') {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'aux-smart-paste-pdf-'));
    try {
      const rendered = addon.renderPages({filePath, outputDir: tempDir, pages: [1], maxDimension: 1600});
      const first = rendered?.pages?.[0];
      const imgPath = first?.path ?? first?.filePath;
      if (imgPath) {
        const bytes = await readFile(imgPath);
        if (bytes.length > 0 && bytes.length <= MAX_IMAGE_BYTES) {
          renderedImageDataUrl = `data:image/png;base64,${bytes.toString('base64')}`;
        }
      }
    } catch {
      renderedImageDataUrl = undefined;
    } finally {
      await rm(tempDir, {recursive: true, force: true}).catch(() => undefined);
    }
  }

  return {text, fields, ...(renderedImageDataUrl ? {renderedImageDataUrl} : {})};
}

const JXA_READ_PASTEBOARD = `
ObjC.import('AppKit');
ObjC.import('Foundation');
const pb = $.NSPasteboard.generalPasteboard;
const out = { text: '', html: '', imageDataUrl: '', pdfFilePaths: [], pdfBase64: '' };
const strFor = (t) => { const s = pb.stringForType(t); return s ? ObjC.unwrap(s) : ''; };
out.text = strFor($.NSPasteboardTypeString);
out.html = strFor($.NSPasteboardTypeHTML);
const urls = pb.readObjectsForClassesOptions($([$.NSURL]), $({ NSPasteboardURLReadingFileURLsOnlyKey: true }));
if (urls && urls.count > 0) {
  for (let i = 0; i < Math.min(urls.count, 5); i++) {
    const u = urls.objectAtIndex(i);
    const p = u && u.path ? ObjC.unwrap(u.path) : '';
    if (p && /\\.pdf$/i.test(p)) out.pdfFilePaths.push(p);
    else if (p && !out.imageDataUrl && /\\.(png|jpe?g|webp|tiff?|gif)$/i.test(p)) {
      const d = $.NSData.dataWithContentsOfFile(p);
      if (d && d.length > 0 && d.length <= 12582912) {
        const ext = p.split('.').pop().toLowerCase();
        const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
        out.imageDataUrl = 'data:' + mime + ';base64,' + ObjC.unwrap(d.base64EncodedStringWithOptions(0));
      }
    }
  }
}
const pdfData = pb.dataForType($.NSPasteboardTypePDF);
if (pdfData && pdfData.length > 0 && pdfData.length <= 12582912 && out.pdfFilePaths.length === 0) {
  out.pdfBase64 = ObjC.unwrap(pdfData.base64EncodedStringWithOptions(0));
}
if (!out.imageDataUrl) {
  const png = pb.dataForType($.NSPasteboardTypePNG);
  if (png && png.length > 0 && png.length <= 12582912) {
    out.imageDataUrl = 'data:image/png;base64,' + ObjC.unwrap(png.base64EncodedStringWithOptions(0));
  } else {
    const tiff = pb.dataForType($.NSPasteboardTypeTIFF);
    if (tiff && tiff.length > 0 && tiff.length <= 12582912) {
      const rep = $.NSBitmapImageRep.imageRepWithData(tiff);
      const converted = rep ? rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({})) : null;
      if (converted && converted.length > 0 && converted.length <= 12582912) {
        out.imageDataUrl = 'data:image/png;base64,' + ObjC.unwrap(converted.base64EncodedStringWithOptions(0));
      }
    }
  }
}
JSON.stringify(out);
`;

/** Fallback macOS NSPasteboard reader when Smart Paste is triggered without a native Chromium clipboard snapshot. */
export async function readMacPasteboard(launcher: Launcher): Promise<ClipboardInput> {
  if (process.platform !== 'darwin') return {};
  let stdout = '';
  const proc = launcher('/usr/bin/osascript', ['-l', 'JavaScript', '-e', JXA_READ_PASTEBOARD], {
    cwd: '/',
    env: {PATH: '/usr/bin:/bin'},
    onStdout(chunk) { stdout += chunk.toString('utf8'); },
    onStderr() {},
  });
  const timer = setTimeout(() => proc.kill('SIGKILL'), 3000);
  timer.unref();
  try {
    const {exitCode} = await proc.done;
    if (exitCode !== 0 || !stdout.trim()) return {};
    const parsed = JSON.parse(stdout.trim()) as Partial<ClipboardInput>;
    return {
      ...(typeof parsed.text === 'string' && parsed.text ? {text: parsed.text} : {}),
      ...(typeof parsed.html === 'string' && parsed.html ? {html: parsed.html} : {}),
      ...(typeof parsed.imageDataUrl === 'string' && parsed.imageDataUrl ? {imageDataUrl: parsed.imageDataUrl} : {}),
      ...(Array.isArray(parsed.pdfFilePaths) && parsed.pdfFilePaths.length ? {pdfFilePaths: parsed.pdfFilePaths} : {}),
      ...(typeof parsed.pdfBase64 === 'string' && parsed.pdfBase64 ? {pdfBase64: parsed.pdfBase64} : {}),
    };
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}

/** Normalizes any clipboard source (text, HTML, PDF file/bytes via `aux-pdf.node`, or image screenshot). */
export async function normalizeClipboard(
  input: ClipboardInput,
  options: {pdfAddon?: PdfBuiltin | undefined} = {},
): Promise<NormalizedClipboard> {
  const addon = options.pdfAddon ?? pdfBuiltin();
  let pdfText = '';
  const pdfFields: Record<string, string> = {};
  let imageDataUrl = input.imageDataUrl?.trim() || undefined;

  // 1. Handle PDF file paths on the clipboard (e.g. Finder ⌘C on an invoice.pdf).
  const pdfPaths = (input.pdfFilePaths ?? []).filter(file => typeof file === 'string' && path.isAbsolute(file));
  for (const filePath of pdfPaths.slice(0, 2)) {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.pdf') {
      const extracted = await extractPdfSource(filePath, addon);
      if (extracted.text) pdfText = pdfText ? `${pdfText}\n\n${extracted.text}` : extracted.text;
      Object.assign(pdfFields, extracted.fields);
      if (!imageDataUrl && extracted.renderedImageDataUrl) imageDataUrl = extracted.renderedImageDataUrl;
    } else if (!imageDataUrl && IMAGE_EXTENSIONS.has(ext)) {
      const bytes = await readFile(filePath).catch(() => null);
      if (bytes && bytes.length > 0 && bytes.length <= MAX_IMAGE_BYTES) {
        imageDataUrl = `data:${IMAGE_MIME[ext] ?? 'image/png'};base64,${bytes.toString('base64')}`;
      }
    }
  }

  // 2. Handle raw PDF pasteboard data (`com.adobe.pdf`) via secure temporary file + `aux-pdf.node`.
  if (!pdfText && input.pdfBase64) {
    const bytes = Buffer.from(input.pdfBase64, 'base64');
    if (bytes.length > 0 && bytes.length <= MAX_PDF_BYTES) {
      const tempDir = await mkdtemp(path.join(os.tmpdir(), 'aux-smart-paste-clip-'));
      const tempPdf = path.join(tempDir, 'clipboard.pdf');
      try {
        await writeFile(tempPdf, bytes, {mode: 0o600});
        const extracted = await extractPdfSource(tempPdf, addon);
        if (extracted.text) pdfText = extracted.text;
        Object.assign(pdfFields, extracted.fields);
        if (!imageDataUrl && extracted.renderedImageDataUrl) imageDataUrl = extracted.renderedImageDataUrl;
      } finally {
        await rm(tempDir, {recursive: true, force: true}).catch(() => undefined);
      }
    }
  }

  const text = (input.text ?? '').trim();
  const html = input.html?.trim() || undefined;
  const combinedText = pdfText || text;

  const sourceKind: NormalizedClipboard['sourceKind'] =
    pdfText || Object.keys(pdfFields).length > 0 || pdfPaths.some(p => p.toLowerCase().endsWith('.pdf')) || input.pdfBase64
      ? 'pdf'
      : imageDataUrl && !text && !html
        ? 'image'
        : html && /<table\b/i.test(html)
          ? 'html'
          : combinedText
            ? 'text'
            : imageDataUrl
              ? 'image'
              : 'empty';

  return {
    text: combinedText,
    ...(html ? {html} : {}),
    ...(imageDataUrl ? {imageDataUrl} : {}),
    ...(pdfText ? {pdfText} : {}),
    ...(Object.keys(pdfFields).length > 0 ? {pdfFields} : {}),
    sourceKind,
  };
}
