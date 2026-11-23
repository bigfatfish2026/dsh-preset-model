/**
 * dsh-preset-model —— 让某个 agentPreset 的子会话换一条模型路由。
 *
 * 为什么要有这个包：preset 定义（@deepseek-ai/dsh-agent-preset）只有
 * id / name / description / order / plugins，没有 model 字段；dispatch 派活只传
 * agentPreset，模型统一由 tool-subagent 的 agentOptions（provider + model）决定。
 * 想给单独一档换模型（比如 t6 走 GPT 强推理、其余档继续走 group/ds），
 * 只能在宿主插件层插一刀。
 *
 * 这一刀插在 `agent/created`：
 * - 该事件在 agent setup 之后、第一条 prompt 之前被 `ctx.serial(..., 'agent/created', ...)`
 *   串行 await（dsh-agent/lib/index.js:698-711 的 announce），此刻改选择一定赶得上；
 * - agent 上有 AgentModel 实例（dsh-agent-loop/lib/index.js:554 `this.model = new AgentModel(...)`），
 *   公开 `select(selection)`（dsh-agent/lib/types/model-selection.d.ts），把选择写进
 *   durable 的 `model/selection` 事件，下一步就用它；
 * - 子会话的 header 带 agentPreset（dsh-subagent/lib/index.js:292-298），
 *   这里只看 `agent.session.header.agentPreset`，不解析任务文本。
 *
 * 两个硬决定：
 *
 * 1) 监听器整体 try/catch，异常只 warn、绝不外抛。agent/created 是串行 await 的，
 *    抛错会让这一次建会话直接失败（事件类型注释写明 "A throw or rejection fails
 *    creation and skips later listeners"），全站子会话都起不来。宁可这条规则没生效，
 *    也不能让建会话挂掉。
 *
 * 2) 未命中就立刻返回：先取 header.agentPreset 字符串，再查一次 Map，命中才碰
 *    agent.model。绝大多数会话（主会话、t0~t5）走的是这条空路。
 *
 * 不 import 任何 dsh 包，也不写 peerDependencies：版本对不上会被
 * evaluatePluginCompatibility 判掉、整行静默 disabled。
 */

export const name = 'preset-model';

/** 一条 warn。有 logger 服务走 logger，没有就落 console，别把信息吞掉。 */
function warn(ctx, message) {
  const logger = ctx.logger;
  if (typeof logger?.warn === 'function') logger.warn(message);
  else console.warn(message);
}

/** 一条 info，用于「换了哪条路由」这种要能在重启后的日志里查到的记录。 */
function info(ctx, message) {
  const logger = ctx.logger;
  if (typeof logger?.info === 'function') logger.info(message);
  else if (typeof logger?.log === 'function') logger.log(message);
  else console.info(message);
}

/** 取一个非空字符串字段，不是就返回空串。 */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 把配置读成一张「档名 → 选择」的表。
 *
 * 配置形如：
 *   presets:
 *     - preset: t6
 *       provider: magpie-responses
 *       model: sub2api/gpt-6.2-astra
 *       reasoningEffort: high
 *
 * reasoningEffort 可省（省了就让适配器走自己的默认）。preset 重复、字段缺失、
 * 类型不对都在配置期报错——挂载时看得见，不用等运行时猜。
 *
 * @param {{ presets?: Array<{ preset?: string, provider?: string, model?: string, reasoningEffort?: string }> } | undefined} config
 * @returns {Array<{ preset: string, selection: { provider: string, model: string, reasoningEffort?: string } }>}
 * @throws {Error} presets 不是数组、条目不是对象、必填字段为空、preset 重名
 */
export function normalizeConfig(config) {
  const raw = config ?? {};
  const list = raw.presets ?? [];
  if (!Array.isArray(list)) {
    throw new Error('preset-model: presets 必须是数组');
  }
  const seen = new Set();
  const entries = [];
  for (const [index, item] of list.entries()) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`preset-model: presets[${String(index)}] 必须是对象`);
    }
    const preset = text(item.preset);
    const provider = text(item.provider);
    const model = text(item.model);
    if (preset === '' || provider === '' || model === '') {
      throw new Error(`preset-model: presets[${String(index)}] 的 preset / provider / model 都得是非空字符串`);
    }
    if (item.reasoningEffort !== undefined && text(item.reasoningEffort) === '') {
      throw new Error(`preset-model: presets[${String(index)}] 的 reasoningEffort 给了就必须是非空字符串`);
    }
    if (seen.has(preset)) {
      throw new Error(`preset-model: 档位 ${preset} 配了两次，同一档只能有一条路由`);
    }
    seen.add(preset);
    const effort = text(item.reasoningEffort);
    entries.push({
      preset,
      selection: {
        provider,
        model,
        ...(effort === '' ? {} : { reasoningEffort: effort }),
      },
    });
  }
  return entries;
}

/**
 * 挂监听：命中配置里的档位就调 agent.model.select 换路由。
 *
 * 配置格式错直接抛（挂载时可见，别让写错的配置静默变成「什么也没换」）；
 * presets 为空只 warn 并返回，不注册监听器——空配置不该让挂载失败。
 *
 * @param {{ on?: Function, logger?: object }} ctx 插件上下文
 * @param {{ presets?: Array<object> } | undefined} config 这一行的 config
 */
export function apply(ctx, config) {
  const entries = normalizeConfig(config);
  if (entries.length === 0) {
    warn(ctx, 'preset-model: presets 是空的，没有档位需要换模型，这一行不装监听');
    return;
  }
  if (typeof ctx.on !== 'function') {
    warn(ctx, 'preset-model: 这个上下文没有 ctx.on，agent/created 挂不上，换模型没生效');
    return;
  }

  const byPreset = new Map(entries.map((entry) => [entry.preset, entry.selection]));

  /**
   * agent/created 的处理器。同步返回 undefined，异常一律吞掉——
   * 见文件头第 1 条，抛出去会连坐整次建会话。
   */
  function onCreated(payload) {
    try {
      const agent = payload?.agent;
      if (agent === null || agent === undefined) return;
      const preset = agent.session?.header?.agentPreset;
      if (typeof preset !== 'string' || preset === '') return;
      const selection = byPreset.get(preset);
      if (selection === undefined) return;

      const model = agent.model;
      if (model === null || model === undefined || typeof model.select !== 'function') {
        warn(ctx, `preset-model: 档 ${preset} 命中了，但 agent.model.select 不可用，这条没换成模型`);
        return;
      }
      model.select(selection);
      const effort = selection.reasoningEffort === undefined ? '' : ` (${selection.reasoningEffort})`;
      info(ctx, `preset-model: 档 ${preset} → ${selection.provider}/${selection.model}${effort}`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      warn(ctx, `preset-model: agent/created 处理失败，已吞掉不影响建会话：${reason}`);
    }
  }

  // { global: true } 必须给：不带它只能收到同一 scope 里的事件，子会话在别的 scope。
  ctx.on('agent/created', onCreated, { global: true });
}
