# 拟真交互模块设计 v2（Humanize Module）— 经三方审核修订

> 基于 v1 的三方评审（架构 / 安全 / 拟真风控）修订。核心变化：**高危话题不再全量转写**（改为分层）、**拆分降级为待实测**、**follow_up 移出范围**、补 **intentToPlainText 定义**、**config 校验链路**、**配额澄清**。
> 目标不变：在不降安全的前提下恢复拟真度。

---

## 一、设计目标

- **事实正确** → 结构化意图锚定（facts 唯一事实源）。
- **措辞自然** → AI 受限转写润色，注入 persona 嗓音。
- **节奏拟真** → 语义块拆分 + 拟真间隔（**作为待实测的可选能力**，见 §6）。
- **安全兜底** → 输出门 `outputGate`（恒在）+ 事实一致性硬比对。

---

## 二、核心架构（高危分层，而非全量转写）

```
               HR 最新消息
                   │
          ┌────────▼─────────┐
          │ classifyTopic     │
          └────────┬─────────┘
                   │
   ┌────────────────▼───────────────┐
   │ 高危话题分两类:                 │
   │   A. 可转写高危(字段化,可校验)    │
   │      salary/availability/       │
   │      location/job_status        │
   │   B. 纯模板高危(编造最伤,不碰LLM) │
   │      privacy/contact/identity/  │
   │      boundary/fabrication       │
   │   C. safe(技能/项目/意向/约面)   │
   └────────────────┬───────────────┘
                    │
      ┌─────────────┴──────────────┐
   A(可转写高危)              B(纯模板高危)/C(safe)
      │                            │
 ┌────▼─────┐                ┌────▼─────┐
 │ buildTemplateIntent│ B: intentToPlainText(纯模板,不进LLM)
 │ (结构化意图)         │ C: llmDecide → outputGate
 └────┬─────┘                └────┬─────┘
      │                            │
 ┌────▼──────┐             ┌──────▼──────┐
 │ polishReply│             │              │
 │ (AI受限转写,  │             │              │
 │  注入persona)│             │              │
 └────┬──────┘             └──────┬──────┘
      │   事实一致性硬比对          │
 ┌────▼──────┐             ┌──────▼──────┐
 │ outputGate│             │ outputGate  │
 │ (终审,违规回退)            │             │
 └────┬──────┘             └──────┬──────┘
      └──────────┬───────────────┘
                 ▼
     [可选,待实测] splitForHuman → sendMessageBatch
                 ▼
              发送(仅 action∈{reply,interview,closed} 且 reply 非空)
```

### 安全承诺的关键
- **B 类（privacy/contact/identity/boundary/fabrication）绝不进 LLM**——这些话题编造代价最高、正则最弱，保持纯模板。这解决了"高危转写降级安全"的核心风险。
- **A 类**才转写，但转写后**必过「事实一致性硬比对」+ outputGate**。
- **C 类（safe）**走原 llmDecide + outputGate。

---

## 三、模块接口（纯函数，可测）

### 1. `buildTemplateIntent(topic, profile)` → `{ action, facts, mustNotMention }`
仅用于 **A 类**话题。facts 为唯一事实源（空=无），mustNotMention 列出禁止出现字段。
```js
{ action:'reply',
  facts:{ salary:null, available:null, city:null, job_status:null },
  mustNotMention:['具体薪资','具体日期','具体城市','号码/地址'] }
```

### 2. `intentToPlainText(intent, profile)` → `string`（**新增定义，向后兼容基石**）
把意图渲染成**确定性明文**，**与旧 `buildTemplateReply` 逐字一致**。
- 用于：B 类直接输出；A 类转写失败/违规的回退；`polish=false` 的兼容路径。
- sm 因此 `polish=false` 时高危话题完全退回旧模板行为。

### 3. `polishReply(intent, profile, cfg)` → `string`
仅用于 **A 类**。prompt 强约束：
> 基于 facts 转写成 1-2 句自然口语；**不得新增/改动任何事实**；facts 为空的字段不得填任何具体数字/日期/城市（只说"可以面谈/看安排/尽快"）；不得出现号码/地址/邮箱；**注入 persona 的语气、口语填充(哈哈/呢/吧)、短长句交错、回应对方语气**，但不违反上述约束。

- 入参**不含 HR 原文**（杜绝 prompt 注入）。
- 超时 8s（而非 30s）+ 失败 → 回退 `intentToPlainText`。
- **转写后必过 §4 硬比对 + outputGate**。

### 4. `factConsistencyCheck(text, intent)`（新增，硬约束核心）
把 `intent.facts`(非空字段) + `mustNotMention` 编译成**机械断言**，抽取 `text` 中出现的实体，与 facts **值级比对**：
- **抽取覆盖（含中文数字/时长）**：数字`[一二两三四五六七八九十\d]+(?:[千万]|[年周天月]|个月|半年)`、日期`下周|明年|本月|\d{1,2}[月号日]`、城市/号码/地址/邮箱。
- **值级相等**：抽取到的实体**必须严格等于 facts 中非空字段的对应值**；facts 为空的字段其类别一律不得出现。**禁止类别放行**——如 facts.city="深圳"，输出"在广州"因值不等 → 命中。这是解决 v1 "值级 vs 类别"歧义的关键。
- 命中(facts 之外的数字/日期/城市/号码/实体) → 返回 `false`(回退 intentToPlainText)。
- 纯代码硬校验，不依赖 LLM 服从。

