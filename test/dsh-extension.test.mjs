/**
 * Offline tests for the DeepSeek Harness Gemini App plugin.
 *
 * Every case drives the plugin's own modules against a synthetic native frame
 * stream, so the suite proves the Harness-side translation (catalog, prompt
 * projection, chunk protocol, failure codes) without network access.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { MODEL_SPECS } from '../src/openai-contract.mjs';
import { createToolCodec } from '../extensions/dsh/tool-codec.js';
import { buildNativeBody, nativeThinkingLevel } from '../extensions/dsh/transcript.js';
import { streamNativeTurn } from '../extensions/dsh/stream.js';
import { CODES, GeminiAppError, toGeminiAppError } from '../extensions/dsh/errors.js';
import { createGeminiAppAdapter, filterModelsForTier, oauthRecordKey, resolvedModel } from '../extensions/dsh/provider.js';
import { formatQuotaDisplay, readQuotaReport } from '../extensions/dsh/quota.js';
import { GeminiLoginManager, grantIsFresh, resolveOAuthConfig } from '../extensions/dsh/auth.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const DSH_DIR = path.join(ROOT, 'extensions/dsh');

/**
 * Build one synthetic `ProcessQuery` frame carrying model text.
 * @param text - the assistant text the frame reports.
 * @param options - mode, thinking level, and completion evidence.
 * @returns the length-delimited frame.
 */
function buildFrame(text, { mode = 1, complete = true, thinking = 2, responseId = 'resp-dsh-1' } = {}) {
  const attribution = mode === 1
    ? 'Used 4 Hydrogen High model'
    : mode === 8
      ? 'Used 4 Carbon High model'
      : 'Used 4 Neon High model';
  const modelFields = Buffer.concat([
    ...(responseId ? [m(1, Buffer.from(responseId))] : []),
    ...(text === null ? [] : [m(2, m(1, Buffer.from(text)))]),
  ]);
  return m(1003, m(1, Buffer.concat([
    ...(modelFields.length > 0 ? [m(1, modelFields)] : []),
    v(41, mode),
    v(42, thinking),
    v(9, Number(Boolean(complete))),
    m(30, Buffer.from(attribution)),
  ])));
}

/**
 * A native turn whose event stream the transport would have produced.
 * @param frames - frame buffers to publish.
 * @param options - terminal HTTP and gRPC status.
 * @returns the turn handle `openDirectTurn` returns.
 */
function fakeTurn(frames, { httpStatus = 200, grpcStatus = 0 } = {}) {
  return {
    events: (async function* emit() {
      for (const frame of frames) yield { type: 'frame', bytes: frame };
      yield { type: 'end', httpStatus, grpcStatus };
    })(),
    cancel() {},
  };
}

/**
 * Collect one chunk iterable.
 * @param iterable - the stream to drain.
 * @returns every chunk, in order.
 */
