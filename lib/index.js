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

/**
 * 一条 warn：先走 logger，再往 stderr 抄一份。
 *
 * 为什么两边都写：本机 `ctx.logger` 不落 journald（dsh-dispatcher/src/index.ts 的
 * mirrorsToStderr 注释里有同样的结论），而「档 t7 → 哪条路由」「预检没通过」正是
 * 排查派活时最想 grep 的两句——只给 logger 就只能靠当时在场的人看见。
 * stderr 由 journald 收，`journalctl --user -u dsh-qqbot | grep preset-model` 能查到。
 *
 * 和 dispatcher 那边一样：写不出去（桩进程、已关的管道）就当没写，日志不许把
 * agent/created 弄挂。没有 logger 时 console.warn 本来就落 stderr，不再抄第二遍。
 */
function warn(ctx, message) {
  const logger = ctx.logger;
  if (typeof logger?.warn === 'function') logger.warn(message);
  else console.warn(message);
  if (typeof logger?.warn !== 'function') return;
  try {
    process.stderr.write(`${message}\n`);
  } catch {
    // 写不出去就当没写。
  }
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
 * select 之前的存在性预检：provider 注册了没有、model 在不在这个 provider 的目录里。
 *
 * 为什么要有：select 本身不校验路由，选错的路由要到第一条请求解析时才炸，
 * 而且那一下会被 agent-loop / llm 两层降级或延迟报错，日志里看不出是哪一步坏的。
 *
 * 用的两个入口都在 llm 服务上（dsh-llm/lib/index.js）：
 * - `listProviders()`（:2014）同步给出已注册的 provider 路由；
 * - `listModels(provider)`（:2192）异步给出该 provider 的模型目录，provider 没注册时
 *   抛 NO_ADAPTER（:2375），所以先查 provider 能给出更准确的原因。
 *
 * 目录只是「能不能从目录里选」，不约束核心路由（类型注释原话：Catalog membership
 * does not constrain core routing），所以查不到只 warn，不当成配置错误。
 *
 * 预检永远不外抛：llm 服务没挂、没有这两个方法、调用抛错，都只 warn 一条。
 *
 * @param {{ get?: Function, logger?: object }} ctx 插件上下文
 * @param {string} preset 命中的档位名
 * @param {{ provider: string, model: string }} selection 配置里那条路由
 * @returns {Promise<void>}
 */
async function precheck(ctx, preset, selection) {
  const where = `档 ${preset} 的 ${selection.provider}/${selection.model}`;
  try {
    const llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined;
    if (llm === null || llm === undefined) {
      warn(ctx, `preset-model: ${where} 预检跳过——这个上下文取不到 llm 服务`);
      return;
    }
    if (typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
      warn(ctx, `preset-model: ${where} 预检跳过——llm 服务没有 listProviders / listModels`);
      return;
    }
    const providers = llm.listProviders();
    const registered = Array.isArray(providers)
      && providers.some((info) => info?.id === selection.provider || info?.provider === selection.provider);
    if (!registered) {
      warn(ctx, `preset-model: ${where} 预检未通过——provider ${selection.provider} 未知，llm 里没有登记这条路由`);
      return;
    }
    const models = await llm.listModels(selection.provider);
    const listed = Array.isArray(models) && models.some((info) => info?.id === selection.model);
    if (!listed) {
      warn(ctx, `preset-model: ${where} 预检未通过——模型 ${selection.model} 不在 ${selection.provider} 的模型目录里`);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    warn(ctx, `preset-model: ${where} 预检失败，已吞掉不影响换模型：${reason}`);
  }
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
      // 先预检再报成功：precheck 内部吞掉所有异常，返回的 promise 不会 reject。
      // 异步的部分（listModels）挂在这次 agent/created 的微任务里跑，不拖慢建会话。
      // 成功也用 warn：profile 没配 logger 时 info 不刷进 journal，warn 才能重启后 grep 到。
      precheck(ctx, preset, selection).then(
        () => warn(ctx, `preset-model: 档 ${preset} → ${selection.provider}/${selection.model}${effort}`),
        () => {},
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      warn(ctx, `preset-model: agent/created 处理失败，已吞掉不影响建会话：${reason}`);
    }
  }

  // { global: true } 必须给：不带它只能收到同一 scope 里的事件，子会话在别的 scope。
  ctx.on('agent/created', onCreated, { global: true });
}
