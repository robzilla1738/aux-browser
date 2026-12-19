// Settings → Models: the acceptance list of settings-models.md that needs no screen.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {canRefresh, cliRowsOf, effortOf, estimateOf, modelOptions, providerFacts, providersOf, withChoice, withWriterChoice, writerEffortOf, providerActions, providerDescription, refreshLabel, removal, seededLimit, shownChoice, toggledModel, typedPercent, typedTokens, usageLines, usageSummary, vendorOf, withModelLimit, withPercent, type Available, type Credential} from './models-page.ts';

const provider = (more: Partial<Credential>): Credential => ({id: 'openai', name: 'OpenAI', method: 'api_key', ...more});

test('verification labels describe what Aux actually checked', () => {
  assert.deepEqual((['unchecked', 'verified', 'unconfirmed'] as const).map(verification => providerDescription(provider({verification}))),
    ['API key saved', 'API key verified', 'API key saved · connection unverified']);
});

test('a provider whose model list could not be read says why, in place of what its key was once told', () => {
  const words = 'OpenAI model discovery failed. Check the connected API key and its permissions (HTTP 401).';
  const [openai] = providersOf({connectedProviders: [{providerId: 'openai', type: 'api_key', verification: 'verified', catalogError: `${words} Your existing models are unchanged.`}]});
  assert.equal(providerDescription(openai!), words);
  assert.equal(providerDescription(providersOf({connectedProviders: [{providerId: 'openai', type: 'api_key', verification: 'verified'}]})[0]!), 'API key verified');
});

test('a provider’s description and menu follow how it is connected', () => {
  assert.deepEqual([providerDescription(provider({state: 'auth-expired'})), providerDescription(provider({id: 'aux', plan: 'Pro'})), providerDescription(provider({method: 'oauth', type: 'subscription'})), providerDescription(provider({}))], ['Reauthentication required', 'Pro', 'On this Mac', 'API key']);
  assert.deepEqual([providerActions(provider({})), providerActions(provider({id: 'claude-code', method: 'oauth'})), providerActions(provider({id: 'openrouter'})), providerActions(provider({id: 'mine', method: 'models_json', custom: true})), providerActions(provider({id: 'aux', method: 'oauth'}))], [['edit', 'disconnect'], ['reauthenticate', 'disconnect'], ['set-models', 'edit', 'disconnect'], ['edit', 'delete'], ['set-models', 'disconnect']]);
  assert.deepEqual([removal(provider({})).title, removal(provider({custom: true})).procedure], ['Are you sure you want to disconnect OpenAI?', 'models.removeCustomProviderConfig']);
  assert.deepEqual([providerActions(provider({id: 'fx-cli', method: 'cli', driver: 'acp'})), providerActions(provider({id: 'claude-code', method: 'cli'}))], [['find-sessions', 'disconnect'], ['find-sessions', 'disconnect']]);
  assert.deepEqual([{contextWindow: 200000, inputPrice: 3, outputPrice: 15}, {contextWindow: 128000}, {inputPrice: 1, outputPrice: 2}, {}].map(estimateOf), ['200,000-token context window, 3 in and 15 out per million tokens, both estimated', '128,000-token context window, estimated', '1 in and 2 out per million tokens, estimated', undefined]);
});

test('a provider’s row says how it is connected, its CLI’s version and its estimated models on one line', () => {
  assert.deepEqual(providerFacts(provider({id: 'claude-code', method: 'cli', type: 'subscription'}), '2.1.323'), ['On this Mac', 'Version 2.1.323']);
  assert.deepEqual(providerFacts(provider({verification: 'verified', estimated: [{name: 'Sam 3.1', contextWindow: 128000}]})), ['API key verified', 'Estimated numbers for Sam 3.1']);
  assert.deepEqual(providerFacts(provider({estimated: [{name: 'a'}, {name: 'b'}, {name: 'c'}]}), null), ['API key', 'Estimated numbers for 3 models']);
});

test('Refresh counts minutes; usage is what is left of each window', () => {
  assert.deepEqual([refreshLabel(undefined, 0), refreshLabel(1_000, 30_000), refreshLabel(0, 5 * 60_000 + 10)], ['Refresh models', 'Refresh models · checked just now', 'Refresh models · checked 5 min ago']);
  const usage = {fiveHour: {usedPercent: 12.4}, weekly: {usedPercent: 130}, monthly: {}};
  assert.deepEqual([usageLines(usage), usageSummary(usage), usageSummary({fiveHour: {usedPercent: 40}}), usageSummary(undefined)], [[{label: 'Five-hour', text: '88% left'}, {label: 'Weekly', text: '0% left'}, {label: 'Monthly', text: 'Not available'}], '0% left', '60% left', undefined]);
});

