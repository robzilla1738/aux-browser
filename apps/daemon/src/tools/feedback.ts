// `submit_feedback`: feedback about Aux, sent from a chat as the feedback form sends it (agent/feedback.ts).
import {Type} from 'typebox';
import {FEEDBACK_MOST_FILES, FEEDBACK_MOST_MESSAGE, type FeedbackReport} from '../agent/feedback.ts';
import {FEEDBACK_TOOL, FEEDBACK_TOOL_NAME} from '../prompts/aux-tools.ts';
import {text, type Tool} from './common.ts';

const P = FEEDBACK_TOOL.params;

export function feedbackTool(send: (report: FeedbackReport) => Promise<void>): Tool<FeedbackReport> {
  return {
    name: FEEDBACK_TOOL_NAME, label: 'Send feedback', description: FEEDBACK_TOOL.description,
    parameters: Type.Object({
      category: Type.Union(['bug', 'idea', 'question', 'other'].map(name => Type.Literal(name)), {description: P.category}),
      message: Type.String({minLength: 1, maxLength: FEEDBACK_MOST_MESSAGE, description: P.message}),
      contact: Type.Optional(Type.String({maxLength: 254, description: P.contact})),
      files: Type.Optional(Type.Array(Type.String({minLength: 1}), {maxItems: FEEDBACK_MOST_FILES, description: P.files})),
    }) as never,
    async execute(_toolCallId, report) {
      await send(report);
      return text(`Sent to the Aux team as ${report.category === 'other' ? 'feedback' : `a${report.category === 'idea' ? 'n' : ''} ${report.category}`}${report.files?.length ? ` with ${report.files.length} attachment${report.files.length === 1 ? '' : 's'}` : ''}.`,
        {sent: true, category: report.category});
    },
  };
}