async function collect(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

/**
 * Run one Harness request against a synthetic native turn.
 * @param options - the Harness request fields to override.
 * @param frames - the frames the fake transport publishes.
 * @returns the chunks and the prompt the adapter built.
 */
async function runTurn(options, frames) {
  const seen = [];
  const chunks = await collect(streamNativeTurn(
    {
      provider: 'gemini-app',
      model: 'gemini-hydrogen',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello there' }] }],
      ...options,
    },
    {
      resolveAccessToken: async () => 'fixture-token',
      buildBody: async (request) => {
        const body = await buildNativeBody(request, {});
        seen.push(body.payload);
        return body;
      },
      openTurn: () => fakeTurn(frames),
    },
  ));
  return { chunks, prompts: seen };
}

test('bundle manifest declares a Host bundle with locale, icon, and DSH engine range', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(DSH_DIR, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'dsh-gemini-app');
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
  assert.match(manifest.engines.dsh, /^\^0\.3\.0-rc\.2$/);
  assert.ok(manifest.files.includes('cordis.patch.yml'));
  assert.ok(manifest.files.includes('locale'));
  assert.equal(manifest.exports['./icon'], './icon.svg');
  const patch = fs.readFileSync(path.join(DSH_DIR, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /id: gemini-app/);
  assert.match(patch, /name: dsh-gemini-app/);
  for (const locale of ['en', 'zh']) {
    const copy = JSON.parse(fs.readFileSync(path.join(DSH_DIR, 'locale', `${locale}.json`), 'utf8'));
    assert.ok(copy.meta.title.length > 0, `${locale} title`);
    assert.ok(copy.meta.description.length > 0, `${locale} description`);
  }
  const icon = fs.readFileSync(path.join(DSH_DIR, 'icon.svg'), 'utf8');
  assert.match(icon, /^<svg[\s\S]*viewBox="0 0 36 36"[\s\S]*<\/svg>\s*$/);
  assert.ok(!/<script|<foreignObject|onload=/.test(icon), 'icon stays self-contained');
});

test('every plugin module parses as an ECMAScript module', () => {
  for (const file of fs.readdirSync(DSH_DIR).filter((entry) => entry.endsWith('.js'))) {
    const source = fs.readFileSync(path.join(DSH_DIR, file), 'utf8');
    assert.ok(source.length > 0, `${file} is not empty`);
    assert.ok(!/require\(/.test(source), `${file} must stay ESM`);
  }
});

test('model catalog covers every shared model spec and honors subscription tiers', () => {
  const ids = Object.keys(MODEL_SPECS);
  assert.deepEqual(filterModelsForTier(ids, undefined), ids);
  assert.deepEqual(filterModelsForTier(ids, 'free'), ['gemini-auto']);
  assert.deepEqual(filterModelsForTier(ids, 'plus'), ['gemini-hydrogen', 'gemini-flash-lite', 'gemini-auto']);
  assert.deepEqual(filterModelsForTier(ids, 'pro'), ids);

  const neon = resolvedModel('gemini-neon', 'pro');
  assert.equal(neon.provider, 'gemini-app');
  assert.equal(neon.context.contextWindow, MODEL_SPECS['gemini-neon'].contextWindow);
  assert.deepEqual(neon.inputModalities, ['text', 'image']);
  assert.equal(neon.reasoning.defaultEffort, 'medium');
  assert.deepEqual(neon.reasoning.efforts.map((effort) => effort.id), ['off', 'low', 'medium', 'high']);

  const auto = resolvedModel('gemini-auto', 'free');
  assert.equal(auto.reasoning, undefined);

  assert.throws(() => resolvedModel('gemini-neon', 'free'), (error) => {
    assert.ok(error instanceof GeminiAppError);
    assert.equal(error.code, CODES.MODEL_UNSUPPORTED);
    return true;
  });
  assert.throws(() => resolvedModel('gpt-4o', 'pro'), (error) => error.code === CODES.MODEL_UNSUPPORTED);
});

test('the credential record address is the plugin scope plus its account id', () => {
  assert.equal(oauthRecordKey(), 'gemini-app/oauth');
});

test('prompt projection flattens history, encodes tool names, and keeps roles', async () => {
  const { payload, codec } = await buildNativeBody({
    provider: 'gemini-app',
    model: 'gemini-hydrogen',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'You are terse.' }] },
      { role: 'user', content: [{ type: 'text', text: 'Read the file' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'call_1', name: 'mcp.files.read', arguments: '{"path":"a.txt"}' }],
      },
      { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'file body' }] },
    ],
    tools: [{ name: 'mcp.files.read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    reasoningEffort: 'low',
  }, {});

  assert.equal(payload.model, 'gemini-hydrogen');
  assert.equal(payload.thinking_level, 1);
  assert.equal(payload.messages[0].role, 'system');
  assert.equal(payload.messages[0].content, 'You are terse.');
  assert.equal(payload.messages[1].role, 'user');

  const encoded = payload.tools[0].function.name;
  assert.match(encoded, /^[A-Za-z0-9_-]{1,64}$/);
  assert.equal(codec.decodeToolName(encoded), 'mcp.files.read');

  const assistant = payload.messages.find((message) => message.role === 'assistant');
  assert.equal(assistant.tool_calls[0].function.name, encoded);
  const tool = payload.messages.find((message) => message.role === 'tool');
  assert.equal(tool.tool_call_id, assistant.tool_calls[0].id);
  assert.equal(tool.content, 'file body');
});

