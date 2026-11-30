import assert from 'node:assert/strict';
import test from 'node:test';

import { apply, normalizeConfig } from '../lib/index.js';

/**
 * 造一个假 ctx：把 ctx.on 的注册记下来，emit 手动触发。
 * global 选项也要记——全局监听是这个插件能收到子会话事件的前提。
 *
 * `llm` 可选：传了就挂成 ctx.get('llm') 的返回值，不传就模拟「拿不到 llm 服务」。
 */
function makeCtx({ llm } = {}) {
  const listeners = [];
  const options = [];
  const warns = [];
  const infos = [];
  const ctx = {
    on: (event, listener, opts) => {
      listeners.push({ event, listener });
      options.push(opts);
      return () => {};
    },
    get: (service) => (service === 'llm' ? llm : undefined),
    logger: {
      warn: (message) => warns.push(message),
      info: (message) => infos.push(message),
    },
  };
  const emit = (event, payload) => {
    for (const entry of listeners) if (entry.event === event) entry.listener(payload);
  };
  return { ctx, listeners, options, warns, infos, emit };
}

/** 造一个假 llm 服务：listProviders 同步，listModels 异步，跟 dsh-llm 的签名一致。 */
function makeLlm({ providers = ['magpie-responses'], models = { 'magpie-responses': ['sub2api/gpt-6.2-astra'] } } = {}) {
  const calls = [];
  return {
    calls,
    listProviders: () => providers.map((id) => ({ id, displayName: id })),
    listModels: (provider) => {
      calls.push(provider);
      if (!providers.includes(provider)) throw new Error(`no adapter registered for provider "${provider}"`);
      return Promise.resolve((models[provider] ?? []).map((id) => ({ provider, id, name: id })));
    },
  };
}

/** 造一个假 agent：带 header.agentPreset 和一个记录调用的 model.select。 */
function makeAgent(preset, { select } = {}) {
  const calls = [];
  const agent = {
    session: { header: preset === undefined ? {} : { agentPreset: preset } },
    model: {
      select: select ?? ((selection) => calls.push(selection)),
    },
  };
  return { agent, calls };
}

const T6 = {
  presets: [
    { preset: 't6', provider: 'magpie-responses', model: 'sub2api/gpt-6.2-astra', reasoningEffort: 'high' },
  ],
};

/** 等预检挂的那一两个微任务跑完（listModels 是异步的）。 */
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('命中 t6：调用一次 select，参数就是配置里那条', async () => {
  const { ctx, emit, warns, infos } = makeCtx();
  apply(ctx, T6);

  const { agent, calls } = makeAgent('t6');
  emit('agent/created', { agent, source: 'fresh' });

  assert.deepEqual(calls, [
    { provider: 'magpie-responses', model: 'sub2api/gpt-6.2-astra', reasoningEffort: 'high' },
  ]);
  await tick();
  // 没挂 llm 服务：只该有一条「预检跳过」。旧的 info 级日志已提到 warn，infos 一条都不该有。
  assert.deepEqual(infos, []);
  assert.equal(warns.length, 2, `预检跳过的 warn + 成功 warn，实得：${JSON.stringify(warns)}`);
  assert.match(warns[0], /预检跳过/);
  assert.match(warns[0], /取不到 llm 服务/);
  assert.match(warns[1], /档 t6 → magpie-responses\/sub2api\/gpt-6\.2-astra \(high\)/);
});

test('监听器注册成全局，否则收不到别的 scope 里的子会话', () => {
  const { ctx, listeners, options } = makeCtx();
  apply(ctx, T6);

  assert.equal(listeners.length, 1);
  assert.equal(listeners[0].event, 'agent/created');
  assert.deepEqual(options[0], { global: true });
});

test('非 t6：一次 select 都不调', () => {
  const { ctx, emit, warns, infos } = makeCtx();
  apply(ctx, T6);

  for (const preset of ['t0', 't1', 't2', 't3', 't4', 't5', 'main', 'dsh-ego']) {
    const { agent, calls } = makeAgent(preset);
    emit('agent/created', { agent, source: 'fresh' });
    assert.deepEqual(calls, [], `档 ${preset} 不该被换模型`);
  }
  assert.deepEqual(warns, []);
  assert.deepEqual(infos, []);
});

test('没有 agentPreset（主会话）：不碰 agent.model', () => {
  const { ctx, emit, warns } = makeCtx();
  apply(ctx, T6);

  let touched = false;
  const agent = {
    session: { header: {} },
    get model() {
      touched = true;
      return { select: () => {} };
    },
  };
  emit('agent/created', { agent });
  assert.equal(touched, false, '未命中时不该读 agent.model，零开销');
  assert.deepEqual(warns, []);
});

