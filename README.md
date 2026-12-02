<p align="center">
  <img src="./assets/icon-180.png" width="120" alt="Easy Paint">
</p>

# Easy Paint

> 在 [DeepSeek Harness](https://github.com/deepseek-ai) 里用本机 ComfyUI 生成图片的插件

给一段描述，出一张图；给几张参考图，按描述改。全部调用本机 ComfyUI，不联网、不产生 API 费用。

装好后在 DSH **左侧导航**里点「Easy Paint」（调色盘图标）打开面板，设置页里不会出现它。

支持 **Qwen-Image**、**SDXL**、**Z-Image** 三套架构，可在面板里切换。SDXL 侧额外支持 LoRA（最多 5 个串联）。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![DSH Plugin](https://img.shields.io/badge/DeepSeek%20Harness-plugin-blue.svg)]()
[![Arch](https://img.shields.io/badge/arch-Qwen--Image%20%7C%20SDXL%20%7C%20Z--Image-8a2be2.svg)]()

---

## 🖥️ 不想开 DSH？有独立版

同一套界面做成了 **Windows 单文件程序**，双击就用，不需要安装 DSH、也不需要装 Node：

**[⬇ 下载 Easy Paint WebUI](https://github.com/Hits-pano/easy-paint-webui/releases/latest)**

| | 插件版（本仓库） | [独立版](https://github.com/Hits-pano/easy-paint-webui) |
|---|---|---|
| 需要 DSH | ✅ 需要 | ❌ 不需要 |
| 形态 | DSH 插件 | 单个 exe（22 MB） |
| 对话出图 | ✅ 支持 | ❌ 只能在界面里输提示词 |
| 出图自检 | ✅ 支持 | ❌ 没有 |
| 其余功能 | 界面、工作流、模型扫描、自动启停 ComfyUI 完全一致 | 同左 |

两边**各用各的配置**（插件版在 `~/.dsh/easy-paint/`，独立版在 `%APPDATA%\easy-paint\`），装哪个都不影响另一个。

---

> **关于名字**：这个插件最初叫 `Qwen Draw`，只支持 Qwen-Image 一个架构；后来陆续接入 SDXL 和 Z-Image，
> 名字也跟着改了几次（`qwen-draw-lite` → `dsh-paint-lite` → `dsh-easy-paint`）。
> 早期提交记录里还留着旧名字，完整演进见 [CHANGELOG](./CHANGELOG.md)。

---

## 快速开始

三步出一张图。前置条件只有一个：**本机装好 ComfyUI 并至少有一套模型**。

### 1. 装插件

```bash
dsh plugin add Hits-pano/dsh-easy-paint
```

或者从 [Releases](https://github.com/Hits-pano/dsh-easy-paint/releases/latest) 下载 `dsh-easy-paint.zip` 手动安装（步骤见[安装](#安装)）。

重启 DSH，设置里会出现 **Easy Paint**。

### 2. 连接 ComfyUI

打开面板，顶部状态栏会显示当前连接情况：

| 状态栏显示 | 含义 |
|---|---|
| `请选择 ComfyUI 路径` | 还没配过，点右边的「选择 ComfyUI 路径」 |
| `已关联 ComfyUI，等待启动` | 路径配好了，ComfyUI 还没启动 |
| `v0.46.2 · http://127.0.0.1:8188` | ComfyUI 已启动，可以出图 |

点「选择 ComfyUI 路径」会弹出目录树，一路点到 ComfyUI 安装目录（含 `main.py` 和 `comfy` 的那层）。
插件会把该目录标绿并自动识别，点「用这个目录」即可。

**打开面板时插件会自动扫一遍常见位置**，如果只找到一个 ComfyUI 就直接配好，不用手动选。

### 3. 说一句话

在对话里直接说：

```
画一只在窗台上的橘猫，午后阳光
```

也可以跳过对话，直接在面板**右侧的「快速出图」卡片**里写提示词点「出图」。

出图后由 ComfyUI 直接存到自己的 `output/Easy Paint/` 下，进度看对话框右下角的状态胶囊。

> **关于在对话里看图**
>
> 出图后直接把本地路径写成 `![](C:\...)` 是显示不出来的 —— DSH 的 markdown
> 只认 `http(s)://` 和 `data:`。要让图出现在对话里，需要对路径调用
> `read_image` 工具。
>
> 插件的 `draw_image` 返回里带了这个提示（`displayHint` 字段），模型收到后
> 会知道该怎么做，不用你操心。

### 就这三步

剩下的都是可选项：LoRA、参考图、自动重试、视觉自检，按需在面板里打开。

---

## 界面

### 面板总览

六个折叠面板自上而下：**基础设置** → **快速出图** → **Qwen-Image 设置** → **SDXL 设置** → **Z-Image 设置** → **自定义工作流**。

<img src="./docs/settings-overview.png" width="620" alt="Easy Paint 面板总览">

### 基础设置

输出目录（可自定义）、自动拉起、选择视觉模型、出图后自检开关、对话框状态胶囊。

<img src="./docs/fold-basic.png" width="620" alt="基础设置面板">

### 快速出图

不经过对话，直接在这个面板里贴提示词出图。走的是和对话工具同一条链路，所以并发锁、自动拉起 ComfyUI、保存路径全都一致。

提示词在关掉面板后仍然保留，直到你自己删掉或 DSH 重启。出图后左键点缩略图会打开所在文件夹并选中该文件，右上角 × 只关掉预览、不动文件。

<img src="./docs/fold-quickdraw.png" width="620" alt="快速出图面板">

### ComfyUI 路径选择

自绘的目录树，逐层浏览。含 `main.py` 和 `comfy` / `custom_nodes` 的目录会被标绿并排到最前。
点目录只选中，还要按「用这个目录」才写入配置并连接。

<img src="./docs/comfy-path-picker.png" width="620" alt="ComfyUI 路径选择面板">

### Qwen-Image 设置

Qwen-Image 的主模型、文本编码器、VAE。带推荐模型表格，标出本机装了哪些。

<img src="./docs/fold-qwen.png" width="620" alt="Qwen-Image 设置面板">

### SDXL 设置

单文件 checkpoint + 5 个 LoRA 槽位。LoRA 状态会显示「已装载 / 跨系 / 不兼容 / 未选底模」。

<img src="./docs/fold-sdxl.png" width="620" alt="SDXL 设置面板">

### Z-Image 设置

Z-Image-Turbo 分离式三件套。注意文本编码器和 VAE 和 Qwen 不是同一套文件。

<img src="./docs/fold-zimage.png" width="620" alt="Z-Image 设置面板">

### 自定义工作流

不想用内置那三套的时候，可以直接读 ComfyUI 导出的工作流。

<img src="./docs/fold-custom.png" width="620" alt="自定义工作流面板">

**怎么用**

1. 在 ComfyUI 里搭好节点图，点 **Save (API Format)** 存一份（不是普通 Save——API 格式才是「节点 id → 节点对象」的扁平结构）
2. 回到面板展开「自定义工作流」，点 **「选择工作流文件」**
3. 弹出选文件窗口——**和选 ComfyUI 路径是同一个窗口**，只是这里会列出 `.json` 文件
4. 点一个工作流，插件当场识别并显示它能干什么；没问题点「用这个工作流」
5. 基础设置里把「模型架构」切到「自定义工作流」，正常出图

**不用手动复制、也不用把文件搬进插件目录。** 选哪就是哪，插件记的是绝对路径。

窗口默认从 ComfyUI 自己的工作流目录开始：

```
<ComfyUI 目录>\user\default\workflows
```

这个位置由 ComfyUI 的 `folder_paths.py` 决定（`user_directory = <base_path>/user`）。
想从别的目录开始，改「工作流目录」那一栏。

**选中的文件当场会校验**：

| 情况 | 表现 |
|---|---|
| 正常的 API 格式 | 底部列出识别到的能力（提示词 / 负面 / 画幅 / 参考图 / LoRA），可以确认 |
| 普通 Save 导出的界面图 | 行变暗、划掉，标「不可用」，底部说明要重新用 Save (API Format) 导出 |
| JSON 写坏了 | 同上，说明是内容不是合法 JSON |
| 没有提示词节点 | 同上，说明这图没法用来出图 |

不可用的文件仍然列出来，是为了让你看到「它就在这儿，只是格式不对」，而不是以为文件丢了。

**自动识别的参数**

| 输入 | 怎么找 |
|---|---|
| 正向 / 负向提示词 | 文本编码节点里写死的字符串。标题含 `pos`/`正` 的当正向，`neg`/`负` 的当负向；没有标题就按节点 id 取前两个 |
| seed | 采样器的 `seed` 或 `noise_seed` |
| 步数 / CFG / 重绘强度 | 采样器上同名的字段 |
| 画幅 | 同时有 `width` 和 `height` 的节点（如 `EmptyLatentImage`） |
| 参考图 | `LoadImage.image`；第二个 `LoadImage` 变成第二张 |
| LoRA | 图里已有 `LoraLoader` 时用它的 `lora_name` |

**只认字面量。** 连到别的节点的值（数组形式）一律不动——改了会断链。

**识别不准怎么办**

在工作流旁边放一个 `<同名>.draw.json` 手动指定：

```json
{
  "label": "我的肖像流程",
  "task": "img2img",
  "slots": {
    "prompt": { "node": "6", "input": "text" },
    "seed": { "node": "3", "input": "seed" }
  },
  "defaults": { "steps": 8, "cfg": 1 },
  "notes": "两段放大，第二遍可选"
}
```

没写的键回落到自动识别。

**步数 / CFG / 重绘强度留空**就用工作流里存的原值，不用每次重填。

---

### 状态胶囊

对话框右下角那颗胶囊会跟着 ComfyUI 的状态变色。灯、文字、边框始终同色：

<img src="./docs/status-seat.png" width="700" alt="状态胶囊的各种状态">

| 状态 | 含义 |
|---|---|
| **ComfyUI 已在线**（绿） | 空闲，可以出图 |
| **出图中 N/M**（黄，带进度填充） | 正在采样，整颗胶囊从左往右被填满 |
| **准备中 8s**（黄） | 任务已排队、采样进度还没到（模型加载/编码阶段），带秒数方便判断有没有卡住 |
| **ComfyUI 已离线**（红） | 点一下启动 |
| **ComfyUI 启动中**（蓝） | 正在拉起进程 |
| **自检中…**（紫） | 出图完成，正在调视觉模型检查 |
| **终止进程**（红底） | 二次确认态：3 秒内再点一次才真的终止 |
| **端口被占用 · 点击释放**（黄） | 端口被非 ComfyUI 进程占着，点一下清掉 |
| **配置待优化**（黄） | 参数偏离推荐范围，只提示不拦截 |

**在线 / 出图中**要终止 ComfyUI 得点两次：第一次只把文字换成「终止进程」并开始倒计时，
再点一次才执行——避免误触把正在跑的任务关掉。

---

## 特性

| 能力 | 说明 |
|---|---|
| **三架构** | Qwen-Image / SDXL / Z-Image，各有一套工作流，面板切换 |
| **文生图** | 一句话出图，支持 7 种画幅 |
| **图生图** | Qwen 是指令式编辑，SDXL / Z-Image 是标准重绘 |
| **快速出图** | 面板右侧常驻卡片，不经过对话直接出图，提示词跨面板开关保留 |
| **LoRA（SDXL）** | 最多 5 个串联，各自独立权重 |
| **底模兼容检测** | 自动读 LoRA 元数据，判断和 Checkpoint 是否同系 |
| **配置预警** | 步数 / CFG 偏离推荐范围时输入框标黄，状态胶囊显示「配置待优化」；保存后立即更新 |
| **模型参数记忆** | 切换主模型自动带出该模型上次保存的步数和 CFG |
| **出图后清缓存** | 每张出完主动释放 ComfyUI 的 KV cache 和中间张量（不卸模型），连续出图不会越跑越卡 |
| **实时进度** | 状态胶囊显示「Qwen 出图中 4/10」「SDXL 出图中 12/28」「Z-Image 出图中 3/8」 |
| **路径自动检测** | 打开面板自动扫常见位置；也可用内置目录树手动选择 |
| **自动启停 ComfyUI** | 出图前探活，没启动就自动拉起 |
| **视觉模型** | 一个下拉同时管两件事：图生图的识图、出图后的自检 |
| **出图自检** | 可选开关：开了才调视觉模型检查画面；失败只提示、不丢图、不自动重画 |
| **自动重试** | 可选：一次出多张不同种子供挑选 |
| **模型列表离线可读** | 直接扫 `models/` 目录，不必先启动 ComfyUI |
| **配置感知提示** | 出图进程运行中修改设置时，保存区提示「改动将在出图进程结束后生效」 |

---

## 环境要求

- **ComfyUI**：已安装并可运行（默认 `http://127.0.0.1:8188`）
- **显卡**：建议 8 GB 显存以上
- **模型**：见下方[推荐模型](#推荐模型)

## 支持的架构

| 架构 | 模型格式 | 默认步数 / CFG | 图生图方式 |
|---|---|---|---|
| **Qwen-Image** | 分离式（UNET + CLIP + VAE） | 25 / 2.5（原生）· 10 / 1（turbo） | 指令式编辑，能理解「把背景换成海边」 |
| **SDXL** | 单文件 checkpoint | 28 / 7.5 | 标准重绘，只能「照着这张图再画一张」 |
| **Z-Image** | 分离式（diffusion + text encoder + VAE） | 8 / 1 | 标准重绘（同 SDXL） |

**SDXL 系**包括 SDXL 1.0、Illustrious、Pony、NoobAI 等所有基于 SDXL 架构微调的模型。

> ⚠️ **SD 1.5 不属于 SDXL 架构**。如果 LoRA 槽里选中 SD1.5 的 LoRA，会被自动跳过（不报错）。

> ⚠️ **Z-Image 的文本编码器和 VAE 和 Qwen 完全不通用**。别看名字都带 qwen，实际是两个不同模型。

---

## 安装

### 方式一：命令行（推荐）

```bash
dsh plugin add Hits-pano/dsh-easy-paint
```

或手动克隆：

```bash
cd /path/to/your/workspace
git clone https://github.com/Hits-pano/dsh-easy-paint.git
```

### 方式二：下载预构建包

从 [Releases](https://github.com/Hits-pano/dsh-easy-paint/releases/latest) 下载：

| 格式 | 适合 |
|---|---|
| `dsh-easy-paint.zip` | **Windows 手动安装**（双击解压） |
| `dsh-easy-paint.tgz` | 命令行 / 插件市场 |

**Windows 手动安装步骤**：

1. 下载 `dsh-easy-paint.zip`，解压
2. 把里面的 `package` 文件夹重命名为 `dsh-easy-paint`
3. 复制到 `%USERPROFILE%\.dsh\profiles\desktop\node_modules\`
4. 编辑 `%USERPROFILE%\.dsh\profiles\desktop\package.json`，在 `dsh.profile.bundles` 里加上 `dsh-easy-paint`
5. 重启 DSH

### 链接到 DSH profile（源码安装时）

```powershell
# Windows：用 Junction（不需要管理员权限）
mklink /J "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-easy-paint" "D:\path\to\dsh-easy-paint"
```

### 在 profile 里启用

编辑 `~/.dsh/profiles/desktop/package.json`：

```json
{
  "dependencies": {
    "dsh-easy-paint": "link:D:/path/to/dsh-easy-paint"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "...",
        "dsh-easy-paint"
      ]
    }
  }
}
```

### 重启 DSH

插件加载后，设置里会出现「Easy Paint」。

---

## 推荐模型

插件**不会自动下载模型**，需要什么会在面板里列出推荐清单并标出本机装了哪些。

### Qwen-Image

| 类型 | 文件 | 放哪里 |
|---|---|---|
| 主模型 | `qwen_image_2.1_int8_convrot.safetensors` | `models/diffusion_models/` |
| 文本编码器 | `qwen3vl_8b_w4a8.safetensors` | `models/text_encoders/` |
| VAE | `qwen_image_2.1_vae_bf16.safetensors` | `models/vae/` |

默认用上面这套**原生版**（25 步 / CFG 2.5）。想快可以换 turbo 版
`qwen_image_2.1_turbo_int8_convrot.safetensors`（10 步 / CFG 1），
画质略降；切换主模型时插件会自动带出对应参数。

### SDXL（按风格选）

| 风格 | 模型 |
|---|---|
| 写实 | Juggernaut XL |
| 动漫 | Illustrious XL / NoobAI |
| 官方基准 | SDXL Base 1.0 |

放 `models/checkpoints/`。

### Z-Image-Turbo

| 类型 | 文件 | 大小 | 放哪里 |
|---|---|---|---|
| diffusion | `z_image_turbo_int8_convrot.safetensors` | 5.78 GB | `models/diffusion_models/` |
| 文本编码器 | `qwen_3_4b_fp8_mixed.safetensors` | 5.25 GB | `models/text_encoders/` |
| VAE | `ae.safetensors` | 0.31 GB | `models/vae/` |

**下不到 int8 也可以用 `bf16`（11.46 GB，显存要求更高）。**

> ⚠️ **Z-Image 的 diffusion 模型必须放 `diffusion_models/`，不能放 `checkpoints/`**。
> 它是纯 diffusion 权重（没有 CLIP/VAE），`CheckpointLoaderSimple` 加载不了。

---

## 使用

### 文生图

```
画一只在窗台上的橘猫
```

### 图生图（Qwen，指令式）

```
把这张图的背景换成海边，其他保持原样
```

### 图生图（SDXL / Z-Image，标准重绘）

只能「照着这张图再画一张」，靠 `denoise` 控制改动幅度：

| denoise | 效果 |
|---|---|
| 0.3–0.5 | 几乎只改色调，结构完全保留 |
| **0.6**（默认） | 保留结构，画风/光线可变 |
| 0.8 | 大幅变化，只留大致构图 |
| 1.0 | 等于整图重画 |

### LoRA（SDXL）

SDXL 面板有 5 个 LoRA 槽位，每个可独立设置模型和权重（0–2，0.8 常用）。

| 颜色 | 含义 |
|---|---|
| 蓝「已装载」 | 和当前 Checkpoint 同系，效果最佳 |
| 黄「跨系 LoRA，效果可能不佳」 | 同架构但不同分支（如 SDXL 1.0 的 LoRA 用在 Illustrious 上） |
| 红「不兼容，LoRA 未生效」 | 不同架构（如 SD 1.5 的 LoRA），会被自动跳过 |
| 灰「未选底模，兼容性未知」 | 还没选 Checkpoint，无法比较 |

---

## 提示词建议

### Qwen-Image

**不需要质量标签**，用自然语言描述即可。默认正面词已设为 `high quality, detailed, sharp focus`。

### SDXL

默认正面词是 `masterpiece, best quality, high quality, detailed`。

**很多 LoRA 需要触发词**，这是最容易被忽略的一点：

| LoRA | 必需触发词 |
|---|---|
| chibistyle | **`chibi`**（不加会画成成年角色） |
| 多数角色 LoRA | 角色名 |
| 多数风格 LoRA | LoRA 作者页面标注的触发词 |

**单人要加 `solo`**，否则「chibi」类标签容易画出多个角色。

例：

```
chibi, solo, 1girl, brown ponytail, yellow hoodie, standing, full body
```

### Z-Image

**不需要质量标签**，默认正面词留空。用自然语言描述，模型会推理。

**强项**：中英文文字渲染。想要画面里出现准确的文字，直接写进提示词：

```
a wooden sign hanging on a tree, the sign reads "Z-Image" and 造相
```

**弱项**：图生图时文字容易消失（重绘会破坏笔画）。

### 底模与 LoRA 的匹配关系

```
SDXL 架构
├── SDXL 1.0（官方原版）
├── Illustrious（微调版）
├── Pony（微调版）
└── NoobAI（微调版）

SD 1.5 架构 —— 另一套体系，和上面全部不通用

Z-Image 架构 —— 独立体系，目前没有 LoRA 生态
```

- **架构决定能不能装**（同架构的都能加载）
- **训练底模决定好不好看**（同分支的效果最佳）

---

## 设置项

### 基础设置

| 项 | 说明 |
|---|---|
| 输出目录 | **留空** = 图只留在 ComfyUI 的 `output/Easy Paint/`；**填了路径** = 出图后把图挪过去，ComfyUI 里不留；右侧「打开」按钮打开对应目录 |
| 自动拉起 | 出图前探活，断了就自动拉起 ComfyUI |
| 模型架构 | Qwen-Image / SDXL / Z-Image，决定用哪套工作流 |
| 画幅 | 7 种比例 |
| 自动重试 | 0 = 一张，N = 连出 1+N 张不同种子 |
| 选择视觉模型 | 列出 DSH 里声明支持图片输入的模型；图生图识图和出图自检共用它，留空则两者都不可用 |
| 出图后自检 | 开关。开了就用上面选的模型检查画面；失败只提示、不丢图、不自动重画 |

> **关于出图目录**
>
> 图和 ComfyUI 其它输出一样，默认落在 `<ComfyUI 安装目录>\output\Easy Paint\`。
> 想换地方就在「基础设置 → 输出目录」填一个路径 —— 出图后会把图**挪**过去，
> ComfyUI 那边不留副本，不会占两份空间。
>
> 右→「打开」按钮打开的是**当前生效的那个目录**。

#### 对话模型看不了图时怎么做图生图

图生图的参考图是交给 ComfyUI 处理的，本来和对话模型能不能看图无关。
但你**把图片贴进对话**时，DSH 会先把图交给对话模型——碰到不支持图片输入的模型，
这一步就被拦下了，插件根本没机会拿到路径。

为此插件提供了一个识图工具 `describe_image`：把参考图交给「选择视觉模型」里
配好的那个模型，换回一段文字描述。流程是

```
你贴图（模型看不了）→ 改成给本地路径 → 助手调 describe_image 转成文字
→ 文字描述 + 原图路径一起交给 draw_image
```

这样整条链路里只有识图那一步需要视觉能力，而它由插件自己保证。

### ComfyUI 状态栏

| 项 | 说明 |
|---|---|
| 状态文字 | 灰色单行，显示连接情况（见[快速开始](#2-连接-comfyui)） |
| 选择 ComfyUI 路径 | 打开目录树手动选择安装目录 |
| 状态胶囊 | 右侧那颗，显示实时状态并可点击启停 |

### Qwen-Image 设置

主模型、文本编码器、VAE、推荐模型表格、采样参数、提示词、参考图上限。

默认底模是非 turbo 的原生 int8，配套 **25 步 / CFG 2.5**；换成
`qwen_image_2.1_turbo_int8_convrot` 时插件会自动切到 **10 步 / CFG 1**。

### SDXL 设置

Checkpoint、5 个 LoRA 槽、采样参数、提示词、重绘强度。

### Z-Image 设置

diffusion 模型、文本编码器、VAE（带推荐模型表格）、采样参数、提示词、重绘强度。


### 配置预警

参数或模型选得不对时，插件会提前提示，而不是等出图失败才发现。

| 架构 | CFG 推荐 | 步数推荐 |
|---|---|---|
| Qwen-Image（原生） | 2.5 – 4 | 20 – 30 |
| Qwen-Image（turbo） | 1 | 8 – 12 |
| SDXL | 7 – 8 | 25 – 30 |
| Z-Image-Turbo | 1 | 6 – 12 |

超出范围时：

1. 输入框变黄边，下方给出一句具体说明
2. 面板底部汇总所有预警
3. 保存按钮变黄，第一次点击只把文字换成「确认保存」，再点一次才写盘
4. 状态胶囊显示黄字「配置待优化」

预警**只提示、不拦截**，照样能出图。保存后提示立即更新，不用等下一轮状态轮询。

---

## 常见问题

**Q：状态栏一直显示「请选择 ComfyUI 路径」？**

点「选择 ComfyUI 路径」，在目录树里找到含 `main.py` 和 `comfy` 文件夹的那一层（通常是最里面的 `ComfyUI`），选中后点「用这个目录」。

**Q：路径选好了但状态栏还是「已关联，等待启动」？**

说明路径对了，ComfyUI 没启动。点一下状态胶囊启动，或确认「自动拉起」开关是开的。

**Q：模型下拉是空的？**

先点「刷新模型列表」。插件会直接扫 `models/` 目录，不需要 ComfyUI 运行。

**Q：LoRA 显示「文件已失效」然后变空？**

文件被改名或删除了。配置里记的名字在 `models/loras` 下找不到，插件会自动清空该槽位。

**Q：LoRA 显示黄灯「跨系」能用吗？**

能。只是效果会打折，因为训练底模和当前 Checkpoint 不是同一分支。

**Q：LoRA 显示红灯「不兼容」？**

不同架构（比如 SD1.5 的 LoRA 配 SDXL 底模）。插件会静默跳过它，出图不受影响，但那个 LoRA 不起作用。

**Q：Z-Image 的模型放进去不显示？**

检查是不是放错了目录。Z-Image 的 diffusion 模型必须放 `models/diffusion_models/`，**不能放 `models/checkpoints/`**。

**Q：Z-Image 能跑多快？**

8 步、CFG 1、int8 量化，8 GB 显存实测约 18 秒一张（不含 ComfyUI 启动）。

**Q：出图中改设置会怎样？**

配置照常保存，但当前这一轮用的是启动时读到的参数，所以保存区会提示「有出图进程正在运行，改动将在出图进程结束后生效」。

**Q：画出来的人物数量和描述不符？**

加 `solo` 或 `1girl` 标签。很多动漫系标签默认往「多角色」方向走。

**Q：图生图改不动背景/颜色？**

重绘强度太低。SDXL / Z-Image 调到 0.8–0.9 试试；Qwen 是指令式编辑，直接改提示词即可。

---

## 已知限制

- **工作流内置**，不支持导入自定义 ComfyUI 工作流
- **不支持 ControlNet**（需要的话请改源码）
- **SDXL / Z-Image 的图生图是标准重绘**，不支持 Qwen 那种指令式编辑
- **图生图只取第一张参考图**
- **只支持图像生成**，不支持视频
- **Z-Image 官方 Edit 模型还没发布**，图生图靠标准重绘实现
- **8 GB 显存下两张参考图很勉强**：Qwen 主模型 6.9 GB + 文本编码器 6 GB +
  VAE 0.6 GB + 两张参考图的 KV cache 约 4.2 GB，合计约 17.8 GB 已远超物理显存，
  靠 ComfyUI 动态卸载硬撑。插件会在每次出图后清一次缓存（不卸载模型）来缓解
  累积，但想稳还是建议参考图上限设成 1 张（实测 1 张成功 184 次、2 张只撑了 23 次）

---

## 仓库结构

| 文件 / 目录 | 用途 |
|---|---|
| `index.js` | Host 侧：注册 `draw_image` 工具、构建三套架构的 ComfyUI 工作流、解析配置、自动启停 ComfyUI、目录浏览与路径校验 |
| `client.js` | 侧栏面板：5 个折叠面板、状态胶囊、快速出图卡片、目录树、参数预警计算，以及这个插件的全部 CSS |
| `package.json` | 插件清单，`dsh.bundle.patch` 指向 `cordis.patch.yml` |
| `cordis.patch.yml` | 插件挂载点（bundle 声明） |
| `locale/zh.json`、`locale/en.json` | 插件列表卡片的标题与描述（显示在 DSH 的插件页面里） |
| `icon.svg`、`assets/icon-180.png` | 插件图标，矢量与位图各一份 |
| `docs/*.png` | README 里引用的界面示意图，制作方式见 [`docs/README.md`](./docs/README.md) |
| `screenshots.json` | 截图清单，插件市场读取 |
| `CHANGELOG.md` | 按版本记录的变更历史 |

> GitHub 文件列表里每个条目后面那行灰字，是该文件**最后一次提交**的说明（commit message），
> 不是文件当前功能的描述。要看每个文件现在负责什么，以上表为准。

## 致谢

工作流设计与参数取值参考了 **dsh-qwen-paint**（作者 [@yanfei0725](https://github.com/yanfei0725)）。
本项目为独立实现，未包含其源代码。

## 许可

[MIT](./LICENSE)