test('prompt projection answers an orphaned tool result with a synthetic call', async () => {
  const { payload } = await buildNativeBody({
    provider: 'gemini-app',
    model: 'gemini-hydrogen',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      { role: 'tool', toolCallId: 'call_missing', content: [{ type: 'text', text: 'orphan' }] },
    ],
  }, {});
  const roles = payload.messages.map((message) => message.role);
  assert.deepEqual(roles, ['user', 'assistant', 'tool']);
  assert.equal(payload.messages[1].tool_calls[0].id, payload.messages[2].tool_call_id);
});

test('prompt projection degrades images it cannot resolve instead of failing the turn', async () => {
  const { payload } = await buildNativeBody({
    provider: 'gemini-app',
    model: 'gemini-hydrogen',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', attachment: { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 10, width: 4, height: 4 } },
      ],
    }],
  }, {});
  const content = payload.messages.at(-1).content;
  assert.equal(typeof content, 'string');
  assert.match(content, /Image omitted/);
});

test('reasoning effort maps onto native thinking levels', () => {
  assert.equal(nativeThinkingLevel(undefined), 2);
  assert.equal(nativeThinkingLevel('off'), 0);
  assert.equal(nativeThinkingLevel('low'), 1);
  assert.equal(nativeThinkingLevel('medium'), 2);
  assert.equal(nativeThinkingLevel('high'), 2);
});

test('stream publishes block-start, deltas, block-end, usage, and a stop finish', async () => {
  const { chunks } = await runTurn({}, [buildFrame('Hello from Gemini.')]);
  const types = chunks.map((chunk) => chunk.type);
  assert.equal(types[0], 'block-start');
  assert.ok(types.includes('text-delta'));
  const end = chunks.findIndex((chunk) => chunk.type === 'block-end');
  assert.ok(end > 0);
  const assembled = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('');
  assert.equal(assembled, 'Hello from Gemini.');
  const usage = chunks.find((chunk) => chunk.type === 'usage');
  assert.ok(usage.usage.inputTokens > 0);
  assert.ok(usage.usage.outputTokens > 0);
  const finish = chunks.at(-1);
  assert.equal(finish.type, 'finish');
  assert.deepEqual(finish.reason, { kind: 'stop' });
});

test('stream reports a tool call as a complete block and finishes with tool-calls', async () => {
  const fence = '```tool_call\n' + JSON.stringify({ name: 'read_file', arguments: { path: 'README.md' } }) + '\n```';
  const { chunks } = await runTurn(
    { tools: [{ name: 'read_file', description: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } } } }] },
    [buildFrame('Reading now.\n' + fence)],
  );
  const start = chunks.find((chunk) => chunk.type === 'block-start' && chunk.blockType === 'tool-call');
  assert.ok(start, 'tool-call block opens');
  const delta = chunks.find((chunk) => chunk.type === 'tool-call-delta');
  assert.equal(delta.name, 'read_file');
  assert.deepEqual(JSON.parse(delta.argumentsDelta), { path: 'README.md' });
  const end = chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call');
  assert.equal(end.block.name, 'read_file');
  assert.deepEqual(chunks.at(-1).reason, { kind: 'tool-calls' });
});

test('stream keeps UTF-8 intact and withholds short prefixes until it has enough text', async () => {
  const long = 'é'.repeat(1400) + ' done';
  const { chunks } = await runTurn({}, [buildFrame(long)]);
  const assembled = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('');
  assert.equal(assembled, long);
  assert.ok(assembled.isWellFormed());
});

test('stream turns an upstream failure into a terminal error finish chunk', async () => {
  const chunks = await collect(streamNativeTurn(
    {
      provider: 'gemini-app',
      model: 'gemini-hydrogen',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    },
    {
      resolveAccessToken: async () => 'fixture-token',
      buildBody: async (request) => buildNativeBody(request, {}),
      openTurn: () => {
        throw Object.assign(new Error('boom'), { code: 'NATIVE_PERMISSION_OR_AUTH', status: 403 });
      },
    },
  ));
  const finish = chunks.at(-1);
  assert.equal(finish.type, 'finish');
  assert.equal(finish.reason.kind, 'error');
  assert.equal(finish.reason.failure.code, CODES.AUTH);
  assert.match(finish.reason.failure.message, /gemini-login/);
});

