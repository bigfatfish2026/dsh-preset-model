# 开发笔记（给接手改代码的 agent）

## 为什么走 agent/created

宿主没有「preset 带模型」这个能力：

- `@deepseek-ai/dsh-agent-preset` 的配置项只有 `id / name / description / order / plugins`；
- dispatch 派活只传 `agentPreset`（profile 的 `tool-subagent.agentOptions` 统管模型）；
- 但 Agent 上有 `AgentModel`（`dsh-agent-loop/lib/index.js:554` 实例化），公开
  `select(selection)`，选择会落成 durable 的 `model/selection` 事件；
- `agent/created` 在 agent setup 之后、第一条 prompt 之前被
  `ctx.serial(carrier, 'agent/created', ...)` 串行 await（`dsh-agent/lib/index.js:698-711`），
  此时 select 一定赶得上；
- 子会话 header 带 `agentPreset`（`dsh-subagent/lib/index.js:292-298`）。

## 三个不能动的决定

1. **监听器整体 try/catch，异常只 warn。** `agent/created` 的事件类型注释写明
   "A throw or rejection fails creation and skips later listeners"。这里一旦抛，
   全站子会话都建不起来。所以连 `agent.model.select` 抛错都吞掉。
2. **`{ global: true }`。** 不带这个选项只能收到同一 scope 的事件，子会话在别的 scope，
   收不到。dsh-display / dsh-ego 都踩过这个坑。
3. **未命中零开销。** 顺序是：取 header 字符串 → Map 查一次 → 命中才碰 `agent.model`。
   主会话和 t0~t5 都走空路，不读 model、不建临时对象。

## 配置校验的边界

- `normalizeConfig` 在挂载期抛：presets 不是数组、条目不是对象、必填字段空、
  `reasoningEffort` 给了但是空串、同一档配两次。配置写错要当场响。
- `presets` 缺省或空数组：只 warn，不注册监听器。空配置不该让这一行挂载失败。
- 不给 `reasoningEffort` 时，selection 里不带这个键，交给适配器默认。

## 日志级别与预检

- 换路由成功的 `preset-model: 档 X → provider/model (effort)` 走 **warn**，不走 info：
  profile 没配 logger 时走宿主 logger，info 不刷进 journal，warn 才能在重启后 grep 到。
  `warn()` 助手是唯一的出口函数，成功和失败同一级别，`journalctl | grep preset-model` 一眼看全。
- select 之后挂一次 `precheck()`：经 `ctx.get('llm')` 拿 llm 服务，
  `listProviders()`（同步）看 provider 注册没有，`listModels(provider)`（异步）看模型在不在目录里
  （`dsh-llm/lib/index.js:2014` / `:2192`）。查不到只 warn，带档位名、provider、model 和原因；
  llm 取不到 / 方法缺失 / 调用抛错也只 warn。预检挂在微任务里跑，不阻塞建会话，
  也不改变 select 本身的行为——`select` 抛错时仍然只有总 catch 那一条 warn。
- 目录只是「能不能从目录里选」，不约束核心路由（dsh-llm 类型注释原话），所以目录查不到
  不等于一定发不出去，warn 文案按「不在目录」写，别写成「配错了」。

## 测试

`test/index.test.js` 覆盖：命中调用一次且参数正确、非目标档不调用、
主会话（无 agentPreset）不碰 model、select 抛错不冒泡、payload 形状残缺不崩、
空配置不崩、多档互不串味、配置期报错；预检三态（目录命中打成功日志 / provider 未知 /
模型不在目录）+ listModels 抛错不外抛。

```bash
node --check lib/index.js
npm test
```

## 改完怎么验

重启宿主后开一张 t6 票，日志里应出现：

```
preset-model: 档 t6 → sub2api-responses/sub2api/gpt-6.2-astra (high)
```

再查该会话的 `model/selection` 事件，provider 是 `sub2api-responses`、
model 是 `sub2api/gpt-6.2-astra`。网关侧 `/v1/responses` 有对应请求。
