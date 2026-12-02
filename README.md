# magpie-squeeze

一个 magpie 网关插件：在请求到达供应商之前，压缩重复上下文与上传的图片，让对话上下文积累得慢一些。

插件在 Magpie 的两个请求阶段工作。Bun 的异步钩子先识别本轮原图并调用 sharp 压缩，随后同步中间件在 moejs 中处理工具文本与重复图片。两者共用图片块识别规则。

重复图片按解码字节、MIME 和视觉细节参数精确匹配。同一字节允许规范 base64 的有填充和无填充写法，MIME 忽略大小写。能找到原件且替换可节省字节时，本轮副本改成带出处的文本，例如 `[重复图片，已省略][原件见 消息 1 内容块 2 的图片，同一张图]`。存在多个历史副本时优先引用最近一条消息。同轮保留第一张可用原件，位置按内容块编号，嵌套工具结果用 `2/1` 这类路径表示。编码字节不同或 `detail` 不同的图片各自保留，签名块和错误结果不会参与替换。

首次上传时，符合条件的不透明 8 位低密度 PNG 截图优先做全分辨率无损重编码。其他常见 PNG、JPEG 继续走受长边上限限制的编码路线。重编码须节省超过 5% 的图片字节。全尺寸路径保留 ICC 配置和 EXIF 方向。WebP、16 位 PNG、透明 GIF、动画和带有无法保留的渲染信息的 PNG 原样通过。压缩缓存使用 64 个磁盘槽，每条最多保存 1 MiB 的编码产物，键包含编码器版本及相关选项。多图共享一次请求的超时预算。

## 历史、差异与缓存

本轮压缩的写入区是当前请求最后一条 user/tool 消息或工具输出条目。插件从同一请求的早期消息读取比对依据，保留消息顺序、工具调用 ID 和签名块。Anthropic 的 `cacheControl: "auto"` 可以给最后一个工具定义补缓存断点。整条本轮消息都是原始用户文本时，才给最后的文本块补消息级断点。已有顶层或块级断点时沿用客户端设置。

每个工具文本字段先尝试精确去重，再尝试完整行的首尾或多段差异。变更行保留原文，省略标记指向历史字段的连续行段，删除造成的行号间隙会拆开标注。即使首、中、尾同时发生变化，也可以在最近的完整历史工具结果里找参照。搜索有独立的工作量上限，并且只采用更短的输出。适合重读同一文件、表格或日志。

找不到合适的历史参照时，默认沿用首尾截断。配置 `"trim":"smart"` 后，超长的工具文本还会从中段保留少量命中 error、warning、timeout 等关键字的完整诊断行，并显式标出省略量。可解析的 JSON 对象和数组沿用旧版首尾策略。需要读取完整 JSON 的工具可以调高 `truncateToolAbove`，或增大 `head` 和 `tail` 让两端覆盖全文。

默认保留原始历史。即使同样的输入产生同样的文本差异，客户端重发的上一轮原文也可能和上一次实际发往上游的版本不同。开启下述任一历史改写选项也可能改变上游前缀。供应商的实际缓存命中与 token 收益需要用对应模型的 usage 验证。

设为 `"historyTrim":true` 可用默认设置截断符合条件的历史工具结果，也可用对象指定 `maxToolLength` 和 `truncationMode`。默认的 `"head"` 保留开头，`"head-tail"` 按约 65% / 35% 分配首尾保留长度。本轮工具文本仍由 `toolDelta`、`truncateToolAbove` 和 `trim` 等选项处理。历史改写只发生在网关发往上游的请求中，遇到显式 `cache_control` 时跳过 `historyTrim`。

在 `historyTrim` 对象中显式设为 `"foldBlankLines":true` 可另行开启空行折叠。它只在符合条件的历史纯文本用户和助手消息中，把代码围栏外连续三个及以上的 `\n` 压成两个。系统和开发者消息、工具调用和结果、代码围栏内的文本、签名内容及带差异或图片定位标记的文本均受保护。纯文本数组按块处理，每条最多检查 256 个块，保留块数和顺序。

设为 `"historyImageKeepTurns":1` 可保留最近一轮用户输入中的图片（含本轮），并省略更早且可安全替换的内联图片。占位符只表示曾有附件，不含图片细节，之后要基于那张图继续分析时请重发原图。Anthropic 请求已带显式缓存断点时保留历史图。本插件若改写了历史图，也会跳过该请求自动补断点。

