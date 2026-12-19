// A question the agent put to the person (`ask_user_question`), as the conversation shows it: each question and, once given,
// the person's answer. The answers come from the result's `answers` (engine/toolset.ts); a result without them (a local agent
// CLI's own step of the same call) is read by its lines, `- <header>: <answer>` in the questions' order.
import type {ToolStep} from '../rows.ts';
import {textOf} from '../messages.ts';

export type Asked = {header: string; question: string; answer: string | undefined};

const asText = (value: unknown) => (typeof value === 'string' ? value : '');

function answersOf(step: ToolStep, headers: readonly string[]): (string | undefined)[] {
  const given = (step.result?.details as {answers?: {header?: unknown; answer?: unknown}[]} | undefined)?.answers;
  if (Array.isArray(given)) return headers.map((_, index) => asText(given[index]?.answer).trim() || undefined);
  const text = step.result ? `\n${textOf(step.result.content)}` : '';
  let from = 0;
  const marks = headers.map(header => {
    const mark = `\n- ${header}: `, at = text.indexOf(mark, from);
    if (at === -1) return undefined;
    from = at + mark.length;
    return {at, end: from};
  });
  return marks.map((mark, index) => mark ? text.slice(mark.end, marks.slice(index + 1).find(Boolean)?.at).trim() || undefined : undefined);
}

export function askedOf(step: ToolStep): Asked[] {
  const questions = (Array.isArray(step.arguments.questions) ? step.arguments.questions : []) as {header?: unknown; question?: unknown}[];
  const headers = questions.map(question => asText(question.header));
  const answers = step.result && !step.result.isError ? answersOf(step, headers) : [];
  return questions.map((question, index) => ({header: headers[index]!, question: asText(question.question) || headers[index]!, answer: answers[index]}));
}

/** The question is still open: no result yet, while the run goes on. */
export const isOpenQuestion = (step: ToolStep) => !step.result && (step.state === 'waiting' || step.state === 'running');