test('select 抛错：不冒泡，只 warn', async () => {
  const { ctx, emit, warns } = makeCtx();
  apply(ctx, T6);

  const { agent } = makeAgent('t6', {
    select: () => {
      throw new Error('provider not registered');
    },
  });

  assert.doesNotThrow(() => emit('agent/created', { agent }));
  await tick();
  assert.equal(warns.length, 1, `select 抛了就没走到预检，只该有总 catch 那一条，实得：${JSON.stringify(warns)}`);
  assert.match(warns[0], /已吞掉不影响建会话/);
  assert.match(warns[0], /provider not registered/);
});

test('预检命中：provider 已注册、模型在目录里，正常 select 并打一条成功日志', async () => {
  const llm = makeLlm();
  const { ctx, emit, warns, infos } = makeCtx({ llm });
  apply(ctx, T6);

  const { agent, calls } = makeAgent('t6');
  assert.doesNotThrow(() => emit('agent/created', { agent }));
  await tick();

  assert.deepEqual(calls, [
    { provider: 'magpie-responses', model: 'sub2api/gpt-6.2-astra', reasoningEffort: 'high' },
  ]);
  assert.deepEqual(llm.calls, ['magpie-responses'], '查的必须是配置里那个 provider');
  assert.deepEqual(infos, [], '成功日志已提到 warn，infos 不该再有东西');
  assert.deepEqual(warns, ['preset-model: 档 t6 → magpie-responses/sub2api/gpt-6.2-astra (high)']);
});

test('预检：provider 没注册，打 warn 带原因，且不抛、select 照旧', async () => {
  // 目录里只登记了别的 provider，magpie-responses 没登记。
  const llm = makeLlm({ providers: ['magpie-anthropic'], models: { 'magpie-anthropic': ['claude'] } });
  const { ctx, emit, warns } = makeCtx({ llm });
  apply(ctx, T6);

  const { agent, calls } = makeAgent('t6');
  assert.doesNotThrow(() => emit('agent/created', { agent }));
  await tick();

  assert.deepEqual(calls, [
    { provider: 'magpie-responses', model: 'sub2api/gpt-6.2-astra', reasoningEffort: 'high' },
  ], '预检只管打日志，select 该怎么调还怎么调');
  assert.equal(warns.length, 2, `预检 warn + 成功 warn，实得：${JSON.stringify(warns)}`);
  assert.match(warns[0], /档 t6/);
  assert.match(warns[0], /provider magpie-responses 未知/);
  assert.match(warns[0], /magpie-responses\/sub2api\/gpt-6\.2-astra/);
  assert.match(warns[1], /档 t6 → magpie-responses\/sub2api\/gpt-6\.2-astra/);
});

test('预检：模型不在 provider 目录里，打 warn 带原因，且不抛', async () => {
  const llm = makeLlm({ models: { 'magpie-responses': ['sub2api/some-other-model'] } });
  const { ctx, emit, warns } = makeCtx({ llm });
  apply(ctx, T6);

  const { agent, calls } = makeAgent('t6');
  assert.doesNotThrow(() => emit('agent/created', { agent }));
  await tick();

  assert.deepEqual(calls, [
    { provider: 'magpie-responses', model: 'sub2api/gpt-6.2-astra', reasoningEffort: 'high' },
  ]);
  assert.equal(warns.length, 2, `预检 warn + 成功 warn，实得：${JSON.stringify(warns)}`);
  assert.match(warns[0], /档 t6/);
  assert.match(warns[0], /模型 sub2api\/gpt-6\.2-astra 不在 magpie-responses 的模型目录里/);
  assert.match(warns[1], /档 t6 → magpie-responses\/sub2api\/gpt-6\.2-astra/);
});

test('预检：listModels 抛错，只 warn 一条预检日志，不冒泡、不影响 select', async () => {
  const llm = {
    listProviders: () => [{ id: 'magpie-responses' }],
    listModels: () => Promise.reject(new Error('catalog offline')),
  };
  const { ctx, emit, warns } = makeCtx({ llm });
  apply(ctx, T6);

  const { agent, calls } = makeAgent('t6');
  assert.doesNotThrow(() => emit('agent/created', { agent }));
  await tick();

  assert.equal(calls.length, 1);
  assert.equal(warns.length, 2, `预检 warn + 成功 warn，实得：${JSON.stringify(warns)}`);
  assert.match(warns[0], /预检失败/);
  assert.match(warns[0], /catalog offline/);
  assert.match(warns[1], /档 t6 → magpie-responses\/sub2api\/gpt-6\.2-astra/);
});

test('payload / session / model 形状不对：不崩', () => {
  const { ctx, emit, warns } = makeCtx();
  apply(ctx, T6);

  assert.doesNotThrow(() => emit('agent/created', undefined));
  assert.doesNotThrow(() => emit('agent/created', {}));
  assert.doesNotThrow(() => emit('agent/created', { agent: {} }));
  assert.doesNotThrow(() => emit('agent/created', { agent: { session: null } }));
  assert.doesNotThrow(() => emit('agent/created', { agent: { session: { header: { agentPreset: 't6' } } } }));
  assert.deepEqual(warns, ['preset-model: 档 t6 命中了，但 agent.model.select 不可用，这条没换成模型']);
});

