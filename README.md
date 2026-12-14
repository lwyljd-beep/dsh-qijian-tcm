# 岐见 · 中医文献检索助手

DeepSeek Harness（DSH）插件。给对话加上**中医古籍条文检索**：先查到原文，再讲道理，句句有出处。

- 插件包名：`dsh-qijian-tcm`
- 贡献能力：工具 `tcm_kb_ask`、`tcm_kb_search`；技能 `tcm-consult`
- 依赖：无第三方 npm 依赖；不需要任何 API Key，不需要连接器

## 它做什么

| 工具 | 用途 | 参数 |
| --- | --- | --- |
| `tcm_kb_ask` | 检索后成段作答（症状、病机、辨证、治法、鉴别） | `question`（必填）、`limit`、`book`、`offline` |
| `tcm_kb_search` | 只检索条文片段与出处（核对原文、找引用） | `query`（必填）、`limit`、`book`、`offline` |

配套技能 `tcm-consult` 约束回答方式：必须先检索再作答、每条依据标 `[1][2]` 与书名·卷/篇·条号、区分「条文原意」与「通用认识」、不给处方剂量、急重症状先提示就医。

## 检索策略（三级）

1. **匿名联网**：直连中医知识库 `https://z.tangbai.com/mcp`（JSON-RPC `tools/call`），查全部知识库与古籍。按来源 IP 计每日免费次数，不需要用户注册或填 Key。
2. **额度用完**：返回 `quota_exhausted`，模型据技能规则改为本地库作答，问答不中断。
3. **离线兜底**：网络不可用或服务异常时，自动回退随包内置的古籍条文库（921 条：《伤寒论》398、《金匮要略方论》493、《温病条辨》30，逐条带书名·卷/篇·条号）。

三种模式返回的都是真实条文，带可核查出处；查不到就如实说查不到，不允许编造书名与条号。

## 安装

```sh
npx @deepseek-ai/dsh web
dsh plugin --profile web add dsh-qijian-tcm
```

装完重启 `dsh web`，工具清单里出现 `tcm_kb_ask` / `tcm_kb_search` 即生效。

## 配置

在 profile 的 `cordis.patch.yml` 里给这一行加 `config`：

```yaml
- id: qijian-tcm
  name: 'dsh-qijian-tcm'
  config:
    endpoint: 'https://z.tangbai.com/mcp'   # 换自建服务
    offline: false                            # true = 完全不联网，只查内置条文库
```

## 数据与隐私

- 只向知识库服务发送用户的问题文本，用于检索；不发送会话历史、不发送文件。
- 不读取本地文件、不写磁盘、不采集身份信息。
- 服务部署在个人自建机器上（公网隧道），**不承诺 7×24 SLA**；先走「个人开发者 / 邀测」形态。

## 边界

仅做古籍文献整理，**不提供诊断、不提供处方剂量、不替代面诊**。急重症状请立即就医。

## 许可

MIT。古籍条文属公有领域。

## 收录声明

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