test('stream reports a missing credential as an auth failure, not a crash', async () => {
  const chunks = await collect(streamNativeTurn(
    {
      provider: 'gemini-app',
      model: 'gemini-hydrogen',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    },
    {
      resolveAccessToken: async () => undefined,
      buildBody: async (request) => buildNativeBody(request, {}),
      openTurn: () => fakeTurn([buildFrame('never')]),
    },
  ));
  const finish = chunks.at(-1);
  assert.equal(finish.reason.kind, 'error');
  assert.equal(finish.reason.failure.code, CODES.AUTH);
});

test('failure translation covers quota, context, refusal, and tool protocol codes', () => {
  const quota = toGeminiAppError(Object.assign(new Error('quota'), { code: 'NATIVE_QUOTA_EXHAUSTED', status: 429 }));
  assert.equal(quota.code, CODES.QUOTA);
  assert.equal(quota.failure.status, 429);

  const overflow = toGeminiAppError(Object.assign(new Error('too big'), { code: 'PROMPT_TOO_LARGE', status: 413 }));
  assert.equal(overflow.code, CODES.CONTEXT_WINDOW_EXCEEDED);

  const refused = toGeminiAppError(Object.assign(new Error('no'), { code: 'NATIVE_RESPONSE_REFUSED', status: 422 }));
  assert.equal(refused.code, CODES.CONTENT_REFUSED);

  const tool = toGeminiAppError(Object.assign(new Error('bad call'), { code: 'INVALID_TOOL_JSON', status: 502 }));
  assert.equal(tool.code, CODES.INVALID_TOOL_ARGUMENTS);

  const verification = toGeminiAppError(Object.assign(new Error('short'), { code: 'INCOMPLETE_NATIVE_RESPONSE', status: 502 }));
  assert.equal(verification.code, CODES.MALFORMED_RESPONSE);

  const aborted = toGeminiAppError(new Error('stop'), { signal: { aborted: true } });
  assert.equal(aborted.code, CODES.ABORTED);

  const already = new GeminiAppError('mine', CODES.SERVER);
  assert.equal(toGeminiAppError(already), already);
  assert.equal(already.failure.code, already.code);
});

test('tool codec round-trips names and ids and keeps them wire-safe', () => {
  const codec = createToolCodec();
  const longName = 'mcp.tools.deeply_nested_filesystem_reader_with_very_long_name_exceeding_64';
  const encoded = codec.encodeToolName(longName);
  assert.match(encoded, /^[A-Za-z0-9_-]{1,64}$/);
  assert.equal(codec.decodeToolName(encoded), longName);
  assert.equal(codec.encodeToolName('plain_name'), 'plain_name');

  const first = codec.encodeAssistantToolCallId('call_dup');
  const second = codec.encodeAssistantToolCallId('call_dup');
  assert.notEqual(first, second);
  assert.equal(codec.decodeToolCallId(first), 'call_dup');
  assert.equal(codec.encodeToolResultCallId('call_dup'), first);
  assert.equal(codec.encodeToolResultCallId('call_dup'), second);
});

test('quota report renders tier, remaining percentages, and reset times', () => {
  const text = formatQuotaDisplay(
    { usageRows: [{ label: 'Pro', providerPercent: 40, providerTimestamp: '2026-12-17T00:00:00.000Z' }] },
    { tier: 'pro' },
  );
  assert.match(text, /Gemini subscription: AI Pro/);
  assert.match(text, /Pro: 60% remaining \(40% used\)/);
  assert.match(text, /resets: 2026-12-17/);

  const free = formatQuotaDisplay({ usageRows: [] }, { tier: 'free' });
  assert.match(free, /gemini-auto/);
  assert.match(free, /No active quota limits/);

  const empty = formatQuotaDisplay({ usageRows: [] }, null);
  assert.equal(empty, 'No active quota limits are reported for this account.');
});

test('quota command tolerates a subscription read failure', async () => {
  const text = await readQuotaReport('fixture-token', {
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    fetchGoogleSubscription: async () => {
      throw new Error('offline');
    },
    decodeUsageInfo: () => ({ usageRows: [{ label: 'Pro', providerPercent: 10, providerTimestamp: null }] }),
    decodeSubscription: () => ({ tier: 'pro' }),
  });
  assert.match(text, /90% remaining/);
});

