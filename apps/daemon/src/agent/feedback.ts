import {readFile} from 'node:fs/promises';
import path from 'node:path';

export type FeedbackCategory = 'bug' | 'idea' | 'question' | 'other';
export type FeedbackReport = {category: FeedbackCategory; message: string; contact?: string | undefined; files?: readonly string[] | undefined};
export type FeedbackDeps = {
  version: string;
  /** The account's authenticated service call, or undefined for a local account. */
  signedIn?: ((form: FormData) => Promise<Response>) | undefined;
  anonymous: (form: FormData) => Promise<Response>;
  readFile?: (file: string) => Promise<Uint8Array>;
  /** macOS's version, as `ProductVersion`. */
  systemVersion?: () => Promise<string | undefined>;
};

/** The form's limits (feedback/Feedback.tsx, the service's FEEDBACK_LIMITS). */
export const FEEDBACK_MOST_MESSAGE = 4000, FEEDBACK_MOST_FILES = 4;
/** The service's reasons, as the form words them. */
const REFUSALS: Readonly<Record<string, string>> = {
  RATE_LIMITED: 'That’s a lot of feedback at once. Try again in a little while.',
  TOO_LARGE: 'The attachments are too large: a picture can be up to 8 MB and a recording up to 20 MB.',
  UNSUPPORTED_FILE: 'Only pictures (PNG, JPEG, GIF, WebP, HEIC) and recordings (MP4, MOV, WebM) can be attached.',
  FEEDBACK_FULL: 'Feedback can’t be sent right now. Try again tomorrow.',
};

export const macosVersion = async () => {
  const plist = await readFile('/System/Library/CoreServices/SystemVersion.plist', 'utf8').catch(() => '');
  return plist.match(/<key>ProductVersion<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
};

export async function sendFeedback(report: FeedbackReport, deps: FeedbackDeps): Promise<void> {
  const message = report.message.trim();
  if (!message) throw new Error('Say what the feedback is first.');
  if (message.length > FEEDBACK_MOST_MESSAGE) throw new Error(`Feedback can be up to ${FEEDBACK_MOST_MESSAGE.toLocaleString('en-US')} characters; this is ${message.length.toLocaleString('en-US')}.`);
  const files = report.files ?? [];
  if (files.length > FEEDBACK_MOST_FILES) throw new Error(`Attach up to ${FEEDBACK_MOST_FILES} files.`);
  const form = new FormData();
  form.set('category', report.category);
  form.set('message', message);
  if (report.contact?.trim()) form.set('contact', report.contact.trim());
  form.set('version', `Aux ${deps.version}`);
  const system = await (deps.systemVersion ?? macosVersion)();
  if (system) form.set('system', `macOS ${system}`);
  for (const file of files) form.append('file', new Blob([await (deps.readFile ?? readFile)(file) as Uint8Array<ArrayBuffer>]), path.basename(file));
  const response = deps.signedIn ? await deps.signedIn(form) : await deps.anonymous(form);
  const reply = await response.json().catch(() => null) as {ok?: boolean; code?: string; error?: string} | null;
  if (response.status === 201 && reply?.ok === true) return;
  throw new Error((reply?.code && REFUSALS[reply.code]) || reply?.error || `The feedback was not accepted (${response.status}).`);
}