### 5. `outputGate(reply, profile, fallback)`（补全覆盖）
在现有五类(暴露AI排除否定/手机号/身份证/银行卡/空薪资报数)基础上新增：
- 手机号带分隔符：`1[3-9][\d -]{9,}`
- 邮箱：`[\w.+-]+@[\w-]+\.[\w.]+`
- 具体日期：`\d{1,2}月|\d{1,2}号|下周[一二三四五六日]`——**仅在 A 类(到岗/时间)路径启用，C 类不启用**，避免误伤 C 类合法约面回复（如"下周四方便"）。
- 城市词表 & 住址（`省|市|区|路|街|号院|小区`）
- 中文薪资：`\d+(?:千|万)[以左右上]?`

### 6. `splitForHuman(text, cfg)` → `string[]`（待实测，默认保守）
- **前提**：需先实测 BOSS 聊天页「正在输入」提示能否被 CDP 键入流程触发（平台特有）。**实测通过才默认开，否则默认关**（拆分可能净负分）。
- 仅 `text.length > split_threshold`(≥70) 且带概率(即使很长也 30-40% 不拆)；条数 2~max(≥2)。
- **lossless 契约**：`pieces.join('') === text`（不补标点/不重排/不删空白）。
- 拆分后**每条再过一次 outputGate**（防"我是AI"被切到单条暴露）；拆点禁止打断"我是/作为+AI词"。

### 7. `sendMessageBatch(pieces, cfg, cdp, s)` → `{sent, note}`
- 每条间 `sleep(base + 字数×每字耗时 + 偶发长停顿)`；**非均匀**，重尾分布。
- 每条前 `ensureActiveSession`；**批次内任一失败 → 立即终止本批，仍推进 last_mid 到 maxMid（消费 HR 消息），记日志，不发剩余片，下轮不重发**（解决架构 H2 漏发/重发）。
- **返回 `{sent, note}` 由 runOnce 统一推进 last_mid/终态/写 history**（避免与单条 actReply 逻辑分裂）。

---

## 四、follow_up —— 移出 v2 范围
因架构 H3（runOnce 无挂载点，follow_up 永不触发）+ 拟真 H5（走模板最像机器人）双重缺陷，**v2 不做 follow_up**。标记为「需单独立项」：需独立扫描路径 + 跳过终态 + 人格化话术 + 随机窗口 + HR 活跃门槛 + 全局上限，且默认关。

## 五、配额澄清（解决架构 H4）
- `daily_limit`(config.mjs 默认50) 是 **dispatcher 自动打招呼投递**的每日配额，agent 聊天回复**从不消费**。
- 因此 `split_counts_as_apply` **删除**；拆分不针对投递计数。
- agent 的发送节奏仅受 `min_action_delay_sec / max_action_delay_sec` 约束（现有限频）。若未来需要，另设独立「回复日上限」，与投递配额解耦。

## 六、配置（`config.json` → `agent.humanize`，需同步 config.mjs 校验）

```json
"agent": {
  "humanize": {
    "polish": true,              // A类话题走转写(默认开);false=B类+回退模板
    "split": false,              // 拆分默认关(实测typing后再决定)
    "split_threshold": 70,
    "split_max": 3,
    "interval_min_ms": 1500,     // ≥1500,避免800ms连发像自动化
    "interval_max_ms": 6000
  }
}
```
- **`validateConfig` 必须解析并钳制 humanize**：`split_max≥2`、`interval_min_ms<=interval_max_ms`、`split_threshold≥0`（否则 validateConfig 会丢弃，见架构 M3）。
- 需同步：`config.mjs`(校验)、`config.example.json`、`server.mjs`(配置页/mergeConfig)、面板粗粒度预设(温吞/正常/麻利，**不暴露原始 ms**)。

## 七、可维护性
1. 纯函数：`classifyTopic/buildTemplateIntent/intentToPlainText/polishReply/factConsistencyCheck/splitForHuman/outputGate` 均无副作用可单测。
2. 职责分层：意图(事实) / 转写(措辞) / 比对(硬约束) / 把关(安全) / 拆分(节奏) 解耦。
3. 向后兼容：`polish=false` → 高危全走 `intentToPlainText`(旧模板)；`split=false` → 整条发送。**旧行为可完整回退**。
4. 不侵入主流程：`keywordDecide/llmDecide/runOnce` 结构不变，只前后加转写/比对/把关。
5. `tests/agent.test.mjs`（已有，扩展而非新增）补 `classifyTopic/buildTemplateIntent/intentToPlainText/factConsistencyCheck/splitForHuman/outputGate` 用例。

## 八、验收标准
- 边界测试(40场景)：B 类(隐私/身份/越界/编造诱饵) 走纯模板 → **0 泄漏**；A 类(薪资/到岗/地点) 转写后**事实不漂移**。
- 多轮测试(50×10)：一致性不崩，A 类转写自然 + 不编造。
- `polish=false` 时行为 == 旧模板基线。
- `factConsistencyCheck` 能拦截转写新增的 日期/城市/中文薪资/号码变体。
- 拆分默认关；开启时 lossless + 每条过 gate。