test('grant freshness accounts for the refresh margin', () => {
  assert.equal(grantIsFresh({ access: 'a', expires: Date.now() + 10 * 60_000 }), true);
  assert.equal(grantIsFresh({ access: 'a', expires: Date.now() + 30_000 }), false);
  assert.equal(grantIsFresh({ access: '', expires: Date.now() + 10 * 60_000 }), false);
  assert.equal(grantIsFresh(undefined), false);
});

test('OAuth configuration prefers an explicit environment client', () => {
  const configured = resolveOAuthConfig({
    defaultProfile: { clientId: '12345-default.apps.googleusercontent.com', clientSecret: 'x', scopes: ['s'] },
    env: { GEMINI_OAUTH_CLIENT_ID: '99999-env.apps.googleusercontent.com', GEMINI_OAUTH_CLIENT_SECRET: 'secret' },
  });
  assert.equal(configured.clientId, '99999-env.apps.googleusercontent.com');
  assert.equal(configured.clientSecret, 'secret');
  assert.deepEqual(configured.scopes, ['https://www.googleapis.com/auth/flexible-api']);
  assert.equal(configured.nativeLoopback, true);
  assert.throws(() => resolveOAuthConfig({ defaultProfile: {}, env: {} }), /OAuth client ID/);
});

test('sign-in manager rejects a pasted URL when no attempt is running', async () => {
  const manager = new GeminiLoginManager();
  assert.equal(manager.inFlight, false);
  await assert.rejects(() => manager.complete('http://localhost:1/?code=x'), /No Gemini sign-in is in progress/);
});

test('the adapter satisfies every method the Host calls on a route', async () => {
  const stored = new Map();
  const credentials = {
    async readRecord(key) { return stored.get(key); },
    async modifyRecord(key, mutate) {
      const next = await mutate(stored.get(key));
      if (next !== undefined) stored.set(key, next);
      return next;
    },
    async deleteRecord(key) { stored.delete(key); },
  };
  const ctx = {
    get(service) { return service === 'credentials' ? credentials : undefined; },
    emit() {},
  };
  const adapter = createGeminiAppAdapter({
    ctx,
    login: { async refresh() { throw new Error('no refresh in this case'); } },
  });

  // The Host validates a route at registration with exactly these two calls.
  assert.deepEqual(adapter.providerInfo('gemini-app'), { id: 'gemini-app', name: 'Google Gemini App' });
  const policy = adapter.providerRetryPolicy('gemini-app');
  assert.equal(policy.mode, 'normal');
  assert.ok(policy.retryableCodes.includes('TIMEOUT'));
  assert.equal(adapter.imageRequestPricing('gemini-app', 'gemini-neon'), undefined);
  assert.deepEqual(
    adapter.imageRequestTarget('gemini-app', 'gemini-neon', { width: 10, height: 20, bytes: 30 }),
    { width: 10, height: 20, maxImageBytes: 30, imageTargetBytes: 30 },
  );

  // Without a stored grant the catalog is the full set and the call refuses to start.
  const listed = await adapter.listModels('gemini-app');
  assert.deepEqual(listed.map((entry) => entry.id), Object.keys(MODEL_SPECS));
  for (const entry of listed) {
    assert.equal(entry.provider, 'gemini-app');
    assert.deepEqual(entry.inputModalities, ['text', 'image']);
  }

  const resolved = await adapter.resolveModel('gemini-app', 'gemini-neon');
  assert.equal(resolved.id, 'gemini-neon');
  assert.equal(resolved.context.contextWindow, 512000);

  const prepared = await adapter.prepareCall('gemini-app', 'gemini-hydrogen');
  assert.equal(prepared.model.id, 'gemini-hydrogen');
  const chunks = [];
  for await (const chunk of prepared.stream({
    provider: 'gemini-app',
    model: 'gemini-hydrogen',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })) chunks.push(chunk);
  const finish = chunks.at(-1);
  assert.equal(finish.type, 'finish');
  assert.equal(finish.reason.kind, 'error');
  assert.equal(finish.reason.failure.code, CODES.AUTH);
  assert.match(finish.reason.failure.message, /gemini-login/);
});

