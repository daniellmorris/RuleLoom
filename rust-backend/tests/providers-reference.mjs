import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dump } from 'js-yaml';
const contract = JSON.parse(await readFile(new URL('./expected/ai-s3.json', import.meta.url), 'utf8'));

const toolCall = {
  id: 'call_fixture',
  type: 'function',
  function: { name: 'lookup_status', arguments: '{"service":"checkout"}' },
};
const toolMessage = { role: 'assistant', content: null, tool_calls: [toolCall] };
const toolResult = { role: 'tool', tool_call_id: toolCall.id, content: '{"status":"healthy"}' };

const requests = [];
const server = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf-8');
    if (req.url === '/v1/chat/completions' || req.url === '/v1/embeddings') {
      const input = JSON.parse(body);
      requests.push({ method: req.method, path: req.url, body: input, fakeToken: req.headers.authorization === 'Bearer local-fixture-key' });
      res.setHeader('content-type', 'application/json');
      if (input.tools && input.messages.length === 1) {
        res.end(JSON.stringify({
          id: 'mock-tool-call', model: input.model,
          choices: [{ message: toolMessage, finish_reason: 'tool_calls' }],
        }));
        return;
      }
      if (input.messages?.at(-1)?.role === 'tool') {
        assert.deepEqual(input.messages.slice(1), [toolMessage, toolResult]);
      }
      res.end(JSON.stringify(req.url.endsWith('/embeddings')
        ? { data: [{ index: 0, embedding: input.encoding_format === 'base64' ? 'AAAAPwAAgD4=' : [0.5, 0.25] }], model: input.model, usage: { total_tokens: 3 } }
        : { id: 'mock-chat', model: input.model, choices: [{ message: { content: '{"ok":true}' } }], usage: { total_tokens: 4 } }));
    } else if (req.method === 'PUT' && req.url.split('?')[0] === '/test-bucket/demo.txt') {
      requests.push({ method: req.method, path: req.url.split('?')[0], body, contentType: req.headers['content-type'] });
      res.setHeader('etag', '"local-etag"');
      res.end();
    } else {
      res.writeHead(404);
      res.end();
    }
  } catch {
    res.writeHead(400);
    res.end();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
const directory = await mkdtemp(join(tmpdir(), 'ruleloom-providers-'));
const exec = promisify(execFile);
process.env.OPENAI_BASE_URL = `${origin}/v1`;

const s3 = { region: 'us-east-1', endpoint: origin, accessKeyId: 'fixture-access-id', secretAccessKey: 'local-fixture-key', bucket: 'test-bucket', key: 'demo.txt' };
const mockSteps = [
  { closure: 'ai.generate', assign: 'ai.generated', parameters: { provider: 'mock', prompt: 'Summarize: ${state.request.body.message}' } },
  { closure: 'ai.extract', assign: 'ai.ticket', parameters: {
    provider: 'mock',
    input: '${state.request.body.message}',
    schema: { type: 'object', properties: { priority: { type: 'string', enum: ['low', 'medium', 'high'] }, summary: { type: 'string' } }, required: ['priority', 'summary'] },
  } },
  { closure: 'ai.classify', assign: 'ai.category', parameters: { provider: 'mock', input: '${state.request.body.message}', labels: ['billing', 'bug', 'sales'] } },
  { closure: 'ai.embed', assign: 'ai.embedding', parameters: { provider: 'mock', input: '${state.request.body.message}' } },
];
const apiKey = 'local-fixture-key';
const liveSteps = [
  { closure: 'openai.chatCompletion', assign: 'raw', parameters: { apiKey, model: 'fixture-model', messages: [{ role: 'user', content: 'hello' }], temperature: 0 } },
  { closure: 'ai.generate', assign: 'generated', parameters: { apiKey, provider: 'openai', model: 'fixture-model', prompt: 'hello JSON', responseFormat: 'json', maxOutputTokens: 10 } },
  { closure: 'ai.embed', assign: 'embed', parameters: { apiKey, provider: 'openai', model: 'fixture-embedding', input: 'hello' } },
];
const tools = [{
  type: 'function',
  function: {
    name: 'lookup_status',
    parameters: { type: 'object', properties: { service: { type: 'string' } }, required: ['service'] },
  },
}];
const toolOptions = {
  tools,
  tool_choice: { type: 'function', function: { name: 'lookup_status' } },
  parallel_tool_calls: false,
};
const messages = [{ role: 'user', content: 'Check checkout status.' }];
const toolSteps = ['openai.chatCompletion', 'ai.generate'].flatMap((closure, index) => {
  const assign = `toolRequest${index}`;
  const provider = closure === 'ai.generate' ? { provider: 'openai' } : {};
  const messagePath = closure === 'ai.generate' ? 'raw.choices' : 'choices';
  return [
    {
      closure, assign, parameters: {
        apiKey, model: 'fixture-model', messages, ...provider,
        ...(closure === 'ai.generate' ? { providerOptions: toolOptions } : toolOptions),
      },
    },
    {
      closure, assign: `toolResponse${index}`, parameters: {
        apiKey, model: 'fixture-model', ...provider,
        messages: [...messages, `\${state.${assign}.${messagePath}[0].message}`, toolResult],
      },
    },
  ];
});
const storageSteps = [
  { closure: 's3.putObject', assign: 'put', parameters: { ...s3, contentType: 'text/plain', body: 'demo' } },
  { closure: 's3.getPresignedUrl', assign: 'signed', parameters: { ...s3, expiresIn: 90 } },
];

function storageState(state) {
  const url = new URL(state.signed.url);
  const params = url.searchParams;
  return {
    put: { status: state.put.$metadata.httpStatusCode, etag: state.put.ETag },
    signed: { path: url.pathname, expiresIn: state.signed.expiresIn,
      algorithm: params.get('X-Amz-Algorithm'), validSignature: /^[a-f0-9]{64}$/.test(params.get('X-Amz-Signature') ?? '') },
  };
}

try {
  const config = join(directory, 'config.yaml');
  const plugins = ['ai', 'openai', 's3'].map((name) => ({
    source: 'file', path: fileURLToPath(new URL(`../../plugins/rule-loom-plugin-${name}`, import.meta.url)),
  }));
  await writeFile(config, dump({ version: 1, plugins, flows: [
    { name: 'mock', steps: mockSteps }, { name: 'providers', steps: liveSteps }, { name: 'storage', steps: storageSteps }, { name: 'tools', steps: toolSteps },
  ] }));
  const input = { request: { body: { message: 'checkout failed' } } };
  for (const flow of ['mock', 'providers', 'storage', 'tools']) {
    const { stdout } = await exec(process.argv[2], ['run', config, flow, JSON.stringify(input)]);
    const rust = JSON.parse(stdout);
    const actualRequests = requests.splice(0);
    const response = flow === 'storage' ? storageState(rust.state) : rust;
    assert.deepEqual(response, contract[flow].response, `${flow} response`);
    assert.deepEqual(actualRequests, contract[flow].requests, `${flow} requests`);
  }
} finally {
  server.close();
  await rm(directory, { recursive: true, force: true });
}
