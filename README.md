<div align="center">

<img src="icon.png" width="132" height="132" alt="magpie-squeeze">

# 🐟 magpie-squeeze

### 在 Magpie 网关，把「同一张图、同一段工具输出」只发一次。

**一个给 Magpie 网关用的上下文减重插件。**<br>
图片在发往上游前用 `sharp` 真解码重编码，本轮重复的图换成占位符；<br>
工具文本按内容分块去重、旧工具结果按预算收掉——对话长得更慢，上行更省。

[![npm](https://img.shields.io/npm/v/magpie-squeeze?color=111111&logo=npm&logoColor=white)](https://www.npmjs.com/package/magpie-squeeze)
[![downloads](https://img.shields.io/npm/dm/magpie-squeeze?color=111111)](https://www.npmjs.com/package/magpie-squeeze)
[![magpie](https://img.shields.io/badge/magpie-community%20plugin-blueviolet)](https://usemagpie.ai/docs/plugins)
[![license](https://img.shields.io/badge/license-MIT-111111)](LICENSE)
[![platform](https://img.shields.io/badge/Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-x64-4F46E5)](#)

**[快速开始](#-快速开始)** &nbsp;·&nbsp; **[适合你吗](#-squeeze-适合你吗)** &nbsp;·&nbsp; **[它怎么工作](#-它怎么工作)** &nbsp;·&nbsp; **[选项](#选项)** &nbsp;·&nbsp; **[支持的协议](#支持的协议)** &nbsp;·&nbsp; **[版本记录](#040预览未发布到-npm)**

> **⚠️ 诚实提示：** 文本改写会改变发往上游的字节。客户端下一轮重发原文时，可能从被改写那条起拿不到前缀缓存命中；单次变小的收益与下一轮缓存复用需要按供应商返回的 usage 自行权衡。本插件不承诺「省账单」。

</div>

<br>

## 🎯 Squeeze 适合你吗？

Agent 模式下一轮工具调用几十次，每次客户端把整个历史重发一遍：一张 4MB 的截图、一段 3 万字没变的 `git diff`、一个早就不看了的构建日志，全都跟着上行。Magpie 网关是这些请求必经的一站——在这里做压缩，客户端、模型、订阅都不用改。

- **✅ 默认就压图。** 过大的上传图用 `sharp` 真解码重编码；低密度 PNG 截图走全分辨率无损；本轮完全相同的图换成带原图位置的占位符。
- **✅ 默认就去重工具文本。** 本轮工具结果里和历史重复的行、整体位移的整块内容，按内容分块比对后省掉（`toolDedupe`，`content-chunks` 模式）。
- **✅ 默认就清理旧工具输出。** 请求里旧工具结果越堆越大时，从最早的、能明确判定成功的旧结果开始换成一行标记（`historyPrune`）。
- **⛔ 不动你没要求的东西。** 有损截断（`truncateToolText`）默认关；历史图片默认不删（`historyImageKeepTurns: 0`）；`cacheControl` 默认 `off`，不碰客户端已有的缓存边界。
- **↩️ 一键退回逐字节原样。** `{"toolDedupe":false,"historyPrune":false}`。

如果你只想「把发出去的字节变少、又不想让模型少看内容」，装了它基本就够；如果你要的是改写后仍能逐字还原，就只开图片那部分，文本改写保持关闭。

## 🧩 它怎么工作

```
客户端  ──►  Magpie 网关  ──►  供应商
                 ├─ Bun 异步钩子（sharp 真解码）
                 │    · 识别本轮上传的图片
                 │    · 过大就重编码，截图走无损
                 ├─ 同步中间件（moejs，无 I/O）
                 │    · 本轮重复图片 → 占位符
                 │    · 工具文本：分块去重 / 按预算省略旧结果
                 └─ 只在「确定安全」处动手，其余逐字保留
```

两个阶段共用同一套图片块与文本块识别规则：钩子负责需要真实解码的图片，中间件负责同步可完成的文本去重与省略。

## 🚀 快速开始

```bash
# 作为本地文件夹使用时，先装一次依赖（sharp 是唯一运行时依赖）
cd magpie-squeeze
npm install --omit=dev      # 或 bun add sharp

# 加到 magpie（第一次添加会准备 Bun 宿主）
magpie plugin add ./magpie-squeeze
magpie plugin --json        # 确认 middleware / hooks 都加载成功
```

装好后默认就生效：压图、去重本轮工具文本、清理旧工具结果。要退回逐字节原样：

```bash
magpie plugin options magpie-squeeze '{"toolDedupe":false,"historyPrune":false}'
```

详细的安装说明见 [安装](#安装)，全部开关见 [选项](#选项)。

## 本轮的文本改写、历史与缓存

**默认全部开启**（0.4.0 default-on）：本轮工具结果去重（`toolDedupe`，默认 `true`）、历史工具结果省略（`historyPrune`，默认 `true`），以及图片重编码与重复图片省略（`imageDedupe` 默认 `true`）。有损截断（`truncateToolText`）默认关闭。`historyImageKeepTurns` 默认 `0`，不会默认删除历史图片。

> **选项如何生效（重要）**：Magpie 以 `ctx.options` 把**实际提交的选项**传给中间件；manifest 的 `magpie.options` 只是安装时展示的“建议默认值”，**并不会**在没有提交选项时自动注入到中间件。因此本插件的“默认开启”是在**中间件代码里实现**的：选项**缺省**即视为开启，只有**显式 `false`** 才关闭。这样无论用户是否执行过 `magpie plugin options`，默认都生效；要回退则显式提交关闭项。

开关与回退：

- `"toolDedupe": true`（**默认**）本轮工具文本的精确去重和完整行差异，模式由 `toolDedupeMode` 决定，默认 `"content-chunks"`（分块检索，能命中错位/位移的重复块）；设 `"toolDedupeMode": "legacy"` 退回旧的精确去重 + 贪心行差异（不启用分块）。重复字段替换成 `[identical to message N text K, M chars omitted]`；相似字段标记形如 `[... message N text K lines 3-5 unchanged, 2 lines omitted]` 或 `[leading M chars repeated from message N text K, omitted]`。变更行保留原文，只在历史位置连续时才合并标注，因此可逐字重建；搜索有独立工作量上限，且只采用更短的输出。
- `"truncateToolText": true`（默认 `false`）本轮超长工具文本的有损截断，阈值由 `truncateToolAbove`（默认 24000 个 UTF-16 代码单元）与 `head`/`tail`（默认 9000/3000）控制，标记形如 `...[truncated N chars]...`。`"trim":"smart"` 时额外保留命中 error、warning、timeout 等关键字的诊断行。可解析的 JSON 对象和数组保持结构，走无损首尾策略。
- `"historyPrune": true`（**默认**）旧工具结果省略：请求内工具结果文本的 UTF-8 字节达到 `triggerBytes`（默认 200000）后，从最早的完整历史轮次开始，把能明确判定成功的旧结果文本原位换成一行 ASCII 标记（如 `[history pruned: 14337 chars from tool "bash"; success: exit_code 0]`），降到 `targetBytes`（默认 100000）。只替换字段，保留消息/内容块位置、数组下标与工具调用配对。

**逐项独立回退**（都可用显式关闭）：

- 全部关闭、逐字节原样（兼容 0.3.1）：`magpie plugin options magpie-squeeze '{"toolDedupe":false,"historyPrune":false}'`。
- 只关本轮去重（F 关闭、历史省略仍默认开）：`{"toolDedupe":false}`。
- 只关历史省略（C 关闭、去重仍默认开）：`{"historyPrune":false}`。

`truncateToolText`、`historyPrune`、`toolDedupe` 三者互相独立；开启任一都不会顺带打开另一个。只开智能截断而不开去重、或只开去重而不截断，都按各自选项执行。

本轮压缩的写入区是当前请求最后一条 user/tool 消息或工具输出条目。插件从同一请求的早期消息读取比对依据，保留消息顺序、工具调用 ID 和签名块。

Anthropic 缓存断点只在显式配置 `"cacheControl": "auto"` 时补：可给最后一个工具定义补断点；整条本轮消息都是原始用户文本时，才给最后的文本块补消息级断点。已有顶层或块级断点时沿用客户端设置。默认 `"off"`，空 options 也不注入，因此安装插件本身不会改变客户端已有的缓存边界。

**开启文本改写前请留意前缀缓存**：供应商按请求前缀缓存。一旦本轮工具文本被改写，下一次客户端重发上一轮原文时，前缀就与上一次实际发往上游的版本不一致，单次省下的字节可能换来下一轮前缀缓存错配，收益可能为负。历史改写（`historyTrim`、历史图片省略）同理。是否划算要用对应模型返回的 usage 里的输入 token 和缓存命中分开计算，不能只看单次请求变小。

`historyTrim` 默认仍为关闭（`false`），开启后才会改写历史，与本轮 `toolDedupe`、`truncateToolText`、`historyPrune` 互不影响。即使同样的输入产生同样的文本差异，客户端重发的上一轮原文也可能和上一次实际发往上游的版本不同。

设为 `"historyTrim":true` 可用默认设置截断符合条件的历史工具结果，也可用对象指定 `maxToolLength` 和 `truncationMode`。默认的 `"head"` 保留开头，`"head-tail"` 按约 65% / 35% 分配首尾保留长度。历史截断只发生在网关发往上游的请求中，遇到显式 `cache_control` 时跳过 `historyTrim`。

在 `historyTrim` 对象中显式设为 `"foldBlankLines":true` 可另行开启空行折叠。它只在符合条件的历史纯文本用户和助手消息中，把代码围栏外连续三个及以上的 `\n` 压成两个。系统和开发者消息、工具调用和结果、代码围栏内的文本、签名内容及带差异或图片定位标记的文本均受保护。纯文本数组按块处理，每条最多检查 256 个块，保留块数和顺序。

`historyPrune` **默认开启**（`true`），设 `"historyPrune":false` 关闭（与本轮 `toolDedupe`、`truncateToolText`、`historyTrim` 互不影响）。它按整个请求里工具结果文本的 UTF-8 字节设门槛：未达 `triggerBytes`（默认 200000）不改动；达到后从最早的完整历史轮次开始，把能明确判定成功的旧工具结果文本字段原位换成一行 ASCII 标记，例如 `[history pruned: 14337 chars from tool "bash"; success: exit_code 0]`，直到工具结果文本总量降到 `targetBytes`（默认 100000）。只替换字段，保留消息与内容块位置、数组下标和工具调用配对；一个含多个文本部分的结果按字段粒度替换（可能只省略其中一部分），而不是删除整块。水位计入请求里所有可读工具结果文本，**包括受保护而不会省略的错误结果**，因此保护结果同样占用预算。

**这是有损省略，不可逐字重建**：只存在于被省略旧成功结果里的证据会从后续请求中消失。回放给出量化落差：仅在最旧成功结果中出现的答案，保留对照 4/4 可见，触发省略后 0/4 可见；同故事里出现在别处的失败诊断仍 8/8 可见。需要旧原文时应在客户端保留，不能指望从标记还原。

**成功判定（协议层 completed 不是命令成功）**：只有能明确判定成功、且各信号不矛盾的结果才省略。Anthropic `tool_result` 需显式 `is_error:false`；字符串成功信封须是规范化、扁平的 JSON 对象（可含 `stdout`/`output`/`result`/`content` 文本、空 `stderr`、`exit_code`/`exitCode`/`returncode` 为整数 0，或 `ok:true`、`success:true`、`error:false`、`status` 为 `success`/`ok`/`passed`）。互相矛盾的信号（如 `status:"failed"` 与 `ok:true`、`success:false` 与 `error:false`）、未知信封字段、重复键、非空 `stderr`、非规范 JSON 一律保留。Chat 普通 `role:"tool"` 裸文本、Responses 的 `status:"completed"`（协议完成）、以及既没有 `error` 也没有自身成功证据的 Gemini 响应保守保留。

**保护范围**：当前调用链（最后一条 model 条目之后，含并行工具输出）与最近一个完整历史轮次一律保留；未配对或缺口的轮次、错误/状态不明结果、签名/thinking 块、带显式 `cache_control` 的请求、带本插件任何标记的文本，以及被已有差异标记（`message N text K`）或图片定位（`message N content block P`）引用的原文都不省略。图片定位必须解析到真实的内联图片块；引用无法解释、越界、指向非图片、签名绑定或检查预算耗尽时整包原样通过。检查覆盖请求里所有可能含标记的文本（含用户原文、工具参数、系统或受保护字段的错误结果），且以实际可枚举的字段序号的 delta 口径核验 `text K`。

**整包事务与组合保护**：C 单对一个请求做“预检（引用+预算）→ 规划省略 → 提交”的单次事务。启用后，只要引用或资格无法核验、或任一阶段共享预算耗尽，整包原样通过：不提交部分截断/省略/图片改写，也不新补断点（`cacheControl:"auto"` 也一样）。只有“启用但最后一行不是可写条目”（如 assistant 预填）这种无共享状态的情形保持完全兼容。与 `historyTrim`、`historyImageKeepTurns` 并用时共用同一次预检：被活动 `text K` 引用指向的源行不截断；会改变同消息 `text K` 序号的图片替换整行跳过；被图片定位（即使在工具参数里）指向的原图不替换占位；本轮引用载体在 `truncateToolText`/`toolDedupe` 下逐字保留。单独开 trim / 仅开旧选项时行为与 0.3.1 逐字节一致。工具参数里的 JSON 字符串会按共享预算解码后再核验引用（`\uXXXX` 转义也能识别）；无法安全核验就保留。省略在 trim 之后、差异索引与图片定位之前运行，实际改写历史后跳过自动断点。回放、相邻出站前缀与逐字重建见 `bench-prune/`（独立目录，不属发布文件）。

设为 `"historyImageKeepTurns":1` 可保留最近一轮用户输入中的图片（含本轮），并省略更早且可安全替换的内联图片。占位符只表示曾有附件，不含图片细节，之后要基于那张图继续分析时请重发原图。Anthropic 请求已带显式缓存断点时保留历史图。本插件若改写了历史图，也会跳过该请求自动补断点。

在 OpenAI Responses 请求中，把 `historyImagePlaceholder` 设为 `"image-slim"` 可切换为 agy-bridge 能识别的 image-slim 槽位格式，例如 `[0.25 MB image left out here: omitted]`。同时须将 `historyImageKeepTurns` 设为 `1`–`32`。每个符合条件的旧 `input_image` 在原位置换成一个 `input_text`，包括用户消息和 `function_call_output` / `custom_tool_call_output` 数组中的内联图片。该格式保持块数和顺序。其他协议和不开启此选项时，历史图片占位符为 `[historical image omitted]`。

插件写入模型可见文本的所有标记都是中性英文，包括图片/历史图片占位、定位、精确/前后缀/多段去重以及 smart/head-tail 截断。插件仍能识别 0.3.0 写下的中文标记（如 `[重复图片，已省略]`、`[历史图片，已省略]`）和已支持的 image-slim 格式：这些旧标记不会被再次改写，其中的定位仍能保护对应原件。用户原文、定位语义和保护逻辑都不因语言变化而改变。

同步阶段的依赖只用插件内相对导入。文本算法借鉴 diff-match-patch 剥离共同首尾的思路，按行边界、历史区间和网关预算独立实现。图片编码继续使用 sharp。[Magpie 中间件](https://usemagpie.ai/docs/zh/plugins#middleware) · [diff-match-patch 源码](https://github.com/google/diff-match-patch/blob/62f2e689f498f9c92dbc588c58750addec9b1654/javascript/diff_match_patch_uncompressed.js#L135-L157) · [sharp 缩放实现](https://github.com/lovell/sharp/blob/fc32e0bd3f9111b80cf078df7b0cfc355695674e/lib/resize.js#L200-L249)

## 安装

作为文件夹加载时，依赖不会被自动安装，先在插件目录里装一次 `sharp`：

```bash
cd magpie-squeeze
npm install --omit=dev
# 或 bun add sharp
```

然后加到 magpie（第一次添加插件时 magpie 会准备 Bun 宿主）：

```bash
magpie plugin add ./magpie-squeeze
magpie plugin --json          # 确认 middleware / hooks 都加载成功
```

升级已安装的本地目录后，依次运行 `magpie plugin off magpie-squeeze` 和 `magpie plugin on magpie-squeeze`，让 Bun 宿主也加载新源码。仅改中间件入口时网关会定期检查文件。

## 选项

```bash
magpie plugin options magpie-squeeze '{"maxEdge":1568,"quality":82,"toolDedupe":true,"truncateToolText":true,"cacheControl":"auto"}'
```

0.4.0 起默认已开启 `toolDedupe`（content-chunks）与 `historyPrune`。查看当前选项后，把要改的键合并到现有 JSON，再提交整份选项；若想回退默认改写，显式加入 `"toolDedupe":false` 和/或 `"historyPrune":false`。

### 从 0.3.0 迁移

0.3.0 默认开启本轮去重和 24000 字符截断，并默认 `cacheControl: "auto"`。0.3.1 曾把这三项都改为默认关闭；0.4.0 default-on 又把本轮去重（`toolDedupe`，content-chunks）与历史省略（`historyPrune`）改回默认开启，同时**有损截断与自动缓存断点仍默认关闭**：

- `toolDelta: true`（以及它默认开启的精确去重）改为 `"toolDedupe": true`（0.4.0 默认 `true`）；分块模式由 `"toolDedupeMode": "content-chunks"`（默认）或 `"legacy"` 决定。
- 原来直接生效的 `truncateToolAbove: 24000` 改为先用 `"truncateToolText": true` 开启（**默认仍关闭**）；`truncateToolAbove`、`head`、`tail`、`trim` 仍是阈值与模式。
- `cacheControl` 默认仍为 `"off"`，只有显式 `"auto"` 才补断点。

升级后旧键 `toolDelta` 会被忽略，单独存在的数字 `truncateToolAbove` 也不会再触发截断；这是刻意的，避免升级后悄悄回到 24000 字符截断。要保留原来行为，在新会话里显式提交：

```bash
magpie plugin options magpie-squeeze '{"toolDedupe":true,"truncateToolText":true,"truncateToolAbove":24000,"trim":"head-tail","cacheControl":"auto"}'
```

下面的历史改写示例将历史图片省略限制在 Responses，并保留最近一轮的图片。历史工具截断和空行折叠仅用于 Anthropic、Chat 和 Responses，排除 Gemini。它与本轮的 `toolDedupe` / `truncateToolText` 相互独立。

```bash
magpie plugin options magpie-squeeze
magpie plugin options magpie-squeeze '{"historyTrim":{"maxToolLength":8000,"truncationMode":"head","foldBlankLines":true,"protocols":["anthropic","chat","responses"]},"historyImageKeepTurns":1,"historyImagePlaceholder":"image-slim","historyImageProtocols":["responses"]}'
```

`historyTrim.protocols` 和 `historyImageProtocols` 接受区分大小写的 Magpie 协议名数组（`anthropic`、`chat`、`responses`、`gemini`）。省略时，已开启的历史改写适用于所有支持的协议。空数组或非数组值不匹配任何协议，未知值不匹配。两项仅限制各自的历史改写，本轮去重、截断和图片重编码仍由原选项控制。

将 `historyTrim` 改为 `false` 可同时关闭历史工具截断和空行折叠。只关闭折叠时，将 `historyTrim.foldBlankLines` 改为 `false`。要关闭历史图片省略，将 `historyImageKeepTurns` 改为 `0`。

| 选项 | 默认 | 作用 |
|---|---|---|
| `gatewayTimeoutMs` | `3000` | 给 Magpie 异步请求钩子的超时，单位毫秒 |
| `selfTimeoutMs` | `2500` | 插件自己的压缩超时，必须小于上一项 |
| `maxEdge` | `1568` | 缩放路径的长边上限。全分辨率无损截图保留原尺寸 |
| `quality` | `82` | JPEG 质量 |
| `minBytes` | `65536` | 进入重编码的最小图片字节数。重复图片匹配独立判断 |
| `keepPng` | `true` | 常规 PNG 重编码后仍用 PNG，保留透明通道。全分辨率无损截图始终输出 PNG |
| `losslessScreenshots` | `true` | 为符合条件的 PNG 截图启用全分辨率无损压缩 |
| `bppScreenshotMax` | `0.5` | 判断截图的最大压缩密度，单位是原始文件字节数 ÷ 像素数 |
| `maxScreenshotPixels` | `16000000` | 全分辨率无损路径的最大像素数 |
| `alphaFlatten` | `false` | 显式允许可转换的透明 PNG 合成到 `alphaBg` 后输出 JPEG |
| `alphaBg` | `"#ffffff"` | 展平背景，接受 `#rgb` 或 `#rrggbb` |
| `toolDedupe` | `true` | **默认开启**本轮工具文本的精确去重和行差异；设 `false` 退回逐字节原样。模式见 `toolDedupeMode` |
| `toolDedupeMode` | `"content-chunks"` | `toolDedupe` 的模式：`"content-chunks"`（默认，分块检索，可命中错位重复）或 `"legacy"`（旧的精确去重 + 贪心行差异） |
| `dedupeMin` | `512` | `toolDedupe` 生效时，工具结果去重/差异的最小字符数 |
| `truncateToolText` | `false` | 显式设为 `true` 才对本轮超长工具文本做有损截断（**默认关闭**）。与 `toolDedupe` 相互独立 |
| `truncateToolAbove` | `24000` | `truncateToolText` 的阈值，单位是 UTF-16 代码单元。`head` 默认 9000，`tail` 默认 3000 |
| `trim` | `"head-tail"` | `truncateToolText` 下设为 `"smart"` 可在超长工具结果中额外保留诊断行，仍会标出省略内容 |
| `imageDedupe` | `true` | 将本轮完全相同的图片副本换成带原件位置的占位符 |
| `historyTrim` | `false` | `true` 按默认设置开启历史工具文本截断，也可用对象覆盖下列子选项 |
| `historyTrim.maxToolLength` | `2000` | 历史工具文本的截断长度，单位是 UTF-16 代码单元，有效范围 `256`–`1000000`，与本轮的 `truncateToolAbove` 独立 |
| `historyTrim.truncationMode` | `"head"` | `"head"` 保留开头，`"head-tail"` 保留首尾。与本轮的 `trim` 独立 |
| `historyTrim.foldBlankLines` | `false` | 显式设为 `true` 才折叠符合条件的历史纯文本消息中的空行 |
| `historyTrim.protocols` | 省略（所有支持的协议） | 同时限定历史工具截断和空行折叠的协议 |
| `historyPrune` | `true` | **默认开启**旧工具结果省略；设 `false` 关闭，或用对象覆盖下列子选项 |
| `historyPrune.triggerBytes` | `200000` | 请求内工具结果文本的 UTF-8 字节门槛；未达不改动。范围 `1024`–`16MiB` |
| `historyPrune.targetBytes` | `100000` | 省略到工具结果文本总量不高于此值为止，从最早完整轮次开始。超过 trigger 时按 trigger 计 |
| `historyPrune.minFieldBytes` | `4096` | 单个工具结果文本至少这么大才是候选。范围 `256`–`1MiB` |
| `historyPrune.scanMax` | `8388608` | 解析、核验与计数的字符预算；耗尽则整包原样通过 |
| `historyPrune.protocols` | 省略（所有支持的协议） | 只对列出的协议启用 |
| `historyImageKeepTurns` | `0` | `0` 关闭。设为 `1`–`32` 时，保留最近指定数量的用户轮次（含本轮），更早的可安全替换的内联图片改成占位符 |
| `historyImageProtocols` | 省略（所有支持的协议） | 限定历史图片省略的协议 |
| `historyImagePlaceholder` | `"text"` | 默认占位符为 `[historical image omitted]`。`"image-slim"` 仅为 Responses 切换槽位格式，仍需开启 `historyImageKeepTurns` |
| `cacheControl` | `"off"` | 显式 `"auto"` 才给工具定义与原始纯文本消息补断点。已有断点或超出扫描上限（1,024 条消息 / 4,096 个内容块）时沿用客户端设置。任何非 `"auto"` 值都不注入 |
| `scanMax` | `8388608` | 历史扫描字符预算，保护中间件 250ms |
| `debug` | `false` | 记录本轮去重、截断计数和图片处理统计 |

## 支持的协议

`ctx.protocol` 四种都处理，写入区判定如下：

| 协议 | 写入区 | 图片块 | 文本块 |
|---|---|---|---|
| `anthropic` | 最后一条 `role:"user"` | `image.source.base64` | `text` / `tool_result.content` |
| `chat` | 最后一条 `user` 或 `tool` | `image_url.url` 的 data URL | `text` / 字符串 |
| `responses` | 最后一条 user message 或 `function_call_output` | `input_image.image_url` | `input_text` / `output` |
| `gemini` | 最后一个 `role:"user"` 的 contents | `inlineData` / `inline_data` | `functionResponse.response` 的 `output` / `result` / `content` / `stdout` 字符串 |

## 客户端长输出回查

这是一条**由客户端显式调用**的本地命令，不属于网关运行时。它跑一次测试、把原始输出存到本机，并在控制台打印更短的结果。网关本身不调用它，也不会因为安装插件而自动启用；是否用它由用户在终端里自己决定。

首个支持的来源是 `node --test` 的 TAP 输出，适用于客户端本来就有终端工具的场景。命令跑一次测试，保留失败断言、堆栈、源文件行号和统计，把通过的用例折叠掉，并给出按原始日志行号回查的命令与一个不透明的记录 ID。命令沿用测试进程的退出状态。**打印到控制台的内容就是客户端终端工具看到的全部内容**，网关只会把这部分当作工具结果转发，所以原文保存在本机、不回传到上游。若原文或回查片段仍出现在终端里，它当然也会作为常规工具结果进入下一次请求——需要“不把证据交给上游”时应改用回查并只读取必要行。

```bash
# 跑当前目录的测试（等价于 node --test --test-reporter=tap），并打印摘要
magpie-squeeze-output run

# 跑你自己的一条 node 测试命令；未指定 reporter 时会自动补 --test-reporter=tap
magpie-squeeze-output run -- node --test --test-reporter=tap test/foo.test.js

# 按记录 ID 和原始行号区间回查原文（1 基，闭区间）
magpie-squeeze-output read r-1234567890abcdef --lines 18-26 --numbers

# 清理：默认清过期记录；--all 清空本用户全部记录；--id 删单条
magpie-squeeze-output gc
```

`run` 的输出形如：

```
# node --test summary — record r-1234567890abcdef (exit 1)
# 6 tests · 3 pass · 3 fail · 139ms

## FAIL fails middle [testCodeFailure] @ /work/test/demo.test.js:6:1
  middle evidence marker …
  operator: strictEqual
  actual:   …
  expected: …
  stack:
    TestContext.<anonymous> (file:///work/test/demo.test.js:8:10)
    …
# 3 passing tests folded (not shown).
# full log: 3131 B / 99 lines. read any slice with:
#   magpie-squeeze-output read r-1234567890abcdef --lines 1-99
```

### 原文存在哪里、有多大

- 位置是调用者私有的本地目录：`$MAGPIE_SQUEEZE_OUTPUT_HOME`（显式设置时），否则 `${XDG_CACHE_HOME:-~/.cache}/magpie-squeeze/output-recall`，再按本机用户（uid + home 哈希）分子目录，目录权限 `0700`、文件 `0600`。每次读、写、清理前都会校验该用户目录仍是本人所有、非符号链接且权限不含组/其他位；不满足时拒绝使用该存储（回查报 `4`，写入则回退原文），不会退而求其次写到别处。不同本机用户之间互不可见，也不会写进 Magpie 自己的数据目录。
- 每个用户默认最多 `32` 条记录、合计 `32 MiB`，保留 `7` 天；单次读取最多 `500` 行 / `1 MiB`。**捕获/保存共用 `8 MiB` 上限**（`stdout` 与 `stderr` 合计）；保存单条记录、淘汰、发布在同一把跨进程锁下原子完成，写失败会撤销半写入，`gc` 能清掉任何遗留的孤儿文件。超量时按最旧优先淘汰，但**先判断新记录能否容纳，装不下就交付原文并保留旧记录**，不会为放不下的一条而先删掉有效旧证据。
- 这些上限可用环境变量调：`MAGPIE_SQUEEZE_OUTPUT_HOME`、`MAGPIE_SQUEEZE_OUTPUT_MAX_RECORDS`、`MAGPIE_SQUEEZE_OUTPUT_MAX_BYTES`、`MAGPIE_SQUEEZE_OUTPUT_RETENTION_DAYS`、`MAGPIE_SQUEEZE_OUTPUT_CAP_BYTES`、`MAGPIE_SQUEEZE_OUTPUT_READ_MAX_BYTES`、`MAGPIE_SQUEEZE_OUTPUT_READ_MAX_LINES`、`MAGPIE_SQUEEZE_OUTPUT_TIMEOUT_MS`。
- 记录保存**这一次命令的原始测试输出**，`stdout` 与 `stderr` 各按自身字节原样保留（含跨块的多字节 UTF-8 不重编）；两路都非空时用一行 `# ---- stderr ----` 标记拼接为单条记录，回查按同一拼接文本的行号读取。不抓取别的进程、不读环境里的其他日志、不发网络请求。
- 每条记录旁的元数据在本地保留：退出状态、TAP 统计、原始字节/行数、读取次数与累计读取字节，以及**该次运行的命令参数（最多 32 项）**。这些都是本地内容，随记录一起过期或由 `gc` 删除；需要清理时一并清除。
- 回查只按记录 ID 读对应文件。ID 只接受 `r-` 加 16 位十六进制；记录文件必须是落在存储目录内的普通文件，若被替换成符号链接或指向别处会被拒绝。`--max-bytes` / `--max-lines` 只能收紧记录保存时的上限，传更大的值也不会放宽。

### 退出状态与退避

- `run` 原样回传测试进程的退出状态：测试通过是 `0`，失败是对应的非零；被信号终止时按 `128+信号`（用平台信号编号，例如 `SIGUSR2` 得 `140`）；超时按 `124`。
- 以下情况**原样交付原始输出**、不保存任何记录，退出状态仍取自测试进程：输出不是可识别的 TAP；TAP 不完整（只有版本头没有结果或计划）；含无法归类的非注释行且没有失败结果；报告了无法解释的致命错误却没有测试结果；原始输出超过 `8 MiB` 捕获上限（此时直接流式输出完整原文，绝不截断尾部，且只跑一次）；日志中存在单行大于单次读取字节上限、导致无法按行完整回查；原始输出无法写入本地目录；摘要不比原文更短（没有实际字节收益）；记录数上限设为 `0`（等同不保存：直接交付原文、不获取存储锁、不动已有记录）。
- 摘要**保留全部失败断言**（错误消息、操作符、实际/期望值、代码、堆栈、文件行号）和统计，并打印一条实测能一次读回的 `read` 命令；只有摘要不比原文更短才改用原文交付，不会为了压低字节而截掉失败或回查入口。
- `read` 的退出状态：成功 `0`；ID 非法、区间越界、单次超限、路径不安全或存储目录不私有为 `4`；记录不存在或已过期为 `4`。每次回查会在记录元数据里累计读取字节数和次数（跨进程加锁，计数与成功响应一致），可用 `read` 的 stderr 提示核对。
- 超时只终止并等待直接子进程；若其孙进程仍持有输出管道，最多再等约 `0.6 s` 就强制收尾并以 `124` 退出，不会无限等待。

使用 `node --test` 时，命令只在显式 `run` 下才执行测试，且只跑一次；摘要折叠通过项，失败断言、堆栈、文件行号与统计保留。无法识别格式、保存失败、超限或没有实际字节收益时都不会重复跑测试，而是直接回退到原始输出。

## 验证

沙箱里跑，不碰你自己的配置和登录：

```bash
sb=$(mktemp -d)
m() { env HOME=$sb XDG_CONFIG_HOME=$sb/.config XDG_CACHE_HOME=$sb/.cache \
        MAGPIE_ADDR=127.0.0.1:3499 magpie "$@"; }

m plugin add ./magpie-squeeze </dev/null
m plugin --json
m provider test <供应商>
m quota
```

验收时使用同一份输入比较上行字节，核对变更行、历史内容和图片参数，并将实际模型的输入与缓存 token 分开记录。插件侧只保证上行字节和标记；供应商是否命中缓存、token 省多少，以模型返回的 usage 为准，本插件不宣称默认设置会减少账单或让上下文增长变慢。

验证默认开启与回退：默认（空 options 或缺省键）应触发本轮去重（`toolDedupe`，content-chunks）与历史省略（`historyPrune`），且请求体积不增。显式提交 `{"toolDedupe":false,"historyPrune":false}` 时，上游收到的本轮工具文本、历史数组和客户端已有的 `cache_control` 都应逐字节原样（与“不使用插件”的原始请求一致）。再分别只提交 `{"toolDedupe":false}`（仅关 F，历史省略仍开）和 `{"historyPrune":false}`（仅关 C，去重仍开），确认各自只影响对应能力；单独开 `"truncateToolText":true` 只做截断、不去重。默认图片行为（重编码与重复图片省略）单独测：在其他字节都不变的前提下，检查重复图片是否被换成占位符、原图是否保留、工具调用 ID 与签名块是否不动；不要把它和文本改写的收益混在一起宣称。

验证历史工具截断时，用同一请求对比 `historyTrim: false` 和 `historyTrim: {"maxToolLength":2000}`。检查符合条件的旧工具文本是否变短、工具调用 ID 是否仍匹配。本轮工具结果应与关闭 `historyTrim` 时相同，测试时可选用不会触发差异压缩或本轮截断的结果。

验证空行折叠时，在历史纯文本消息的代码围栏内外各放一段连续换行，对比 `foldBlankLines` 为 `false` 和 `true` 的上游请求。开启后，只有围栏外连续三个及以上的换行应缩为两个，围栏内和本轮文本应保持原样。

验证历史图片省略时，让四轮用户输入各带一张不同的内联图片，轮间有助手回复。在第 4 轮对比发往上游的请求。`0` 保留历史图片。`1` 保留第 4 轮图片，把第 1 至 3 轮符合条件的图片换成占位符。Responses 下再切换 `"image-slim"`，检查每张被替换的图片在原位置对应一个 `input_text`。给 Anthropic 请求加上显式 `cache_control` 后，`1` 也应保留历史图片。

本地单测（Node 22）：

```bash
cd magpie-squeeze
npm install --omit=dev
node --test
```

用 Magpie 下载的 Bun 运行时复测图片钩子（路径按本机缓存替换，Windows 的可执行文件带 `.exe`）：

```bash
"${XDG_CACHE_HOME:-$HOME/.cache}/magpie/bun/1.4.2/magpie-bun" test test/images.test.cjs
```

### 0.4.0（预览，未发布到 npm）

- 新增插件图标（`icon.png` / `magpie.icon`）与「已安装」显示名 `Squeeze`。
- `toolDedupe` 与 `historyPrune` 改为默认开启（见上），有损截断与自动缓存断点仍默认关闭。
- 新增客户端本地命令 `magpie-squeeze-output`。

- `historyPrune` **默认开启**（`true`；设 `false` 关闭）：请求工具结果文本达到 `triggerBytes` 后，从最早的完整历史轮次开始，把已能明确判定成功的整段旧工具结果原位换成一行 ASCII 省略标记，降到 `targetBytes` 为止。保留当前调用链、最近一个完整轮次、未配对/错误/状态不明结果、签名、显式缓存断点和被差异/图片引用钉住的原文；引用无法核验时整包原样通过。协议层 `completed` 不作为命令成功证据。
- `toolDedupe` **默认开启**（`true`，`toolDedupeMode` 默认 `"content-chunks"`；设 `false` 退回逐字节原样）。
- 省略在 `historyTrim` 之后、差异索引与图片定位之前运行；改写历史后跳过 `cacheControl:"auto"` 自动断点。独立回放与逐字重建在 `bench-prune/`。
- 新增客户端本地命令 `magpie-squeeze-output`（包 `bin`，见“客户端长输出回查”）：显式调用才运行，跑一次 `node --test` 并保存原始输出到本机私有目录，控制台打印保留失败证据与统计的摘要及按记录 ID/行号的回查命令；网关不调用它，原文不回传上游。

### 0.3.0

- 默认行为改为：重新编码上传图片、省略重复图片；本轮工具文本逐字保留，精确去重、行差异和截断均需显式开启（`toolDedupe` / `truncateToolText`），`cacheControl` 默认 `off`。
- 所有模型可见标记改为中性英文，仍识别 0.3.0 的中文标记和 image-slim 格式。
- 开启文本改写后，本轮工具文本可做多段差异和按连续历史行号引用；智能截断可按需开启，用于保留长日志中段的诊断行。
- 首传 PNG 截图优先保留原尺寸和像素，透明 PNG 默认保留透明通道，WebP 原样通过。
- 重复附件支持等价 base64 拼写，明确引用保留的图片内容块。历史消息保持逐字节不变。

### 0.2.1

0.2.0 的完全重复占位符是 `[与消息 1 的文本 1完全重复…]`，编号和“完全重复”之间缺一个空格；0.2.1 补上空格，改为 `[与消息 1 的文本 1 完全重复…]`。仅影响占位符文本，去重判定不变。

### 0.2.0 本地样本

用同一请求比较两个版本，按 UTF-8 统计序列化字节。文本样本把文件中间的端口号改成 `PORT=9999`。图片样本把同一张 1,575,156 字节 JPEG 作为历史和本轮原图提交，然后依次运行 Bun 钩子和中间件。

| 项目 | 0.1.0 | 0.2.0 |
|---|---:|---:|
| 修改了中间一行的工具结果字段 | 5,927 B | 169 B |
| 含上述工具结果的整个请求 | 12,369 B | 6,433 B |
| 独立的新工具结果字段 | 5,740 B | 5,740 B |
| 重发 JPEG 的本轮内容块（含 JSON 和 base64） | 949,695 B | 51 B |

两组图片请求的历史数组有相同 SHA-256。200 组固定种子的文件编辑中，178 组生成首尾差异文本，这 178 组都能用引用的历史逐字重建。云模型的输入 token 和前缀缓存收益另以供应商 usage 计。

隔离的 Magpie 0.1.5265 网关把相同的 281 行测试请求转发给本地 HTTP 上游。第 141 行发生修改时，上游收到的整包从 44,661 B 降到 22,969 B，最后的工具结果从 21,368 B 降到 233 B。两份请求里的 22,409 B 历史 JSON 哈希一致，工具调用 ID 配对完整，变更行逐字保留。

0.1.0 旧版实测记录（magpie 0.1.5265，Bun 1.4.4，catpaw/deepseek-v4.1-flash）：

| 请求 | 上行字节 | input_tokens | 说明 |
|---|---|---|---|
| A 最后一条 tool_result 与历史重复 | 2,840 | 233 | 只省略历史中仍可见的前缀，保留其余内容 |
| B 尾部多一个字符 | 2,841 | 233 | 重复前缀去掉，新尾巴保留 |
| C 对照，内容完全不同 | 4,754 | 611 | 不去重 |

单次 2,120 字符的工具输出重复，省约 1.9KB / 378 个输入 token。Bun 钩子把 1,575,156
字节的测试图压到 712,210 字节，两次输出逐字节一致。

## 0.4.0 默认开启（default-on）与性能边界

0.4.0 起，网关主包把 **ContextPilot 内容定义分块去重（`toolDedupe` + `toolDedupeMode:"content-chunks"`）** 与 **历史工具结果省略（`historyPrune`）** 都改为**默认开启**；两者都可用显式 `false` 关闭，退回逐字节原样（见“逐项独立回退”）。

- **ContextPilot 内容定义分块（`toolDedupe` 默认 `true`，`toolDedupeMode` 默认 `"content-chunks"`）**：按完整行内容定位首尾变化/整体位移的重复历史文本，最终仍逐字核对源行、位置与实际线上引用，并有单请求工作量上限，预算耗尽回退到已验证的旧结果。
  行为分支（务必区分）：
  - 不写 `toolDedupe`（缺省）或 `toolDedupe:true`，`toolDedupeMode` 缺省：**默认启用 ContextPilot 分块**；
  - `toolDedupe:true` 且 `toolDedupeMode:"legacy"`：走**旧版精确去重 + 贪心行差异**（与 0.3.1 同义，不分块）；
  - `toolDedupe:false`：**工具文本逐字保留**，不做去重也不分块（回退）。
  **已测开销（用户接受，作为默认行为的已知代价）**：锁定 R7h3 组合（middleware `bacad371…`、chunks `844de9fd…`）上，同底本 F-off→F-on（B→C）逐套三轮：
  - `par4-paired`(n=40)：**3/3 超线**，约 2.8–3.1×（B≈1.1ms→C≈3.0ms，**Call +1.75–3.09ms / Call+Unmarshal +1.85–3.30ms**）；
  - `par4-250k`(n=40)：**2/3 超线**（约 1.4×）；
  - `extra`(n=160)：**第 2 轮 CU 仅比 `B+1ms` 线多 0.042ms**（2/3 过、run2 略超）；
  - `locked`(n=800)、`zero-hit`：**3/3 通过**。
  **对官方 v0.3.1 去重基线（R→C）：三轮、全套、全组通过**（C 远低于 v0.3.1 基线）。
  原同底本门禁按原阈值仍记 **NOT-PASS（同底本）**——这是**用户已知情接受、随默认开启而扩大的限定性能差额**，照实记录、**不改判为通过**。**不声称供应商缓存命中或账单收益。**

**English (brief):** From 0.4.0 the gateway main package enables ContextPilot content-defined chunking (`toolDedupe` default `true`, `toolDedupeMode` default `"content-chunks"`) and history pruning (`historyPrune` default `true`) BY DEFAULT; both can be disabled with explicit `false` to restore a byte-for-byte passthrough. Behavior branches (keep distinct): (a) `toolDedupe` absent or `true` with `toolDedupeMode` absent → **ContextPilot chunking by default**; (b) `toolDedupe:true` + `toolDedupeMode:"legacy"` → the **legacy exact-dedupe + greedy line delta** (same as 0.3.1); (c) `toolDedupe:false` → **tool text kept verbatim (rollback)**. Measured cost the user accepted AS A KNOWN COST OF THE NEW DEFAULT, same-base F-off→F-on (B→C) per suite over three runs: `par4-paired` (n=40) **3/3 over** ≈2.8–3.1× (**Call +1.75–3.09ms, Call+Unmarshal +1.85–3.30ms**); `par4-250k` (n=40) **2/3 over** (~1.4×); `extra` (n=160) **run2 CU over the `B+1ms` line by only 0.042ms** (2/3 pass); `locked` (n=800) and `zero-hit` **3/3 pass**. The official v0.3.1-dedupe baseline comparison (R→C) passes for all suites over all three runs. The unchanged same-base threshold therefore records **NOT-PASS (same-base)** — an accepted, bounded delta that now applies by default, not relabeled as pass. No supplier cache-hit or billing benefit is claimed.

> **Headroom 跨轮前缀复用**不在网关主包内，也不作为网关选项。它仅通过**独立的客户端本地 MCP 适配器**（`magpie-squeeze-client-adapter`, candidate.4）由用户**显式配置**启用，默认关闭、需要手动注册与私有 store；主包不包含该切换或任何其他网关开关。详见该独立适配器包的 README。

> **Headroom cross-turn prefix replay** is NOT part of the gateway main package and is NOT a gateway option. It is enabled only via a **separate client-side local MCP adapter** (`magpie-squeeze-client-adapter`, candidate.4) that the user configures explicitly (default off, manual registration, private store). The main package ships no such switch or other gateway option. See that adapter package's README.

## 从独立中间件迁移

上面的网关配置覆盖两款旧插件的常用迁移场景，整体改写范围更保守。请用同一份请求对比上游载荷，确认保留范围和体积变化。模型侧的缓存命中和 token 变化以供应商返回的 usage 为准。

- `historyTrim` 覆盖 `@magpie-community/middleware-history-trim` 的历史工具文本截断和有限的空行折叠。它保留消息和内容块，不移植行尾空白清理、空白块合并、系统提示去重或相邻重复消息删除。并用时，Squeeze 仍识别旧插件默认的 `\n...[truncated]` 后缀，用历史前缀去重时保留本轮新增的尾巴。
- `historyImagePlaceholder: "image-slim"` 覆盖 Responses 历史图的单槽替换用途，`historyImageKeepTurns: 1` 提供相近的保留范围。Squeeze 只替换符合条件的旧内联图片，并保留引用指向的原件。旧 image-slim 的文本拆块和按 agent 或 model 过滤选项仍属于独立插件。
- `@magpie-community/middleware-think-tags` 的响应适配与 `@magpie-community/middleware-param-override` 的请求参数覆盖继续由各自的插件处理。

## 移除

```bash
magpie plugin rm magpie-squeeze
```

或按路径 `magpie plugin rm "C:/Users/20438/Desktop/picture slime/magpie-squeeze"`。

## 已知边界

- 图片传输可直接用字节衡量。视觉 token 按具体模型的图片尺寸、切块和细节设置计算，JPEG 文件大小不能直接换算为 token。
- **中间件没有 I/O**：moejs 里没有 fetch / 定时器 / Node API，所以图片解码只能在 Bun 钩子里做。
- **会话中途不要改参数或升级 sharp**：编码参数或编码器版本变化可能改变生成的图片。建议在新会话开始时切换。
- **默认会压缩文本**：0.4.0 默认开启 `toolDedupe`（content-chunks）与 `historyPrune`，因此对话工具文本默认会被去重/省略；可用 `{"toolDedupe":false,"historyPrune":false}` 退回不改写。改写本轮工具文本可能影响下一轮的供应商前缀缓存，需按 usage 自行验证收益。`truncateToolText` 仍默认关闭。
- **图片磁盘缓存不在 Magpie 数据目录**：位于 `$XDG_CACHE_HOME/magpie-squeeze/img-v3`（未设置时为 `~/.cache/magpie-squeeze/img-v3`），卸载后保留，需要时手动删除；缓存内含编码后的图像和“重编码无收益”的判定记录。
- **L2 历史摘要未实现**：那需要整段重写历史并显式接受一次缓存归零，属于下一阶段的开关，默认不做。
- 图片只在当前请求中有完全相同的原件时去重。如果客户端保留的是另一种编码后的图片、删除了原件或超出历史扫描预算，本轮图片会保留。
