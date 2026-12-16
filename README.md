# dsh-preset-model

按 `agentPreset` 给子会话换模型路由——某几档走强推理模型，其余档照旧。

## 为什么有它

DSH 的 preset（`@deepseek-ai/dsh-agent-preset`）只管工具面：id / name / description / order / plugins，
没有 `model` 字段。dispatch 派活时只看 `agentPreset`，模型统一由 `tool-subagent` 的
`agentOptions` 决定，所有子会话共用一条路由。

要在「某一档单独走另一条模型」——比如只读审计档走 GPT 强推理、其余档继续用平时的组——
只能在宿主插件层插一刀。这个插件就是那一刀：它监听 `agent/created`，读子会话 header 里
的 `agentPreset`，命中配置就调 `agent.model.select(...)`，把下一步的模型选择换掉。

```mermaid
sequenceDiagram
    participant D as dispatcher
    participant S as dsh-subagent
    participant A as 宿主 Agent
    participant P as dsh-preset-model
    D->>S: spawn(agentPreset: t6)
    S->>A: 建 agent，header.agentPreset = t6
    A->>A: setup 完成
    A->>P: agent/created（串行 await）
    P->>A: header 是 t6 → agent.model.select(sub2api-responses / sub2api/gpt-6.2-astra)
    A->>A: 落 model/selection 事件
    A->>A: 第一条 prompt 用新路由
```

监听器整体 try/catch：`agent/created` 是串行 await 的，抛错会让建会话失败、全站子会话都起不来。
这里任何异常只打日志，绝不让它冒出去。

## 装

仓库放进插件的 `node_modules` 搜索路径，profile 里 insert 一行：

```yaml
- insert:
    - id: dsh-preset-model
      name: 'dsh-preset-model'
      config:
        presets:
          - preset: t6
            provider: sub2api-responses
            model: 'sub2api/gpt-6.2-astra'
            reasoningEffort: high
```

新插件只在进程启动时加载，改完要重启宿主。

## 配置

- `presets`：数组，一条一个档位。
  - `preset`：preset 注册表里的 id（`t6`）；不在表里的档不动作。
  - `provider` / `model`：宿主的 `provider/model` 路由名，必须是 `llm-pi-ai` 里已经登记的。
  - `reasoningEffort`：可选；省了就交给适配器默认。

格式错（缺字段、重名、类型不对）在挂载时直接报错；`presets` 为空只 warn，
不注册监听器，也不影响其它插件。

## 用

不需要调工具。效果看宿主日志：

```
preset-model: 档 t6 → sub2api-responses/sub2api/gpt-6.2-astra (high)
```

## 开发

```bash
node --check lib/index.js
npm test
```

## License

MIT
