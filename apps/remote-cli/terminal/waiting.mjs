// What a chat waits on, as the terminal asks it: the same cards as the Mac's chat page (composer/view/Suspension.tsx and
// SecretRequestCard.tsx), each answered with one key. Both the full-screen client and plain mode draw from this.

const text = value => typeof value === 'string' ? value : '';
const sentence = why => why ? `${why[0].toUpperCase()}${why.slice(1)}${/[.!?]$/.test(why) ? '' : '.'}` : '';
const ALWAYS_ASK = ['needs-you'];
const OP_REFERENCE = /^op:\/\/[^/\s]+\/[^/\s]+\/\S+$/;
/** A tool as a person would say the step, as the Mac's approval card words it (chat/composer/view/Suspension.tsx toolSubject): a shell is "Run command". */
const TOOL_SUBJECTS = {bash: 'Run command'};
const toolSubject = tool => TOOL_SUBJECTS[tool] ?? `${tool[0].toUpperCase()}${tool.slice(1).replaceAll('_', ' ')}`;

/**
 * A card: `title`, `body` (lines of `[text, style]` spans), `choices` ({label, answer}, {label, write} which opens a field
 * whose text `write.send` turns into the answer, or {label, pick} for a question), `field` (typed text; `send` gives an
 * outcome), `cancel` (what Escape answers). An outcome is `{answer}`, or `{next}` for a set's next question.
 * `progress` carries a set's step and answers.
 */
export function describeWaiting(waiting, progress = {step: 0, answers: [], picked: []}) {
  const request = waiting?.request ?? {};
  const source = text(request.source?.title);
  if (waiting?.kind === 'secret-request') return secretCard(request);
  if (waiting?.kind === 'ask-user-question' && Array.isArray(request.questions) && request.questions.length) return questionCard(request.questions, progress, source);
  if (waiting?.kind === 'action-confirmation') return confirmationCard(request);
  if (waiting?.kind === 'approval' && request.scope?.args?.risk === 'needs-you') return needsYouCard(request.scope.args);
  if (waiting?.kind === 'approval') return approvalCard(request, source);
  return {title: 'Aux is waiting for an answer', body: [[['Answer it in Aux: /open shows this chat there.', 'dim']]], choices: []};
}

function approvalCard(request, source) {
  const scope = request.scope ?? {}, args = scope.args ?? {};
  const isFile = scope.type === 'file' && typeof scope.path === 'string';
  const subject = isFile ? (scope.mode === 'read' ? 'Read file' : 'Write file')
    : scope.type === 'network' ? 'Access network' : scope.tool ? toolSubject(scope.tool) : scope.type ?? 'An action';
  const isWorded = typeof args.action === 'string' && args.command === undefined && args.auxApproval === undefined && request.sourceTaskId === undefined;
  const body = [];
  if (source) body.push([[source, 'dim']]);
  if (isWorded) {
    body.push([[text(args.action), '']]);
    if (args.why) body.push([[text(args.why), 'dim']]);
  } else {
    body.push([[subject, 'bold']]);
    const prose = [text(request.reason) || text(args.why), text(args.title), text(args.action), scope.tool === 'dev_server' ? 'It runs outside the sandbox.' : ''].filter(Boolean);
    for (const line of prose) body.push([[line, 'dim']]);
    const lines = isFile ? [scope.path] : [text(args.command), text(args.working_dir ?? args.cwd), text(args.path ?? args.file_path), ...(Array.isArray(request.patterns) ? request.patterns.map(text) : [])].filter(Boolean);
    for (const line of lines) body.push([[line, 'code']]);
  }
  const refused = typeof request.refusal === 'string' && request.refusal;
  if (refused) body.push([[request.refusal, 'dim']]);
  const canGrant = typeof request.canGrant === 'boolean' ? request.canGrant : !request.once && !request.source && !ALWAYS_ASK.includes(text(args.risk));
  const always = isFile ? (scope.mode === 'read' ? 'Always allow reading this file' : 'Always allow reading and writing this file')
    : text(args.site) ? `Allow, and do not ask again on ${text(args.site)}` : 'Allow, and do not ask again for this action';
  const deny = {verdict: 'deny', always: false};
  return {
    title: 'Allow Aux to do this action?', body,
    choices: [
      ...refused ? [] : [{label: 'Allow', answer: {verdict: 'allow', always: false}}],
      {label: 'Deny', answer: deny},
      ...canGrant && !refused ? [{label: always, answer: {verdict: 'allow', always: true}}] : [],
      ...canGrant && !refused && isFile ? [{label: 'Always allow every file in its folder', answer: {verdict: 'allow', always: true, grant: 'folder'}}] : [],
    ],
    cancel: deny,
  };
}