test('a stored free-tier grant narrows the catalog and hides paid models', async () => {
  const stored = new Map([['gemini-app/oauth', {
    kind: 'grant',
    payload: { type: 'oauth', refresh: 'r', access: 'a', expires: Date.now() + 3_600_000, subscriptionTier: 'free', subscriptionRpc: 'GetUserStatus' },
  }]]);
  const credentials = {
    async readRecord(key) { return stored.get(key); },
    async modifyRecord(key, mutate) {
      const next = await mutate(stored.get(key));
      if (next !== undefined) stored.set(key, next);
      return next;
    },
    async deleteRecord(key) { stored.delete(key); },
  };
  const adapter = createGeminiAppAdapter({
    ctx: { get: (service) => (service === 'credentials' ? credentials : undefined), emit() {} },
    login: { async refresh() { throw new Error('unexpected refresh'); } },
  });
  const listed = await adapter.listModels('gemini-app');
  assert.deepEqual(listed.map((entry) => entry.id), ['gemini-auto']);
  await assert.rejects(() => adapter.resolveModel('gemini-app', 'gemini-neon'), (error) => {
    assert.equal(error.code, CODES.MODEL_UNSUPPORTED);
    assert.match(error.message, /free/);
    return true;
  });
});

/**
 * Drive `apply` against a minimal fake Host context.
 * @param options - credentials service and a sign-in manager stub.
 * @returns the registry of what the plugin registered.
 */
function fakeHost({ credentials, manager }) {
  const registered = { commands: new Map(), flows: [], adapters: [], effects: [] };
  const scope = (services) => ({
    ...services,
    effect(fn) {
      const dispose = fn();
      return typeof dispose === 'function' ? dispose : () => {};
    },
  });
  const tools = new Map();
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    credentials,
    get(name) {
      if (name === 'credentials') return credentials;
      if (name === 'tools') return { register(tool) { tools.set(tool.name, tool); return () => {}; } };
      return undefined;
    },
    emit() {},
    effect(fn) {
      registered.effects.push(fn());
    },
    inject(deps, callback) {
      const services = { effect(fn) { fn(); } };
      for (const dep of deps) {
        if (dep === 'credentials') services.credentials = credentials;
        if (dep === 'tools') {
          services.tools = { register(tool) { tools.set(tool.name, tool); return () => {}; } };
        }
        if (dep === 'commands') {
          services.commands = {
            register(definition) {
              registered.commands.set(definition.name, definition);
              return () => {};
            },
          };
        }
        if (dep === 'authorization') {
          services.authorization = {
            registerFlow(flow) {
              registered.flows.push(flow);
              return () => {};
            },
          };
        }
      }
      callback(scope(services));
    },
  };
  registered.tools = tools;
  ctx.llm = {
    registerAdapter(providers, adapter) {
      registered.adapters.push({ providers, adapter });
      return () => {};
    },
  };
  return { ctx, registered, manager };
}

/**
 * A sign-in manager that never opens a socket.
 * @param options - the attempt URL, a grant to settle with, or a refusal.
 * @returns the manager stub plus its settler.
 */
function stubManager({ url = 'https://accounts.google.com/o/oauth2/auth?client_id=fixture', grant, refuse } = {}) {
  let settle;
  let reject;
  const done = new Promise((resolve, rejectAttempt) => {
    settle = resolve;
    reject = rejectAttempt;
  });
  done.catch(() => {});
  const manager = {
    inFlight: false,
    started: 0,
    completed: [],
    cancelled: false,
    async start() {
      manager.started += 1;
      manager.inFlight = true;
      return { url, done };
    },
    async complete(rawUrl) {
      manager.completed.push(rawUrl);
      if (refuse !== undefined) throw refuse;
      settle(grant);
      manager.inFlight = false;
      return done;
    },
    async refresh() { throw new Error('unexpected refresh'); },
    cancel() { manager.cancelled = true; manager.inFlight = false; },
  };
  return manager;
}

/** A credential service over an in-memory record map. */
function memoryCredentials(seed = new Map()) {
  return {
    store: seed,
    async readRecord(key) { return seed.get(key); },
    async modifyRecord(key, mutate) {
      const next = await mutate(seed.get(key));
      if (next !== undefined) seed.set(key, next);
      return next;
    },
    async deleteRecord(key) { seed.delete(key); },
  };
}

