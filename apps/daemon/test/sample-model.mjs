// Reserved .invalid URL. An individual test can override the response stream.
const baseUrl = 'http://fixture.invalid/v1';
const id = 'fixture-model';
export const SESSION_MODEL = {provider: 'fixture', modelId: id};
export const SESSION_MODELS_JSON = {providers: {
  fixture: {name: 'Example', baseUrl, api: 'openai-completions', apiKey: 'example',
    models: [{id, name: 'Example model', reasoning: false, input: ['text', 'image'], contextWindow: 128000, maxTokens: 8192}]},
}};

export function modelServiceStandIn(url, options) {
  if (String(url) !== baseUrl + '/chat/completions') return null;
  const content = JSON.parse(options.body).messages.findLast(message => message.role === 'user')?.content;
  const prompt = typeof content === 'string' ? content : content?.map(part => part.text).join('') ?? '';
  const event = (delta, finish_reason) => 'data: ' + JSON.stringify({
    id: 'answer', model: id, object: 'chat.completion.chunk', created: 1, choices: [{index: 0, delta, finish_reason}],
  }) + '\n\n';
  return new Response(event({role: 'assistant', content: 'Noted: ' + prompt}, null) + event({}, 'stop') + 'data: [DONE]\n\n',
    {headers: {'Content-Type': 'text/event-stream'}});
}