在 OpenAI Responses 请求中，把 `historyImagePlaceholder` 设为 `"image-slim"` 可切换为 agy-bridge 能识别的 image-slim 槽位格式，例如 `[0.25 MB image left out here: omitted]`。同时须将 `historyImageKeepTurns` 设为 `1`–`32`。每个符合条件的旧 `input_image` 在原位置换成一个 `input_text`，包括用户消息和 `function_call_output` / `custom_tool_call_output` 数组中的内联图片。该格式保持块数和顺序。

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
magpie plugin options magpie-squeeze '{"gatewayTimeoutMs":3000,"maxEdge":1568,"quality":82,"trim":"smart"}'
```

建议在新会话里先试历史改写。查看当前选项后，把新键合并到现有 JSON，再提交整份选项，保留已有的自定义键值。下面的迁移示例将历史图片省略限制在 Responses，并保留最近一轮的图片。历史工具截断和空行折叠仅用于 Anthropic、Chat 和 Responses，排除 Gemini。示例假设已有 `trim: "smart"`。

```bash
magpie plugin options magpie-squeeze
magpie plugin options magpie-squeeze '{"trim":"smart","historyTrim":{"maxToolLength":8000,"truncationMode":"head","foldBlankLines":true,"protocols":["anthropic","chat","responses"]},"historyImageKeepTurns":1,"historyImagePlaceholder":"image-slim","historyImageProtocols":["responses"]}'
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
| `dedupeMin` | `512` | 工具结果去重的最小字符数 |
| `toolDelta` | `true` | 省略与历史工具结果相同的完整行段。关闭后仍保留精确去重与 history-trim 前缀兼容 |
| `truncateToolAbove` | `24000` | 单个工具文本字段的截断阈值，单位是 UTF-16 代码单元。`head` 默认 9000，`tail` 默认 3000 |
| `trim` | `"head-tail"` | 设为 `"smart"` 可在超长工具结果中额外保留诊断行，仍会标出省略内容 |
| `imageDedupe` | `true` | 将本轮完全相同的图片副本换成带原件位置的占位符 |
| `historyTrim` | `false` | `true` 按默认设置开启历史工具文本截断，也可用对象覆盖下列子选项 |
| `historyTrim.maxToolLength` | `2000` | 历史工具文本的截断长度，单位是 UTF-16 代码单元，有效范围 `256`–`1000000`，与本轮的 `truncateToolAbove` 独立 |
| `historyTrim.truncationMode` | `"head"` | `"head"` 保留开头，`"head-tail"` 保留首尾。与本轮的 `trim` 独立 |
| `historyTrim.foldBlankLines` | `false` | 显式设为 `true` 才折叠符合条件的历史纯文本消息中的空行 |
| `historyTrim.protocols` | 省略（所有支持的协议） | 同时限定历史工具截断和空行折叠的协议 |
| `historyImageKeepTurns` | `0` | `0` 关闭。设为 `1`–`32` 时，保留最近指定数量的用户轮次（含本轮），更早的可安全替换的内联图片改成占位符 |
| `historyImageProtocols` | 省略（所有支持的协议） | 限定历史图片省略的协议 |
| `historyImagePlaceholder` | `"text"` | 默认占位符为 `[历史图片，已省略]`。`"image-slim"` 仅为 Responses 切换槽位格式，仍需开启 `historyImageKeepTurns` |
| `cacheControl` | `"auto"` | 工具定义与原始纯文本消息可自动补断点。已有断点或超出扫描上限（1,024 条消息 / 4,096 个内容块）时沿用客户端设置。`"off"` 关闭 |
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

验收时使用同一份输入比较上行字节，核对变更行、历史内容和图片参数，并将实际模型的输入与缓存 token 分开记录。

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

### 0.3.0

- 工具文本增添多段差异和按连续历史行号引用。智能截断可按需开启，用于保留长日志中段的诊断行。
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
- **L2 历史摘要未实现**：那需要整段重写历史并显式接受一次缓存归零，属于下一阶段的开关，默认不做。
- 图片只在当前请求中有完全相同的原件时去重。如果客户端保留的是另一种编码后的图片、删除了原件或超出历史扫描预算，本轮图片会保留。