function needsYouCard(args) {
  const skip = {verdict: 'deny', always: false, decision: 'decline'};
  return {
    title: 'Aux needs you',
    body: [[[[sentence(text(args.why)), 'Take over in its tab or the app, then choose Done.'].filter(Boolean).join(' '), 'dim']]],
    choices: [
      {label: 'Done, continue', answer: {verdict: 'allow', always: false, decision: 'once'}},
      {label: 'Skip this step', answer: skip},
      {label: 'Reply…', write: {placeholder: 'Tell the agent what to do instead', send: message => ({verdict: 'deny', always: false, decision: 'reply', message})}},
    ],
    cancel: skip,
  };
}

function confirmationCard(request) {
  const site = text(request.site);
  const body = request.message ? [[[text(request.message), '']]] : [];
  return {
    title: text(request.title) || 'Confirm this action?', body,
    choices: [
      {label: request.recovery ? 'Retry' : 'Confirm', answer: {verdict: 'confirm'}},
      ...request.offerAlways ? [{label: site ? `${request.recovery ? 'Retry' : 'Confirm'}, and do not ask again on ${site}` : `${request.recovery ? 'Retry' : 'Confirm'}, and do not ask again`, answer: {verdict: 'confirm', always: true}}] : [],
      {label: request.recovery ? 'Continue' : 'Cancel', answer: {verdict: 'deny'}},
      {label: 'Custom answer…', write: {placeholder: 'Tell Aux what to do instead', send: instruction => ({verdict: 'deny', instruction})}},
    ],
    cancel: {verdict: 'deny'},
  };
}

function secretCard(request) {
  const where = request.delivery === 'file' ? (request.filename || '0600 temporary file') : (request.envVar || request.name || 'Environment variable');
  const body = [[[where, 'code']]];
  if (request.description) body.push([[text(request.description), 'dim']]);
  body.push([['Delivered straight to the tool: never kept in the chat or shown to the model.', 'dim']]);
  return {
    title: request.label || request.name || 'Secret requested', body, choices: [],
    field: {secret: true, placeholder: request.format ? `Value (${request.format}), or an op:// reference` : 'Paste the value, or an op:// reference',
      send: value => OP_REFERENCE.test(value.trim()) ? {answer: {mode: 'onepassword', reference: value.trim()}} : value ? {answer: {mode: 'value', value}} : undefined},
    cancel: {mode: 'cancel'},
  };
}

/** One question of a set; the last one sends every answer. */
function questionCard(questions, progress, source) {
  const at = Math.min(progress.step, questions.length - 1), question = questions[at];
  const options = question.options ?? [];
  const finish = answer => {
    const answers = [...progress.answers.slice(0, at), answer];
    if (at + 1 < questions.length) return {next: {step: at + 1, answers, picked: []}};
    return {answer: {answers: questions.map((each, index) => ({header: each.header, answer: answers[index] ?? ''}))}};
  };
  const body = [];
  if (source) body.push([[source, 'dim']]);
  if (question.question && question.question !== question.header) body.push([[question.question, '']]);
  return {
    title: questions.length > 1 ? `${question.header} · ${at + 1} of ${questions.length}` : question.header || 'Question',
    body, multiple: !!question.multiple,
    choices: options.map(option => ({label: option.label, ...option.description ? {about: option.description} : {}, pick: () => finish(option.label)})),
    /** For a multiple-choice question: the picked options, sent together. */
    finishPicked: picked => finish(picked.map(index => options[index].label).join(', ')),
    field: {secret: !!question.secret, placeholder: options.length ? 'Or write your answer' : 'Write your answer',
      send: value => (question.secret ? value : value.trim()) ? finish(question.secret ? value : value.trim()) : undefined},
    cancel: undefined,
    finish,
  };
}