test('the plugin registers the route, the flow, and all three commands', async () => {
  const { mount } = await import('../extensions/dsh/index.js');
  const host = fakeHost({ credentials: memoryCredentials(), manager: stubManager() });
  mount(host.ctx, { login: host.manager });

  assert.deepEqual(host.registered.adapters.map((entry) => entry.providers), [['gemini-app']]);
  assert.equal(host.registered.flows.length, 1);
  assert.equal(host.registered.flows[0].key, 'gemini-app/oauth');
  assert.deepEqual(host.registered.flows[0].methods.map((method) => method.id), ['oauth']);
  assert.deepEqual(
    [...host.registered.commands.keys()],
    ['gemini-import', 'gemini-login', 'gemini-logout', 'gemini-quota'],
  );
  assert.equal(host.registered.commands.get('gemini-login').input.attachments, undefined);
  assert.ok(host.registered.commands.get('gemini-login').input.hint.length > 0);
});

test('a browser sign-in the command already returned still stores its grant', async () => {
  const { mount } = await import('../extensions/dsh/index.js');
  const credentials = memoryCredentials();
  const grant = {
    type: 'oauth', refresh: 'r', access: 'a', expires: Date.now() + 3_600_000,
    subscriptionTier: 'pro', subscriptionRpc: 'GetUserStatus',
  };
  const manager = stubManager({ grant });
  const host = fakeHost({ credentials, manager });
  mount(host.ctx, { login: manager });

  const result = await host.registered.commands.get('gemini-login')
    .handler({ rawInput: '', signal: new AbortController().signal });
  assert.equal(result.kind, 'success');
  assert.match(result.text, /Open this URL/);
  assert.match(result.text, /accounts\.google\.com/);
  // Nothing is stored merely by starting the attempt.
  assert.equal(credentials.store.size, 0);

  // The browser completes it; the command is no longer running, so the plugin
  // must still be the one that stores the grant.
  manager.inFlight = false;
  await new Promise((resolve) => { setImmediate(resolve); });
  await manager.complete('http://localhost:1/?code=abc').catch(() => {});
  await new Promise((resolve) => { setImmediate(resolve); });

  const stored = credentials.store.get('gemini-app/oauth');
  assert.ok(stored, 'grant is stored after the browser completes');
  assert.equal(stored.kind, 'grant');
  assert.equal(stored.payload.access, 'a');
});

test('pasting the redirect URL stores the grant and reports the tier', async () => {
  const { mount } = await import('../extensions/dsh/index.js');
  const credentials = memoryCredentials();
  const grant = {
    type: 'oauth', refresh: 'r', access: 'a', expires: Date.now() + 3_600_000,
    subscriptionTier: 'plus', subscriptionRpc: 'GetUserStatus',
  };
  const manager = stubManager({ grant });
  const host = fakeHost({ credentials, manager });
  mount(host.ctx, { login: manager });

  const result = await host.registered.commands.get('gemini-login')
    .handler({ rawInput: 'http://localhost:1/?code=abc', signal: new AbortController().signal });
  assert.equal(result.kind, 'success');
  assert.match(result.text, /AI Plus/);
  assert.match(result.text, /gemini-hydrogen/);
  assert.doesNotMatch(result.text, /gemini-neon/);
  assert.equal(credentials.store.get('gemini-app/oauth').payload.subscriptionTier, 'plus');
  assert.deepEqual(manager.completed, ['http://localhost:1/?code=abc']);
});

test('a refused pasted URL reports the failure instead of storing anything', async () => {
  const { mount } = await import('../extensions/dsh/index.js');
  const credentials = memoryCredentials();
  const manager = stubManager({ refuse: new Error('No Gemini sign-in is in progress. Run /gemini-login to start one.') });
  const host = fakeHost({ credentials, manager });
  mount(host.ctx, { login: manager });

  const result = await host.registered.commands.get('gemini-login')
    .handler({ rawInput: 'http://localhost:1/?code=abc', signal: new AbortController().signal });
  assert.equal(result.kind, 'error');
  assert.match(result.text, /No Gemini sign-in is in progress/);
  assert.equal(credentials.store.size, 0);
});

test('logout clears the grant and cancels any running attempt', async () => {
  const { mount } = await import('../extensions/dsh/index.js');
  const credentials = memoryCredentials(new Map([['gemini-app/oauth', {
    kind: 'grant', payload: { type: 'oauth', refresh: 'r', access: 'a', expires: Date.now() + 3_600_000 },
  }]]));
  const manager = stubManager();
  const host = fakeHost({ credentials, manager });
  mount(host.ctx, { login: manager });

  const result = await host.registered.commands.get('gemini-logout').handler({});
  assert.equal(result.kind, 'success');
  assert.equal(credentials.store.size, 0);
  assert.equal(manager.cancelled, true);
});