test('配置为空：不崩、不注册监听，只 warn 一条', () => {
  const { ctx, listeners, warns } = makeCtx();

  assert.doesNotThrow(() => apply(ctx, {}));
  assert.equal(listeners.length, 0);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /presets 是空的/);
});

test('配置整个缺省：同样只 warn，不崩', () => {
  const { ctx, listeners, warns } = makeCtx();

  assert.doesNotThrow(() => apply(ctx, undefined));
  assert.equal(listeners.length, 0);
  assert.match(warns[0], /presets 是空的/);
});

test('没给 reasoningEffort：原样不传这个字段', () => {
  const { ctx, emit } = makeCtx();
  apply(ctx, { presets: [{ preset: 't6', provider: 'magpie-responses', model: 'sub2api/gpt-6.2-astra' }] });

  const { agent, calls } = makeAgent('t6');
  emit('agent/created', { agent });

  assert.deepEqual(calls, [{ provider: 'magpie-responses', model: 'sub2api/gpt-6.2-astra' }]);
  assert.equal('reasoningEffort' in calls[0], false);
});

test('多个档位各走各的，互不串味', () => {
  const { ctx, emit } = makeCtx();
  apply(ctx, {
    presets: [
      { preset: 't6', provider: 'magpie-responses', model: 'sub2api/gpt-6.2-astra', reasoningEffort: 'high' },
      { preset: 't9', provider: 'magpie', model: 'group/ds', reasoningEffort: 'low' },
    ],
  });

  const six = makeAgent('t6');
  const nine = makeAgent('t9');
  emit('agent/created', { agent: six.agent });
  emit('agent/created', { agent: nine.agent });

  assert.deepEqual(six.calls, [{ provider: 'magpie-responses', model: 'sub2api/gpt-6.2-astra', reasoningEffort: 'high' }]);
  assert.deepEqual(nine.calls, [{ provider: 'magpie', model: 'group/ds', reasoningEffort: 'low' }]);
});

test('normalizeConfig：字段类型/重名/格式错都在配置期报错', () => {
  assert.deepEqual(normalizeConfig({}), []);
  assert.deepEqual(normalizeConfig(undefined), []);
  assert.throws(() => normalizeConfig({ presets: {} }), /presets 必须是数组/);
  assert.throws(() => normalizeConfig({ presets: ['t6'] }), /presets\[0\] 必须是对象/);
  assert.throws(() => normalizeConfig({ presets: [{ preset: 't6', provider: 'p' }] }), /都得是非空字符串/);
  assert.throws(() => normalizeConfig({ presets: [{ preset: 't6', provider: 'p', model: 'm', reasoningEffort: ' ' }] }), /reasoningEffort/);
  assert.throws(
    () =>
      normalizeConfig({
        presets: [
          { preset: 't6', provider: 'a', model: 'b' },
          { preset: 't6', provider: 'c', model: 'd' },
        ],
      }),
    /配了两次/,
  );
});

test('配置格式错：apply 直接抛，一次监听都不注册', () => {
  const { ctx, listeners } = makeCtx();

  assert.throws(() => apply(ctx, { presets: [{ preset: 't6' }] }), /都得是非空字符串/);
  assert.equal(listeners.length, 0);
});

test('warn 同时抄一份到 stderr：logger 不落 journald，靠这个才能 grep 到', async () => {
  const { ctx, emit, warns } = makeCtx();
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => {
    written.push(String(chunk));
    if (typeof rest.at(-1) === 'function') return true;
    return true;
  };
  try {
    apply(ctx, T6);
    emit('agent/created', { agent: makeAgent('t6').agent });
    await tick();
  } finally {
    process.stderr.write = original;
  }

  // 预检跳过 + 成功，两条都该在 stderr 里，且和 logger 收到的一字不差。
  assert.equal(written.length, warns.length, `stderr 行数和 logger 条数要一致：${JSON.stringify(written)}`);
  assert.deepEqual(written.map((line) => line.trimEnd()), warns);
  assert.ok(written.some((line) => /档 t6 → magpie-responses\/sub2api\/gpt-6\.2-astra \(high\)/.test(line)));
});

test('没有 logger 的上下文：只落 console.warn，不重复写 stderr', () => {
  const warnings = [];
  const printed = [];
  const originalWarn = console.warn;
  const originalWrite = process.stderr.write;
  console.warn = (message) => warnings.push(message);
  process.stderr.write = (chunk) => {
    printed.push(String(chunk));
    return true;
  };
  try {
    apply({ on: () => () => {}, get: () => undefined }, { presets: [] });
  } finally {
    console.warn = originalWarn;
    process.stderr.write = originalWrite;
  }

  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /presets 是空的/);
  assert.deepEqual(printed, [], 'console.warn 本来就落 stderr，别抄第二遍');
});
