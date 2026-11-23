import assert from 'node:assert/strict';
import test from 'node:test';

import { apply, normalizeConfig } from '../lib/index.js';

/**
 * 造一个假 ctx：把 ctx.on 的注册记下来，emit 手动触发。
 * global 选项也要记——全局监听是这个插件能收到子会话事件的前提。
 */
function makeCtx() {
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

test('命中 t6：调用一次 select，参数就是配置里那条', () => {
  const { ctx, emit, infos } = makeCtx();
  apply(ctx, T6);

  const { agent, calls } = makeAgent('t6');
  emit('agent/created', { agent, source: 'fresh' });

  assert.deepEqual(calls, [
    { provider: 'magpie-responses', model: 'sub2api/gpt-6.2-astra', reasoningEffort: 'high' },
  ]);
  assert.equal(infos.length, 1, '换路由这件事要留一条 info，重启后能查');
  assert.match(infos[0], /t6 → magpie-responses\/sub2api\/gpt-6\.2-astra/);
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

test('select 抛错：不冒泡，只 warn', () => {
  const { ctx, emit, warns } = makeCtx();
  apply(ctx, T6);

  const { agent } = makeAgent('t6', {
    select: () => {
      throw new Error('provider not registered');
    },
  });

  assert.doesNotThrow(() => emit('agent/created', { agent }));
  assert.equal(warns.length, 1);
  assert.match(warns[0], /已吞掉不影响建会话/);
  assert.match(warns[0], /provider not registered/);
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