test('a gateway’s models: the vendor headings, the order chosen, and the last one stays', () => {
  assert.deepEqual(['anthropic/claude', 'xai/grok', 'workers-ai/meta/llama', 'groq/openai/whisper', 'fireworks/x', 'plain-model'].map(vendorOf), ['Anthropic', 'XAI', 'Workers AI / Meta', 'Groq / Openai', 'Fireworks', 'Other']);
  assert.deepEqual([toggledModel(['a', 'b'], 'c'), toggledModel(['a', 'b'], 'a'), toggledModel(['a'], 'a')], [{next: ['a', 'b', 'c']}, {next: ['b']}, {refusal: 'Keep at least one model. Disconnect the provider to turn it off.'}]);
});

test('a saved model that no longer exists shows as a current one, without a write', () => {
  // As the daemon replies: one flat list, each provider's newest first.
  const available: Available[] = [
    {provider: 'aux', id: 'claude-sonnet-5', name: 'Sonnet 5'},
    {provider: 'aux', id: 'gpt-6-luna', name: 'Luna'},
    {provider: 'openai', id: 'gpt-6.1-sol', name: 'Sol'},
    {provider: 'openai', id: 'gpt-6-luna', name: 'Luna'},
  ];
  const saved = {provider: 'aux', modelId: 'claude-sonnet-5', thinkingLevel: 'high', fastMode: false};
  assert.equal(shownChoice(saved, available), saved);
  assert.deepEqual(shownChoice({...saved, modelId: 'claude-sonnet-4-6'}, available), saved);
  assert.deepEqual(shownChoice({...saved, provider: 'openai', modelId: 'gpt-5'}, available)?.modelId, 'gpt-6.1-sol', 'the newest of the same family');
  assert.deepEqual(shownChoice({...saved, provider: 'gone', modelId: 'x-1'}, available), {provider: 'openai', modelId: 'gpt-6.1-sol', thinkingLevel: 'high', fastMode: false});
  assert.equal(shownChoice(undefined, []), undefined);
  assert.deepEqual(modelOptions([...available, {provider: 'openai', id: 'eyes', name: 'Eyes', supportsVision: true}], true), [{value: 'openai/eyes', label: 'Eyes · OpenAI', model: {name: 'Eyes', provider: 'openai', providerName: 'OpenAI'}}]);
});

test('the limit field reads percentages and tokens; each change is the whole setting', () => {
  assert.deepEqual(['85', ' 72.6% ', '', 'lots'].map(typedPercent), [85, 73, undefined, undefined]);
  assert.deepEqual(['120000', '120k', '1.5m', '1,200_000', '0', '12 parsecs', ''].map(typedTokens), [120_000, 120_000, 1_500_000, 1_200_000, undefined, undefined, undefined]);
  const compaction = {enabled: true, reserveTokens: 16384, thresholdPercent: 85, modelThresholdTokens: {'aux/a': 100}};
  assert.deepEqual([withPercent(compaction, 70), withModelLimit(compaction, 'aux/b', 5), withModelLimit(compaction, 'aux/a', undefined), seededLimit(200_000, compaction), seededLimit(200_000, {})], [{...compaction, thresholdPercent: 70}, {...compaction, modelThresholdTokens: {'aux/a': 100, 'aux/b': 5}}, {...compaction, modelThresholdTokens: {}}, 170_000, 170_000]);
});

test('a model field keeps the saved fields it does not know, and its thinking and speed', () => {
  assert.deepEqual(withChoice({provider: 'aux', modelId: 'old', thinkingLevel: 'high', fastMode: true, routedBy: 'user'} as never, 'openai/gpt-6.1-sol'), {provider: 'openai', modelId: 'gpt-6.1-sol', thinkingLevel: 'high', fastMode: true, routedBy: 'user'});
  assert.deepEqual(withChoice(undefined, 'openai/x'), {provider: 'openai', modelId: 'x', thinkingLevel: 'high', fastMode: false});
});

