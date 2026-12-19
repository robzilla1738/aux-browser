// Question evidence belongs to one exact pending request. A retry of the same file ID and bytes returns the same path.
import {createHash, randomUUID} from 'node:crypto';
import {link, mkdir, open, realpath, unlink} from 'node:fs/promises';
import path from 'node:path';
import {TRPCError} from '@trpc/server';
import {z} from 'zod';
import {attachmentName} from './attachment-name.ts';
import {readStoredAttachment} from './attachments.ts';

export const QUESTION_EVIDENCE_BYTES = 10 * 1024 * 1024;
const MAX_FILES = 10;
export const questionEvidenceFile = z.object({id: z.uuid(), type: z.literal('file'), name: z.string().trim().min(1).max(255),
  mimeType: z.string().regex(/^[a-z0-9][a-z0-9.+_-]*\/[a-z0-9][a-z0-9.+_-]*$/i).max(255)});
const reference = questionEvidenceFile.extend({path: z.string().max(1024)});
export const questionEvidenceRequest = z.object({toolCallId: z.string().min(1).max(512), suspensionId: z.string().min(1).max(512)});
export const questionEvidenceUpload = questionEvidenceRequest.extend({
  attachment: questionEvidenceFile.extend({data: z.base64().max(Math.ceil(QUESTION_EVIDENCE_BYTES / 3) * 4)}),
});
const responseSchema = z.object({answers: z.array(z.object({header: z.string(), answer: z.string().max(200_000), selectedIndices: z.array(z.number().int().nonnegative()).optional(), attachments: z.array(reference).max(MAX_FILES).optional()})).min(1).max(50)});

type Attachment = z.infer<typeof questionEvidenceFile>;
export type Request = z.infer<typeof questionEvidenceRequest>;
type Waiting = {kind?: string; toolCallId?: string; id?: string; suspensionId?: string; resolvedAt?: string; response?: unknown; error?: unknown};
export const pendingQuestion = (waiting: Waiting | null | undefined, request: Request): boolean =>
  !!waiting && waiting.kind === 'ask-user-question' && !waiting.resolvedAt && !waiting.response && !waiting.error &&
  waiting.toolCallId === request.toolCallId && (waiting.suspensionId ?? waiting.id) === request.suspensionId;
type Question = {header: string; secret?: boolean};
type Broker = <T>(run: () => Promise<T>) => Promise<T>;

export function evidencePath(request: Request, file: Attachment) {
  const scope = createHash('sha256').update(JSON.stringify([request.toolCallId, request.suspensionId])).digest('hex').slice(0, 24);
  const name = attachmentName(file.name, file.mimeType), extension = path.extname(name);
  return `./attachments/answer-${scope}-${file.id}-${path.basename(name, extension).slice(0, 100)}${extension.slice(0, 20)}`;
}

export async function writeQuestionEvidence(root: string, request: Request, upload: z.infer<typeof questionEvidenceUpload>['attachment'], write: Broker) {
  const {data, ...file} = upload, relative = evidencePath(request, file), content = Buffer.from(data, 'base64');
  if (content.length > QUESTION_EVIDENCE_BYTES) throw new TRPCError({code: 'PAYLOAD_TOO_LARGE', message: 'Question evidence can be up to 10 MB per file.'});
  const published = await write(async () => {
    const folder = path.join(root, 'attachments');
    await mkdir(folder, {recursive: true});
    const realRoot = await realpath(root), directory = await realpath(folder);
    if (directory !== path.join(realRoot, 'attachments')) throw Error('Question evidence must stay in the chat folder.');
    // Publish the whole bytes atomically. A concurrent retry cannot replace a file that is already referenced: a file already
    // there is this write's answer, not its failure (a write that throws is unknown work, which makes the next quit unclean).
    const temporary = path.join(directory, `.question-${randomUUID()}.tmp`);
    const handle = await open(temporary, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(content);
        await handle.sync();
      } finally {
        await handle.close();
      }
      return await link(temporary, path.join(directory, path.basename(relative))).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
        return false;
      });
    } finally {
      await unlink(temporary).catch(() => {});
    }
  });
  if (!published) {
    const stored = await readStoredAttachment(root, relative, QUESTION_EVIDENCE_BYTES);
    if (!stored.equals(content)) throw new TRPCError({code: 'CONFLICT', message: 'A different file already uses this attachment ID. Remove it and attach the file again.'});
  }
  return {...file, path: relative};
}

/** Bind each attachment to the exact pending question, and give the receiving agent the path on its Mac. */
export async function questionResponse(root: string, request: Request, value: unknown, questions?: readonly Question[]) {
  const answers = (value as {answers?: unknown} | null)?.answers;
  if (!Array.isArray(answers) || !answers.some(answer => answer && typeof answer === 'object' && 'attachments' in answer)) return value;
  return {answers: await validatedQuestionAnswers(root, request, value, questions)};
}

export async function validatedQuestionAnswers(root: string, request: Request, value: unknown, questions?: readonly Question[]) {
  const parsed = responseSchema.safeParse(value);
  if (!questions || !parsed.success || parsed.data.answers.length !== questions.length ||
      parsed.data.answers.some((answer, index) => answer.header !== questions[index]?.header || (!(questions[index]?.secret ? answer.answer : answer.answer.trim()) && !answer.attachments?.length))) {
    throw new TRPCError({code: 'BAD_REQUEST', message: 'The evidence must belong to the questions on this card.'});
  }
  const attachments = parsed.data.answers.flatMap(answer => answer.attachments ?? []);
  if (attachments.length > MAX_FILES || new Set(attachments.map(file => file.id)).size !== attachments.length) {
    throw new TRPCError({code: 'BAD_REQUEST', message: 'Attach up to 10 different files per question card.'});
  }
  return await Promise.all(parsed.data.answers.map(async answer => ({
    ...answer,
    ...answer.attachments?.length ? {attachments: await Promise.all(answer.attachments.map(async file => {
      if (file.path !== evidencePath(request, file)) throw new TRPCError({code: 'BAD_REQUEST', message: 'This file belongs to a different question.'});
      await readStoredAttachment(root, file.path, QUESTION_EVIDENCE_BYTES).catch(() => {
        throw new TRPCError({code: 'NOT_FOUND', message: 'The evidence file is missing. Attach it again.'});
      });
      return {...file, path: path.resolve(root, file.path)};
    }))} : {},
  })));
}
