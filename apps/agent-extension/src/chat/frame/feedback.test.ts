// `/feedback <text>`: the text reaches the feedback form through the form's own draft, and the form opens.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DRAFT_KEY} from '../../feedback/draft.ts';
import {offerFeedback} from './feedback.ts';

const memory = (kept: Record<string, string> = {}) => ({kept, getItem: (key: string) => kept[key] ?? null, setItem: (key: string, value: string) => void (kept[key] = value)});

test('the text after /feedback becomes the form’s report, added to a report already begun; the form opens either way', () => {
  const opened: string[] = [];
  const fresh = memory();
  offerFeedback(fresh, '  The panel went blank  ', page => void opened.push(page));
  assert.deepEqual(JSON.parse(fresh.kept[DRAFT_KEY]!), {category: 'bug', message: 'The panel went blank', contact: ''});
  const begun = memory({[DRAFT_KEY]: JSON.stringify({category: 'idea', message: 'Tabs in a grid', contact: 'me@example.com'})});
  offerFeedback(begun, 'and in the panel', page => void opened.push(page));
  assert.deepEqual(JSON.parse(begun.kept[DRAFT_KEY]!), {category: 'idea', message: 'Tabs in a grid\n\nand in the panel', contact: 'me@example.com'});
  // No text leaves the form's draft alone; storage that throws still opens the form.
  offerFeedback(begun, '   ', page => void opened.push(page));
  offerFeedback({getItem: () => { throw new Error('blocked'); }, setItem() {}}, 'Hello', page => void opened.push(page));
  assert.deepEqual([JSON.parse(begun.kept[DRAFT_KEY]!).message, opened], ['Tabs in a grid\n\nand in the panel', Array(4).fill('aux-feedback.html')]);
});
