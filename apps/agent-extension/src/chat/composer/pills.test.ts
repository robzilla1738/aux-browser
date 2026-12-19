import assert from 'node:assert/strict';
import {test} from 'node:test';
import {activatedSkills, chipAttachments, isActivation, messageParts, pastedAttachments, removedReferences, skillItems, tokenOf, unwrittenReferences, writtenIn} from './pills.ts';
import {tokenParts} from './rich/query.ts';

const PDF = {name: 'pdf', path: 'builtin/pdf', creator: 'builtin', description: 'Read and fill PDFs'};
const PDF_TOOLS = {name: 'pdf-tools', path: 'user/pdf-tools'};

test('a skill is in the text where its `$name` is a whole word, the longest name first', () => {
  const tokens = [PDF, PDF_TOOLS].map(skill => ({id: `skill:${skill.name}`, type: 'skill' as const, name: skill.name}));
  assert.deepEqual(tokenParts('$pdf-tools then $pdf, not $pdfs', tokens).map(part => (typeof part === 'string' ? part : `<${part.name}>`)), ['<pdf-tools>', ' then ', '<pdf>', ', not $pdfs']);
});

test('a message goes with each skill its text names, as a skill attachment, and none for one it does not', () => {
  assert.deepEqual(activatedSkills('$pdf merge these', [PDF, PDF_TOOLS]), [{id: 'skill:pdf', type: 'skill', name: 'pdf', skillPath: 'builtin/pdf', creator: 'builtin'}]);
  assert.deepEqual(activatedSkills('pdf merge these', [PDF]), []);
  assert.deepEqual(skillItems([PDF]), [{id: 'skill:pdf', name: 'pdf', group: 'Skills', detail: 'Read and fill PDFs', skill: PDF}]);
});

test('a sent message shows its mentions and skills in place, and a command it ran first', () => {
  const tab = {id: 'tab:1', type: 'tab', name: 'Docs', url: 'https://docs.example'};
  const skill = {id: 'skill:pdf', type: 'skill', name: 'pdf', skillPath: 'builtin/pdf'};
  const command = {id: 'command:review', type: 'command', name: 'review'};
  const file = {id: 'f1', type: 'file', name: 'plan.pdf'};
  const shown = (text: string, attachments: {id: string; type: string; name: string}[]) => messageParts(text, attachments).map(part => (typeof part === 'string' ? part : `<${part.type}:${part.name}>`));
  assert.deepEqual(shown('$pdf merge @Docs now', [tab, skill, file]), ['<skill:pdf>', ' merge ', '<tab:Docs>', ' now']);
  assert.deepEqual(shown('Review the diff.', [command]), ['<command:review>', ' ', 'Review the diff.']);
  assert.deepEqual([tab, skill, command, file].map(isActivation), [false, true, true, false]);
});

test('a mention written in the text is its pill alone, not a chip too; one no longer written, a file or a selection is a chip', () => {
  const clerk = {id: 'tab:7', type: 'tab', targetId: '7', name: 'Dashboard | Clerk.com', url: 'https://dashboard.clerk.com/'};
  const model = {id: 'model:m', type: 'model', name: 'Muse Ember'};
  const chat = {id: 'chat:c', type: 'chat', name: 'Release notes'};
  const file = {id: 'f1', type: 'file', name: 'plan.pdf'}, selection = {id: 'selection:1', type: 'text', name: 'Selected Text'};
  const skill = {id: 'skill:pdf', type: 'skill', name: 'pdf'};
  const ids = (text: string, attachments: {id: string; type: string; name: string}[]) => chipAttachments(text, attachments).map(each => each.id);
  assert.deepEqual(ids('@Dashboard | Clerk.com add a domain', [clerk]), []);
  assert.deepEqual(ids('ask @Muse Ember about @Release notes', [model, chat, file, selection, skill]), ['f1', 'selection:1']);
  // The pill deleted while the tab stayed attached: the chip shows it is still going with the message.
  assert.deepEqual(ids('add a domain', [clerk, file]), ['tab:7', 'f1']);
  // The panel's own tab, mentioned by name too, is one pill (the `@` list attaches it once).
  assert.deepEqual(ids('what is on @Dashboard | Clerk.com', [{...clerk, id: 'followed-tab'}]), []);
});

test('a token begins only where a word could: never inside an address, a path or another word, and a command only at the start', () => {
  const docs = {id: 'command:docs', type: 'command' as const, name: 'docs'}, pdf = {id: 'skill:pdf', type: 'skill' as const, name: 'pdf'};
  assert.deepEqual(tokenParts('see https://site/docs and src/docs', [docs]), ['see https://site/docs and src/docs']);
  assert.deepEqual(tokenParts('/docs for the API', [docs]), [docs, ' for the API']);
  assert.deepEqual(tokenParts('run x$pdf, then $pdf', [pdf]), ['run x$pdf, then ', pdf]);
});

const TRIP = {id: 'chat:trip', type: 'chat', chatId: 'trip', name: 'Trip notes'};
const PR = {id: 'pr:owner/repo#42', type: 'pull-request', name: '42', number: 42, title: 'Fix', url: 'https://github.com/owner/repo/pull/42', repository: 'owner/repo', head: 'fix', base: 'main', state: 'open'};
const FOLDER = {id: 'folder-1', type: 'directory', name: 'src', path: '/repo/src'};
const TAB = {id: 'tab:1', type: 'tab', name: 'Docs'};

test('chats, pull requests and folders are written in as pills; deleting a pill takes its reference out; a tab stays a chip', () => {
  assert.deepEqual(unwrittenReferences('see', [TRIP, PR, FOLDER, TAB]).map(each => each.id), ['chat:trip', 'pr:owner/repo#42', 'folder-1']);
  const written = writtenIn('see', 3, [TRIP, PR, FOLDER].map(each => tokenOf(each)!));
  assert.deepEqual(written, {text: 'see @Trip notes #42 @src ', caret: 25});
  assert.deepEqual(unwrittenReferences(written.text, [TRIP, PR, FOLDER]), []);
  assert.deepEqual(removedReferences(written.text, 'see @Trip notes @src ', [TRIP, PR, FOLDER, TAB]), ['pr:owner/repo#42']);
  assert.deepEqual(removedReferences('@Docs and', 'and', [TAB]), []);
  assert.deepEqual(chipAttachments('and', [TAB]).map(each => each.id), ['tab:1']);
});

test('a paste carries back the references the field knows, and rebuilds only chats, models and pull requests', () => {
  const payload = JSON.stringify([TRIP, FOLDER, {...FOLDER, id: 'folder-2', path: '/etc'}, PR]);
  const known = (id: string) => (id === 'folder-1' ? FOLDER : undefined);
  assert.deepEqual(pastedAttachments(payload, known).map(each => each.id), ['chat:trip', 'folder-1', 'pr:owner/repo#42']);
  assert.deepEqual(pastedAttachments('not json', known), []);
});
