import {mkdir, writeFile} from 'node:fs/promises';
import {assistant, call, result, runFrames, text, thinking, user} from '../src/chat/testing.ts';

const fixtures = new URL('../fixtures/chat/', import.meta.url);
await mkdir(fixtures, {recursive: true});
const request = user(1, 'What time does the garden open?');
const answer = assistant(5, [text('The garden opens at nine.')]);
const lookup = assistant(2, [text('Checking the calendar.'), call('hours', 'fixture_lookup')], {stopReason: 'toolUse'});
const hours = result('hours', '09:00', {timestamp: 3, toolName: 'fixture_lookup'});
const success = [request, lookup, hours, answer];
const cases = {
  'plain-answer': [request, answer],
  'answer-with-thinking': [request, assistant(2, [thinking('Check opening hours'), text('It opens at nine.')])],
  'tool-success': success,
  'tool-failure': [request, assistant(2, [call('closed', 'fixture_fail')], {stopReason: 'toolUse'}),
    result('closed', 'Calendar unavailable', {isError: true, toolName: 'fixture_fail', timestamp: 3}),
    assistant(4, [text('The calendar is offline.')])],
  'stopped-turn': [request, assistant(2, [text('The garden')], {stopReason: 'aborted', errorMessage: 'Request was aborted'})],
  'queued-message': [request, answer, user(6, 'And on Saturday?'), assistant(7, [text('It opens at ten.')])],
  approval: success,
};
for (const [name, messages] of Object.entries(cases)) {
  const frames = runFrames(name, messages);
  const sample = {name, source: 'synthetic', messages, frames};
  if (name === 'approval') {
    const pending = frames.findIndex(frame => frame.event.type === 'message_start' && frame.event.message.role === 'toolResult');
    if (pending < 0) throw new Error('Missing tool result');
    sample.framesAfterAllow = frames.splice(pending);
    sample.messagesWhileSuspended = messages.slice(0, 2);
    sample.sessionWhileSuspended = {suspension: {type: 'approval', toolCallId: 'hours'}};
  }
  await writeFile(new URL(name + '.json', fixtures), JSON.stringify(sample, null, 2) + '\n');
}