test('the default model offers its own efforts, the saved one fitted as chats run it, and switching models fits effort cleanly', () => {
  const available = [
    {provider: 'p', id: 'deep', name: 'Deep', availableThinkingLevels: ['off', 'low', 'medium', 'high'], supportsFastMode: false},
    {provider: 'p', id: 'ultra', name: 'Ultra', availableThinkingLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'], supportsFastMode: true},
    {provider: 'p', id: 'plain', name: 'Plain', availableThinkingLevels: ['off'], supportsFastMode: false},
  ] as Available[];
  assert.deepEqual(effortOf({provider: 'p', modelId: 'deep', thinkingLevel: 'low'}, available), {levels: ['off', 'low', 'medium', 'high'], level: 'low'});
  assert.deepEqual(effortOf({provider: 'p', modelId: 'deep', thinkingLevel: 'xhigh'}, available).level, 'high');
  assert.deepEqual(effortOf({provider: 'p', modelId: 'plain', thinkingLevel: 'low'}, available), {levels: [], level: undefined});
  // Switching between models fits thinkingLevel and fastMode, and switching away from a non-reasoning model doesn't stick at 'off'.
  assert.deepEqual(withChoice({provider: 'p', modelId: 'ultra', thinkingLevel: 'xhigh', fastMode: true}, 'p/deep', available), {provider: 'p', modelId: 'deep', thinkingLevel: 'high', fastMode: false});
  assert.deepEqual(withChoice({provider: 'p', modelId: 'plain', thinkingLevel: 'off', fastMode: false}, 'p/deep', available), {provider: 'p', modelId: 'deep', thinkingLevel: 'high', fastMode: false});
  assert.deepEqual(withChoice({provider: 'p', modelId: 'deep', thinkingLevel: 'off', fastMode: false}, 'p/ultra', available), {provider: 'p', modelId: 'ultra', thinkingLevel: 'high', fastMode: false});
  assert.deepEqual(withChoice({provider: 'p', modelId: 'deep', thinkingLevel: 'low', fastMode: false}, 'p/plain', available), {provider: 'p', modelId: 'plain', thinkingLevel: 'off', fastMode: false});

  // Git writing model defaults unset effort to the model's lowest non-off level (matching quick-completion) and preserves explicit choices.
  assert.deepEqual(writerEffortOf({provider: 'p', modelId: 'deep'}, available), {levels: ['off', 'low', 'medium', 'high'], level: 'low'});
  assert.deepEqual(writerEffortOf({provider: 'p', modelId: 'ultra'}, available), {levels: ['minimal', 'low', 'medium', 'high', 'xhigh'], level: 'minimal'});
  assert.deepEqual(writerEffortOf({provider: 'p', modelId: 'deep', thinkingLevel: 'high'}, available), {levels: ['off', 'low', 'medium', 'high'], level: 'high'});
  assert.deepEqual(writerEffortOf({provider: 'p', modelId: 'plain'}, available), {levels: [], level: undefined});
  assert.deepEqual(withWriterChoice(undefined, 'p/deep', available), {provider: 'p', modelId: 'deep'});
  assert.deepEqual(withWriterChoice({provider: 'p', modelId: 'ultra', thinkingLevel: 'xhigh'}, 'p/deep', available), {provider: 'p', modelId: 'deep', thinkingLevel: 'high'});
  assert.deepEqual(withWriterChoice({provider: 'p', modelId: 'deep', thinkingLevel: 'medium'}, 'p/plain', available), {provider: 'p', modelId: 'plain'});
});

test('the Providers list is the inventory: agent CLIs on this Mac first, then the others by name, named as the page names them', () => {
  const shown = providersOf({subscriptionPlan: 'free', connectedProviders: [{providerId: 'vercel-ai-gateway', type: 'api_key'}, {providerId: 'openai-codex', type: 'cli', state: 'active'}, {providerId: 'claude-code', type: 'cli', state: 'active'}, {providerId: 'mine', type: 'models_json', state: 'active'}]});
  assert.deepEqual(shown.map(each => [each.name, providerDescription(each), providerActions(each)]), [['Claude', 'On this Mac', ['find-sessions', 'disconnect']], ['ChatGPT', 'On this Mac', ['find-sessions', 'disconnect']], ['mine', 'API key', ['edit', 'delete']], ['Vercel AI Gateway', 'API key', ['set-models', 'edit', 'disconnect']]]);
  assert.equal(cliRowsOf({rows: {codex: {providerId: 'openai-codex', version: '0.166.0', compatibility: {status: 'supported'}}}})['openai-codex']?.version, '0.166.0');
});

test('local provider instances show their saved names in settings and model options', () => {
  const shown = providersOf({connectedProviders: [
    {providerId: 'ollama-first', type: 'models_json', state: 'active', name: 'Desk', driver: 'ollama'},
    {providerId: 'ollama-second', type: 'models_json', state: 'active', name: 'Lab', driver: 'ollama'},
  ]});
  assert.deepEqual(shown.map(each => [each.id, each.name, providerDescription(each), each.driver]), [
    ['ollama-first', 'Desk', 'On this Mac', 'ollama'], ['ollama-second', 'Lab', 'On this Mac', 'ollama'],
  ]);
  assert.deepEqual(modelOptions([{provider: 'ollama-first', providerName: 'Desk', id: 'llama', name: 'Llama'}]),
    [{value: 'ollama-first/llama', label: 'Llama · Desk', model: {name: 'Llama', provider: 'ollama-first', providerName: 'Desk'}}]);
  assert.equal(canRefresh(shown[0]!), false);
});

test("the Providers list includes every connected CLI", () => {
  assert.deepEqual(providersOf({connectedProviders: [{providerId: 'droid-cli', type: 'cli'}, {providerId: 'fx-cli', type: 'cli'}]}).map(each => each.id), ['droid-cli', 'fx-cli']);
});

test('a deprecated model stays an option, marked so the menu can say so', () => {
  assert.deepEqual(modelOptions([{provider: 'openai', id: 'gpt-image-2', name: 'GPT Image 2', deprecated: true}, {provider: 'openai', id: 'gpt-image-3', name: 'GPT Image 3'}]).map(option => option.model),
    [{name: 'GPT Image 2', provider: 'openai', providerName: 'OpenAI', deprecated: true}, {name: 'GPT Image 3', provider: 'openai', providerName: 'OpenAI'}]);
});