test('quota and logout report the missing account instead of throwing', async () => {
  const { mount } = await import('../extensions/dsh/index.js');
  const host = fakeHost({ credentials: memoryCredentials(), manager: stubManager() });
  mount(host.ctx, { login: host.manager });

  const quota = await host.registered.commands.get('gemini-quota').handler({});
  assert.equal(quota.kind, 'error');
  assert.match(quota.text, /No Google Gemini account is connected/);
  assert.match(quota.text, /gemini-login/);

  const logout = await host.registered.commands.get('gemini-logout').handler({});
  assert.equal(logout.kind, 'success');
  assert.match(logout.text, /Removed the stored/);
});

test('the image tool registers with a Host-valid schema and validates arguments', async () => {
  const { registerImageTool } = await import('../extensions/dsh/generate-image.js');
  const tools = [];
  const scope = { tools: { register(tool) { tools.push(tool); return () => {}; } } };
  const ctx = { get: () => undefined };
  registerImageTool(scope, ctx, { resolveAccessToken: async () => 't', workingDirectory: async () => '/tmp' });

  assert.deepEqual(tools.map((tool) => tool.name), ['generate_image']);
  const tool = tools[0];
  assert.equal(typeof tool.output.render, 'function');
  assert.ok(tool.timeoutMs >= 300_000, 'generation outlives the default tool timeout');

  // The Host validates every schema against a small keyword subset; a stray
  // author-only `required: true` inside a node is what breaks registration.
  const allowed = new Set([
    'type', 'oneOf', 'properties', 'required', 'additionalProperties',
    'items', 'enum', 'const', 'description', 'title', 'default', 'examples',
  ]);
  const violations = (node, path) => {
    if (node === null || typeof node !== 'object') return [];
    const found = Object.keys(node).filter((key) => !allowed.has(key)).map((key) => `${path}.${key}`);
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      found.push(...violations(child, `${path}.properties.${key}`));
    }
    if (node.items) found.push(...violations(node.items, `${path}.items`));
    if (node.required !== undefined && !Array.isArray(node.required)) found.push(`${path}.required`);
    return found;
  };
  assert.deepEqual(violations(tool.output.schema, 'output'), []);
  assert.deepEqual(violations(tool.parameters, 'parameters'), []);

  await assert.rejects(() => tool.execute({}, { signal: new AbortController().signal }), /prompt is required/);
  await assert.rejects(
    () => tool.execute({ prompt: 'x', model: 'not-a-model' }, { signal: new AbortController().signal }),
    /model must be one of/,
  );
  await assert.rejects(
    () => tool.execute({ prompt: 'x', aspect_ratio: '7:3' }, { signal: new AbortController().signal }),
    /aspect_ratio must be one of/,
  );
});

test('image output names a bare file inside the workspace, refusing traversal and overwrite', async () => {
  const { generateImage } = await import('../extensions/dsh/generate-image.js');
  const base = { resolveAccessToken: async () => 't', attachments: undefined, workingDirectory: async () => '/tmp/x' };
  await assert.rejects(
    () => generateImage({ prompt: 'p', output_name: '../escape' }, base),
    /must be a bare file name/,
  );
  await assert.rejects(
    () => generateImage({ prompt: 'p', output_name: '/etc/passwd' }, base),
    /must be a bare file name/,
  );
  await assert.rejects(
    () => generateImage({ prompt: '   ' }, base),
    /prompt.*must be a non-empty string/,
  );
});

test('image media type is identified from the file signature, not the name', async () => {
  const { sniffMediaType } = await import('../extensions/dsh/generate-image.js');
  assert.equal(sniffMediaType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png');
  assert.equal(sniffMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffMediaType(Buffer.from('GIF89a', 'latin1')), 'image/gif');
  assert.equal(sniffMediaType(Buffer.from('RIFF0000WEBP', 'latin1')), 'image/webp');
  assert.equal(sniffMediaType(Buffer.from('not an image')), undefined);
});
