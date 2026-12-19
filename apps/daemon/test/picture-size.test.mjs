// Computer Use's pictures at each model's own size (computer-use plan P2): the limits read from a model's id and API, the
// edge a picture of a given shape may be taken at, and the detail OpenAI's Responses API is asked to keep a tool's picture at.
import assert from 'node:assert/strict';
import {test} from 'node:test';

const {pictureLimits, pictureEdge} = await import(new URL('../src/engine/picture-size.ts', import.meta.url).href);
const {toolImageDetailOptions, withToolImageDetail} = await import(new URL('../src/models/image-detail.ts', import.meta.url).href);

test('each model\'s picture limits, by family and version; none where Aux does not know them', () => {
  const large = {maxEdge: 2576, maxPixels: 3_750_656}, small = {maxEdge: 1568, maxPixels: 1_150_000};
  for (const id of ['claude-opus-5-5', 'claude-sonnet-5', 'claude-opus-4-7', 'claude-haiku-5-5', 'claude-fable-5-2', 'anthropic/claude-opus-4-8-20261020']) assert.deepEqual(pictureLimits({id, provider: 'anthropic'}), large, id);
  for (const id of ['claude-sonnet-4-6', 'claude-opus-4-6-20260101', 'claude-haiku-4-5', 'claude-sonnet-4-5']) assert.deepEqual(pictureLimits({id, provider: 'anthropic'}), small, id);
  assert.deepEqual(pictureLimits({id: 'gpt-5.5', api: 'openai-responses'}), {maxEdge: 6000, maxPixels: 10_240_000});
  assert.deepEqual(pictureLimits({id: 'gpt-6.1-sol', api: 'openai-responses'}), {maxEdge: 65_535, maxPixels: 30_720_000});
  assert.deepEqual(pictureLimits({id: 'gpt-5.5', api: 'openai-codex-responses'}), {maxEdge: 2048, maxPixels: 2_560_000}, 'high detail where original is not sent');
  assert.deepEqual(pictureLimits({id: 'openai/gpt-5.2', api: 'openai-completions'}), {maxEdge: 2048, maxPixels: 6_291_456});
  assert.deepEqual(pictureLimits({id: 'gpt-4.1', api: 'openai-responses'}), {maxEdge: 2048, maxShort: 768});
  assert.deepEqual(pictureLimits({id: 'muse-spark-1.3-contributor', provider: 'meta', api: 'openai-responses', inputLimits: {images: {resize: {maxWidth: 2000, maxHeight: 2000}}}}), {maxEdge: 2000});
  assert.deepEqual(pictureLimits({id: 'muse-spark-1.3', provider: 'meta', api: 'openai-responses'}), {maxEdge: 2000});
  assert.deepEqual(pictureLimits({id: 'gemini-3-flash-preview'}), {maxEdge: 2048, maxPixels: 2048 * 2048});
  assert.deepEqual(pictureLimits({id: 'muse-ember', provider: 'muse-cli', api: 'aux-provider-cli'}), {maxEdge: 2000});
  assert.deepEqual(pictureLimits({id: 'claude-opus-5-5', provider: 'claude-code', api: 'aux-provider-cli'}), large);
  assert.deepEqual(pictureLimits({id: 'gpt-5.5', provider: 'codex', api: 'aux-provider-cli'}), {maxEdge: 2048, maxPixels: 2_560_000});
  assert.deepEqual(pictureLimits({id: 'custom-cli-model', provider: 'other-cli', api: 'aux-provider-cli'}), small);
  for (const model of [{id: 'claude-3-5-sonnet-20241022'}, {id: 'gpt-oss-120b'}, undefined]) assert.equal(pictureLimits(model), undefined, JSON.stringify(model));
});

test('the longest edge a picture of a shape reaches the model at unscaled', () => {
  // Sonnet 4.6: a 16:10 window fits 1.15 MP at 1356 × 847, under its 1568 px edge.
  assert.equal(pictureEdge({maxEdge: 1568, maxPixels: 1_150_000}, 1600, 1000), 1356);
  // A tall, narrow region reaches the edge limit first.
  assert.equal(pictureEdge({maxEdge: 1568, maxPixels: 1_150_000}, 200, 2000), 1568);
  // Legacy OpenAI tiles: the short side ends at 768.
  assert.equal(pictureEdge({maxEdge: 2048, maxShort: 768}, 1600, 1000), 1228);
  assert.equal(pictureEdge({maxEdge: 2576, maxPixels: 3_750_656}, 1440, 900), 2449);
  assert.equal(pictureEdge({maxEdge: 2576, maxPixels: 3_750_656}, 0, 0), 1936, 'an unknown shape counts as square');
});

test('a tool\'s picture keeps its full size on OpenAI\'s Responses API: original where documented, high elsewhere; attachments untouched', async () => {
  const payload = () => ({input: [
    {role: 'user', content: [{type: 'input_image', detail: 'auto', image_url: 'data:image/png;base64,AA'}]},
    {type: 'function_call_output', call_id: 'c1', output: [{type: 'input_text', text: 'look'}, {type: 'input_image', detail: 'auto', image_url: 'data:image/png;base64,BB'}]},
    {type: 'function_call_output', call_id: 'c2', output: 'text only'},
  ]});
  const seen = async (model, given = {}) => (await toolImageDetailOptions({input: ['text', 'image'], ...model}, given).onPayload?.(payload(), model)) ?? null;
  const original = await seen({id: 'gpt-5.5', api: 'openai-responses'});
  assert.equal(original.input[0].content[0].detail, 'auto', 'the user\'s attachment keeps pi-ai\'s choice');
  assert.equal(original.input[1].output[1].detail, 'original');
  assert.equal((await seen({id: 'gpt-5.5', api: 'openai-codex-responses'})).input[1].output[1].detail, 'high');
  assert.equal((await seen({id: 'gpt-5.2', api: 'openai-responses'})).input[1].output[1].detail, 'high');
  assert.equal((await seen({id: 'muse-spark-1.3-contributor', provider: 'meta', api: 'openai-responses'})).input[1].output[1].detail, 'high');
  // Any hook the caller gave runs first; other APIs and text-only models are left alone.
  const chained = await seen({id: 'gpt-5.5', api: 'openai-responses'}, {onPayload: body => ({...body, extra: true})});
  assert.deepEqual([chained.extra, chained.input[1].output[1].detail], [true, 'original']);
  const options = {};
  assert.equal(toolImageDetailOptions({id: 'claude-opus-5-5', api: 'anthropic-messages', input: ['text', 'image']}, options), options);
  assert.equal(toolImageDetailOptions({id: 'gpt-5.5', api: 'openai-responses', input: ['text']}, options), options);
  assert.equal(withToolImageDetail('not a payload', 'high'), 'not a payload');
});
