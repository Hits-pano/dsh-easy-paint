/**
 * easy-paint · Host 侧
 *
 * 直接和本机 ComfyUI 的 HTTP API 打交道，不依赖任何 DSH 内部包
 * （本地插件经 Junction 安装，Node 从工作区解析，找不到 app.asar 里的包）。
 *
 * 职责：注册 draw_image 工具；按 cfg.arch 从 ARCHITECTURES 派发到三套工作流
 * （Qwen-Image / SDXL / Z-Image）；解析三层配置；探活与自动启停 ComfyUI。
 *
 * 配置分三层，后者覆盖前者：
 *   1. DEFAULTS（本文件常量）
 *   2. cordis.patch.yml 里 easy-paint.config（部署基线）
 *   3. <home>/.dsh/easy-paint/config.json（设置页写入，改完立即生效，不用重启）
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, openSync, readdirSync, createWriteStream, statSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile, open, stat, rm, copyFile, rename } from 'node:fs/promises'
import net from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, basename, join, resolve, relative } from 'node:path'

export const name = 'easy-paint'
// webServer 必须声明在这里：Cordis 只会在 inject 列出的服务就绪后才执行 apply，
// 也只有列出来的服务才能被 ctx.inject() 等待到。原先只写了 'tools'，又用
// ctx.inject(['webServer']) 去等——回调永远不触发，设置页的路由一个都没注册上，
// 前端拿到的就是 HTTP 404。
export const inject = ['tools', 'webServer']

/** 画幅 → 像素。边长均为 16 的倍数，总像素贴近 1MP。 */
/** 画幅预设：SDXL 与 Qwen 共用同一套比例 */
const SIZE_PRESETS = {
  '1:1': [1024, 1024],
  '4:3': [1152, 864],
  '3:4': [864, 1152],
  '16:9': [1344, 768],
  '9:16': [768, 1344],
  '3:2': [1216, 832],
  '2:3': [832, 1216],
}

/**
 * 取出本次要用的种子。
 *
 * 调用方传了就用，否则随机。但传进来的值必须先夹进 ComfyUI 能接受的区间：
 * KSampler 要求 0 ≤ seed ≤ 2^50-1，负数或超界的值会被它直接拒绝
 * （"seed 不能为负数"之类的报错），整次出图就白跑了。
 * 与其让用户看到一个底层报错，不如在这里收好。
 */
const SEED_MAX = 1125899906842623 // 2^50 - 1，ComfyUI KSampler 的上界

function resolveSeed(args) {
  const raw = Number(args?.seed)
  if (Number.isFinite(raw)) {
    const n = Math.trunc(raw)
    // 负数和超界一律夹回来，不让它们流到 ComfyUI
    if (n < 0) return 0
    if (n > SEED_MAX) return SEED_MAX
    return n
  }
  return Math.floor(Math.random() * (SEED_MAX + 1))
}

/**
 * 把设置页的数值压进合法区间。
 * 与旧写法 `Number(x) || fallback` 保持完全一致：0、NaN、空串都回落到 fallback。
 * LoRA 权重例外（0 是合法值，代表关闭），那里单独处理，不走这个函数。
 */
function clampNumber(raw, fallback, min, max, integer = false) {
  const value = Number(raw) || fallback
  const bounded = Math.min(Math.max(value, min), max)
  return integer ? Math.trunc(bounded) : bounded
}

const DEFAULTS = {
  comfyUrl: 'http://127.0.0.1:8188',
  // 模型架构：'qwen-image' 或 'sdxl'。决定用哪套节点图。
  arch: 'qwen-image',
  // Qwen-Image：分离式三件套
  unet: 'qwen_image_2.1_int8_convrot.safetensors',
  clip: 'qwen3vl_8b_w4a8.safetensors',
  vae: 'qwen_image_2.1_vae_bf16.safetensors',
  // Z-Image-Turbo：也是分离式三件套，但文本编码器和 VAE 都和 Qwen 不同，不能复用
  zImageUnet: 'z_image_turbo_int8_convrot.safetensors',
  zImageClip: 'qwen_3_4b_fp8_mixed.safetensors',
  zImageVae: 'ae.safetensors',
  // SDXL：单文件 checkpoint（CheckpointLoaderSimple 一次给出 model/clip/vae）
  checkpoint: '',
  // 采样参数按架构分开存：Qwen 和 SDXL 的推荐值差很多，共一份会互相踩
  // 默认底模是 qwen_image_2.1_int8_convrot（非 turbo 原生版），步数配它的工作点 25
  qwenSteps: 25,
  sdxlSteps: 28,
  // Z-Image-Turbo 是 8 步蒸馏模型，CFG 固定 1（和其它蒸馏模型一样）
  zImageSteps: 8,
  zImageCfg: 1,
  // 图生图重绘强度：0.6 保留原图结构，1.0 等于整图重画
  zImageEditDenoise: 0.6,
  // ★ CFG 默认 2.5：对应默认底模 qwen_image_2.1_int8_convrot（非 turbo 原生版），
  //   官方工作点是 2.5–4，2.5 是下限、引导已经够用。
  //   turbo 蒸馏版才用 1.0——那是为了连续图生图不逐轮过曝（实测 turbo + CFG 2.5
  //   时 3 轮平均亮度 127→162、纯白占比 0.18%→17.6%）；非 turbo 版不受这条限制。
  qwenCfg: 2.5,
  sdxlCfg: 7.5,
  size: '1:1',
  // 提示词按架构分开：Pony 这类模型需要专属质量标签，Qwen 不需要
  qwenPositive: 'high quality, detailed, sharp focus',
  qwenNegative: 'blurry, low quality, distorted, watermark, overexposed, blown highlights, washed out',
  // Z-Image 不需要质量标签，写自然语言即可；它擅长中英文文字渲染
  zImagePositive: '',
  zImageNegative: 'blurry, low quality, distorted, watermark, overexposed, washed out',
  sdxlPositive: 'masterpiece, best quality, high quality, detailed',
  sdxlNegative: 'blurry, low quality, distorted, watermark, overexposed, blown highlights, washed out',
  // 留空 = 图只留在 <ComfyUI>/output/Easy Paint/（工作流的 filename_prefix 决定）；
  // 填了路径 = 出图后把图挪过去，ComfyUI 里的那份删掉，只留一份。
  outputDir: '',
  timeoutMs: 600000,
  // 出图前若连不上 ComfyUI，就用这三个字段把它拉起来。
  // 默认值按本机 ComfyUI Desktop 的独立 venv 填好，换机器时改掉即可。
  autoStart: true,
  // 这三个路径不能写死成开发机的路径——用户装的 ComfyUI 位置各不相同。
  // 留空表示「未配置」，由路径自动检测或目录树填充。
  comfyPython: '',
  comfyMainPy: '',
  comfyWorkdir: '',
  // 模型目录。留空则用 <comfyWorkdir>/models；填了就完全按这个路径找。
  // 填的是 models 目录本身，不是它的父目录。
  modelsDir: '',
  startupTimeoutMs: 240000,
  // 端口被占用但 HTTP 不通时，最多等多久（覆盖「别人正在启动」的场景，又不至于死等异常占用）
  portWaitMs: 60000,
  // 状态座进度固定为「整条填充 + 数字」，不再提供切换
  // 参考图数量上限（用户侧）。0 或留空 = 完全按显存自动推算。
  // ★ 实际生效值 = min(本值, 按显存自动值)：8 GB 卡自动给 2 张，更小的给 1 张，≥10 GB 才给 3 张。
  //   实测（8 GB / Qwen-Image 2.1 int8）：1 张 KVCache 22 MB、2 张 4128 MB 能跑、
  //   3 张 6183 MB 撑爆显存 → 任务卡死 + 服务线程阻塞（必须手动杀进程才能恢复）。
  maxRefImages: 2,
  // 自动重试次数：0 = 每次只出一张；N = 一次调用连续出 1+N 张（不同随机种子）供挑选
  autoRetry: 0,
  // 图生图重绘强度。
  //   1.0 = 从纯噪声整图重画：编辑能力完整（能改颜色/换背景），但链式迭代会累积过曝；
  //   0.6-0.8 = 保留原图 latent：迭代稳定，但改动幅度很小（改不了整体颜色）。
  // 默认 1.0 保证"能改"是首要的；需要连续迭代时再手动调低。
  qwenEditDenoise: 1,
  sdxlEditDenoise: 0.6,
  // SDXL 的 LoRA 链：[{ name: 'xxx.safetensors', strength: 0.8 }, ...]
  // 按顺序串进工作流，最多 5 个
    sdxlLoras: [
    { name: '', strength: 0.8 },
    { name: '', strength: 0.8 },
    { name: '', strength: 0.8 },
    { name: '', strength: 0.8 },
    { name: '', strength: 0.8 },
  ],
  // 是否在对话输入框右侧显示 ComfyUI 状态胶囊（关闭后仍可用设置页顶部控制条操作）
  showStatusSeat: true,

  // ---- 自定义工作流 ----
  /** 工作流 JSON 所在目录；留空 = ~/.dsh/easy-paint/workflows */
  customWorkflowsDir: '',
  /** 选中的工作流 id（从目录列表里选的，文件名去掉 .json） */
  customWorkflowId: '',
  /**
   * 参考图最长边上限（像素）。超过就等比缩到这个值再送进 ComfyUI。
   * 起因：图生图的 latent 由参考图尺寸决定，给一张 2560×1600 的图，
   * 采样像素量就是 1344×768 的 4 倍，纯采样时间也跟着涨 4 倍左右。
   * 设 0 = 不缩放，完全按原图尺寸出。
   */
  refMaxSide: 1536,
  /** 用「选择工作流文件」直接挑的绝对路径；非空时优先于 customWorkflowId */
  customWorkflowPath: '',
  /** 默认正面词，拼在提示词前面 */
  customPositive: '',
  /** 默认负面词 */
  customNegative: '',
  /** 步数 / CFG / 重绘强度：留空就用工作流里存的原值 */
  customSteps: null,
  customCfg: null,
  customEditDenoise: null,
  /** LoRA 文件名与强度；留空不注入 */
  customLora: '',
  customLoraStrength: 0.8,
  // 每个主模型上次保存时的采样参数记忆：{ '文件名': { steps, cfg } }
  // 切换主模型时优先恢复它；没有记忆（新装 / 恢复默认后）才用架构推荐值。
  modelParams: {},
  // 出图自检：off = 不自检 / light = 轻量（尺寸+文件大小）/ vision = 视觉模型检查
  selfCheck: 'off',
  // 视觉自检使用的 DSH 模型（provider + model id）
  selfCheckProvider: 'qwen3-omni-30b',
  selfCheckModel: '/models/Qwen3-Omni-30B-A3B-Instruct',
}

const COMFY_LOG = join(homedir(), '.dsh', 'easy-paint', 'comfyui.log')

const CONFIG_PATH = '/api/easy-paint/config'
const STATUS_PATH = '/api/easy-paint/status'
const MODELS_PATH = '/api/easy-paint/models'
const LAUNCH_PATH = '/api/easy-paint/launch'
const STOP_PATH = '/api/easy-paint/stop'
const VISION_MODELS_PATH = '/api/easy-paint/vision-models'
const DETECT_PATH = '/api/easy-paint/detect'
const BROWSE_PATH = '/api/easy-paint/browse'
const DRAW_PATH = '/api/easy-paint/draw'
const IMAGE_PATH = '/api/easy-paint/image'
const REVEAL_PATH = '/api/easy-paint/reveal'
const OPEN_OUTPUT_PATH = '/api/easy-paint/open-output'
const WORKFLOWS_PATH = '/api/easy-paint/workflows'
const BROWSE_WORKFLOWS_PATH = '/api/easy-paint/browse-workflows'
const READ_WORKFLOW_PATH = '/api/easy-paint/read-workflow'
  const UPLOAD_IMAGE_PATH = '/api/easy-paint/upload-image'
const STATE_DIR = join(homedir(), '.dsh', 'easy-paint')
const STATE_FILE = join(STATE_DIR, 'config.json')
// 模型列表缓存：ComfyUI 关着时设置页仍然有下拉可选，不用逼用户手打文件名
const MODELS_CACHE_FILE = join(STATE_DIR, 'models-cache.json')

/** 只接受 DEFAULTS 声明过的键，去掉 undefined/null。 */
/**
 * 从配置里挑出 DEFAULTS 认识的键。
 *
 * 注意空串的处理：多数字段空串是有意义的（比如 outputDir 清空表示只用 ComfyUI 的目录），
 * 但模型字段空串没意义——它只会让「默认模型」失效，出图时报「还没选模型」。
 * 所以模型字段的空串当作「没填」跳过，让 DEFAULTS 兜底。
 */
const MODEL_KEYS = new Set(['unet', 'clip', 'vae', 'checkpoint', 'zImageUnet', 'zImageClip', 'zImageVae'])

function sanitize(input) {
  const out = {}
  if (!input || typeof input !== 'object') return out
  for (const key of Object.keys(DEFAULTS)) {
    const value = input[key]
    if (value === undefined || value === null) continue
    if (value === '' && MODEL_KEYS.has(key)) continue
    // modelParams 是按模型名存的参数记忆，只接受纯对象，防止坏数据带进来
    if (key === 'modelParams') {
      if (typeof value === 'object' && !Array.isArray(value)) out[key] = value
      continue
    }
    out[key] = value
  }
  return out
}

function resolveConfig(patchConfig, fileConfig) {
  return { ...DEFAULTS, ...sanitize(patchConfig), ...sanitize(fileConfig) }
}

/**
 * 图片的「主目录」：ComfyUI 自己的 output\Easy Paint\。
 *
 * 工作流的 filename_prefix 带了这个子目录，所以图是 ComfyUI 直接写进去的，
 * 插件不搬运。用户想另存一份时填 outputDir，见 resolveCopyDir。
 */
function resolveOutputDir(cfg) {
  const root = comfyRoot(cfg)
  if (root === '') return ''
  return join(root, 'output', 'Easy Paint')
}

/**
 * 用户额外指定的输出目录（可选）。
 * 填了就在 ComfyUI 存完之后再复制一份过去；留空则只用 ComfyUI 那边。
 */
function resolveCopyDir(cfg) {
  const raw = typeof cfg.outputDir === 'string' ? cfg.outputDir.trim() : ''
  return raw === '' ? '' : raw
}

/* ------------------------------------------------------------ HTTP 小工具 ---- */

function respondJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

/**
 * 判断请求是不是「本机的、不是浏览器里其他网页发起的」调用。
 *
 * 只查 remoteAddress 挡不住跨站请求：浏览器里任何网页对
 * http://127.0.0.1:<port> 发 fetch 时，请求是从本机进程发出的，
 * remoteAddress 就是 127.0.0.1，第一道检查会直接放行。市场条目里
 * 「HTTP 路由没有访问检查，网页可以调用它们」说的就是这个洞。
 *
 * 补两道头检查（都不依赖 DSH 0.2.3 才有的统一准入 API）：
 *   1. Sec-Fetch-Site：现代浏览器对跨站/同站请求会带 cross-site / same-site
 *   2. Origin：带了就必须和 Host 同源，否则视为跨站
 * curl 和 DSH 前端自己的请求不受影响——前者不带这两个头，后者是同源 same-origin。
 */
function isLocalRequest(req) {
  const address = req?.socket?.remoteAddress ?? ''
  if (!(address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1')) return false

  const site = req?.headers?.['sec-fetch-site']
  if (site === 'cross-site' || site === 'same-site') return false

  const origin = req?.headers?.origin
  if (typeof origin === 'string' && origin !== '') {
    try {
      if (new URL(origin).host !== String(req.headers.host ?? '')) return false
    } catch {
      return false
    }
  }
  return true
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') { resolve({}); return }
      try { resolve(JSON.parse(text)) } catch { reject(new Error('请求体不是合法 JSON')) }
    })
    req.on('error', reject)
  })
}

/* ------------------------------------------------------------ 出图自检 ---- */

/** 从 PNG 头部读宽高（IHDR 在固定偏移，不需要第三方解码库）。 */
function pngSize(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null
  if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) return null
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

/**
 * 视觉自检用的提示词：要求模型只回一行 JSON，便于解析。 */
const VISION_CHECK_PROMPT = (prompt) => [
  '你是图片质检员。下面是一张 AI 生成的图片。',
  `生成时的描述是：「${prompt}」。`,
  '请判断两件事：',
  '1. 画面本身是否正常（有没有纯色/黑屏、严重畸形、明显崩坏、主体缺失）；',
  '2. 画面是否大致符合上面的描述。',
  '只输出一行 JSON，不要其他文字：',
  '{"ok": true 或 false, "reason": "不超过40字的中文说明"}',
].join('\n')

/**
 * 把一张图交给配置的视觉模型，返回模型输出的纯文本与结束原因。
 *
 * 视觉自检和 describe_image 两处都要走这条路：存附件 → 塞进 messages →
 * 读 stream → 收 finish。区别只在提示词和怎么用返回的文字，所以抽出来一份。
 *
 * 出错就抛，调用方自己决定怎么降级（自检是跳过，识图是直接报错）。
 */
async function runVision(services, buffer, fileName, promptText, opts) {
  const store = services.attachments
  const llm = services.llm
  if (!store || !llm) {
    throw new Error('当前 profile 缺少 attachments / llm 服务')
  }
  const { provider, model, maxTokens = 400, temperature = 0.1 } = opts

  const refs = await store.saveImages([{ data: buffer, mediaType: 'image/png', name: fileName }])
  const ref = refs[0]

  let text = ''
  let finishKind = ''
  let finishFailure = ''
  for await (const chunk of llm.stream({
    provider,
    model,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: promptText },
        { type: 'image', attachment: ref },
      ],
    }],
    maxTokens,
    temperature,
    signal: AbortSignal.timeout(90000),
  })) {
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
      text += chunk.text
    } else if (chunk?.type === 'finish') {
      // FinishReason 是对象（{kind:'stop'} 之类），不是字符串
      const reason = chunk.reason
      if (reason !== null && typeof reason === 'object') {
        finishKind = String(reason.kind ?? '')
        if (reason.failure !== undefined) finishFailure = JSON.stringify(reason.failure).slice(0, 200)
      } else {
        finishKind = String(reason ?? '')
      }
    }
  }

  // 真正的中断才直接放弃；max-tokens 仍交给调用方解析已有内容
  if (finishKind === 'error' || finishKind === 'aborted') {
    const detail = finishFailure === '' ? '' : '（' + finishFailure + '）'
    // xxx-vision 是识图插件生成的包装路由，失败最常见的原因是它依赖的上游没起
    const twin = provider.endsWith('-vision')
    throw new Error(twin
      ? provider + ' 是识图包装路由，但后端没有响应——检查该模型的 DSH 配置与上游服务，或改用不带 -vision 的模型' + detail
      : '模型调用中断（' + finishKind + '）' + detail)
  }

  return { text, finishKind }
}

/**
 * 视觉自检：把图存成 DSH 附件 → 连同提示词交给配置的视觉模型 → 解析 JSON 结论。
 * 需要 attachments + llm 两个服务；任一缺失则返回跳过原因。
 */
async function visionCheck(services, buffer, prompt, cfg) {
  const provider = String(cfg.selfCheckProvider ?? '').trim()
  const model = String(cfg.selfCheckModel ?? '').trim()
  if (provider === '' || model === '') {
    return { mode: 'vision', ok: true, skipped: true, issues: ['未配置视觉自检模型（provider / model 为空）'] }
  }

  // 自检是锦上添花：任何失败都只记进 issues，绝不影响出图本身
  let text = ''
  let finishKind = ''
  try {
    const r = await runVision(services, buffer, 'easy-paint-selfcheck.png', VISION_CHECK_PROMPT(prompt), {
      provider, model, maxTokens: 400, temperature: 0.1,
    })
    text = r.text
    finishKind = r.finishKind
  } catch (error) {
    return { mode: 'vision', ok: true, skipped: true, issues: [error?.message ?? String(error)] }
  }

  // 宽容解析：模型可能包了 ```json 或有前后缀文字
  const match = text.match(/\{[\s\S]*\}/u)
  if (!match) {
    return {
      mode: 'vision', ok: true, skipped: true,
      issues: [`视觉检查未返回可解析的 JSON（finish=${finishKind || 'unknown'}）`],
      raw: text.slice(0, 300),
    }
  }
  try {
    const parsed = JSON.parse(match[0])
    const ok = parsed?.ok === true
    const reason = typeof parsed?.reason === 'string' ? parsed.reason : ''
    return { mode: 'vision', ok, issues: ok ? [] : [reason || '视觉检查判定画面不合格'], raw: text.slice(0, 300) }
  } catch {
    return { mode: 'vision', ok: true, skipped: true, issues: ['视觉检查返回的 JSON 解析失败'], raw: text.slice(0, 300) }
  }
}

/* ------------------------------------------------------------ 路径探测 ---- */

/** 扫描时跳过的目录名，避免钻进系统目录或依赖树里出不来。 */
const SCAN_SKIP = new Set([
  'node_modules', '.git', '.cache', 'AppData', 'Windows', 'System32',
  '$Recycle.Bin', 'ProgramData', 'Temp', 'tmp', 'logs', 'output', 'input',
  'models', 'custom_nodes', '.venv', 'venv', 'python_embeded', 'standalone-env',
])

/** 见到 main.py 且同名目录里有这些之一，就认定是 ComfyUI 根目录。 */
const COMFY_MARKERS = ['comfy', 'custom_nodes', 'web', 'comfy_extras']

/** 这些相对路径里可能藏着能跑 main.py 的 Python。 */
const PYTHON_CANDIDATES = [
  join('python_embeded', 'python.exe'),
  join('.venv', 'Scripts', 'python.exe'),
  join('venv', 'Scripts', 'python.exe'),
  join('standalone-env', 'python.exe'),
  join('python', 'python.exe'),
]

/**
 * 在给定的一组起点下有限深度地找 ComfyUI 根目录。
 * @param roots 起始目录列表
 * @param maxDepth 递归深度上限
 * @param budgetMs 时间预算，超时返回已找到的
 */
async function scanComfy(roots, maxDepth, budgetMs) {
  const found = []
  const visited = new Set()
  const startedAt = Date.now()
  const MAX_RESULTS = 8

  const isComfyDir = (entries) => {
    const names = new Set(entries.map((e) => e.name))
    if (!names.has('main.py')) return false
    return COMFY_MARKERS.some((marker) => names.has(marker))
  }

  const visit = async (dir, depth) => {
    if (found.length >= MAX_RESULTS) return
    if (Date.now() - startedAt > budgetMs) return
    if (depth > maxDepth || visited.has(dir)) return
    visited.add(dir)

    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    if (isComfyDir(entries)) {
      found.push(dir)
      return
    }
    for (const entry of entries) {
      if (found.length >= MAX_RESULTS) return
      if (Date.now() - startedAt > budgetMs) return
      if (!entry.isDirectory()) continue
      if (SCAN_SKIP.has(entry.name)) continue
      if (entry.name.startsWith('.')) continue
      await visit(join(dir, entry.name), depth + 1)
    }
  }

  for (const root of roots) {
    if (found.length >= MAX_RESULTS) break
    if (Date.now() - startedAt > budgetMs) break
    await visit(root, 0)
  }

  // 给每个候选配上 Python 路径
  const candidates = []
  for (const workdir of found) {
    let python = ''
    for (const rel of PYTHON_CANDIDATES) {
      const candidate = join(workdir, rel)
      if (existsSync(candidate)) { python = candidate; break }
    }
    candidates.push({
      workdir,
      mainPy: join(workdir, 'main.py'),
      python,
      vramHint: existsSync(join(workdir, 'models')) ? 'has-models' : '',
    })
  }
  return { candidates, elapsedMs: Date.now() - startedAt, scannedDirs: visited.size }
}

/** 常见位置的粗扫描（首次安装用）。 */
async function detectComfyInstallations() {
  const home = homedir()
  const roots = [
    join('C:\\', 'Software'),
    join('C:\\', 'Software_Portable'),
    join('C:\\', 'Program Files'),
    join('D:\\', 'Software'),
    join('D:\\', 'ComfyUI'),
    join(home, 'Desktop'),
    join(home, 'Downloads'),
    join(home, 'Documents'),
    'C:\\',
    'D:\\',
  ].filter((p) => {
    try { return existsSync(p) } catch { return false }
  })
  if (roots.length === 0) return { candidates: [], elapsedMs: 0, scannedDirs: 0, scannedRoots: 0 }
  const result = await scanComfy(roots, 3, 12000)
  return { ...result, scannedRoots: roots.length }
}

/** 用户指定一个目录时，往深里扫（最多 5 层、30 秒）。 */
async function detectInCustomRoot(root) {
  const target = String(root ?? '').trim().replace(/[/\\]+$/u, '')
  if (target === '') return { candidates: [], error: '请先填一个目录' }
  if (!existsSync(target)) return { candidates: [], error: `路径不存在：${target}` }
  const result = await scanComfy([target], 5, 30000)
  return { ...result, scannedRoots: 1, customRoot: target }
}

/**
 * 在用户刚选中的目录里找 ComfyUI：先看自己是不是，再看直接子目录。
 *
 * 和 detectInCustomRoot 的区别：那个会往深里递归 5 层、要 30 秒；
 * 这个只走两层，几毫秒就回来，适合「点一下目录立刻判断」。
 * 用户手动指到 C:\Software\ComfyUI 这种上层目录时，也能一眼看出里面有没有。
 */
async function findComfyInDir(target) {
  const root = String(target ?? '').trim().replace(/[/\\]+$/u, '')
  if (root === '') return { candidates: [], checked: 0 }
  const candidates = []
  const collect = async (dir) => {
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return null }
    const names = new Set(entries.map((e) => e.name))
    const isComfy = names.has('main.py') && COMFY_MARKERS.some((m) => names.has(m))
    if (isComfy) {
      let python = ''
      for (const rel of PYTHON_CANDIDATES) {
        const candidate = join(dir, rel)
        if (existsSync(candidate)) { python = candidate; break }
      }
      candidates.push({
        workdir: dir,
        mainPy: join(dir, 'main.py'),
        python,
        vramHint: names.has('models') ? 'has-models' : '',
      })
    }
    return entries
  }

  // 自己先看一眼
  const entries = await collect(root)
  if (entries === null) return { candidates: [], checked: 0, error: '目录读不了' }

  // 自己不是 ComfyUI，就再看它的直接子目录
  let checked = 1
  if (candidates.length === 0) {
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (SCAN_SKIP.has(entry.name)) continue
      if (entry.name.startsWith('.')) continue
      await collect(join(root, entry.name))
      checked++
      if (candidates.length >= 8) break
    }
  }
  return { candidates, checked }
}
/* ------------------------------------------------------------ 路径校验 ---- */

/**
 * 同步判断某个目录像不像 ComfyUI 安装目录。
 * 设置页状态栏要区分「已设置路径但路径下没有 ComfyUI」，就得真去看一眼。
 * 只看 main.py + 标志子目录，一次 readdir 就够（同步版，给 status 用）。
 */
function isComfyDirSync(dir) {
  const target = String(dir ?? '').trim()
  if (target === '') return false
  try {
    if (!existsSync(target)) return false
    const names = new Set(readdirSync(target))
    return names.has('main.py') && COMFY_MARKERS.some((m) => names.has(m))
  } catch {
    return false
  }
}
/* ------------------------------------------------------------ 目录浏览 ---- */

/**
 * 列出某个目录下的子目录，供「连接到 ComfyUI」的目录树用。
 *
 * path 为空时返回所有磁盘盘符；否则返回该目录的直接子目录。
 * 每个子目录顺带标出是不是 ComfyUI 安装目录（含 main.py + comfy/custom_nodes 之类），
 * 前端就能把可疑的候选高亮出来，用户一眼看到该点哪个。
 */
/**
 * 列出某个目录下的子目录。
 *
 * @param target   要列出的目录；空串 = 列出盘符（仅 Windows）
 * @param options  { fileExt: '.json' } 时，除了子目录还会把符合后缀的文件
 *                 一并列进 files，供「选工作流」这类需要挑文件的场景使用
 */
async function listChildDirs(target, options = {}) {
  const isWindows = process.platform === 'win32'
  // 传字符串 '.json' 或正则 /\.json$/i 都行。
  // 之前只判断 typeof === 'string'，调用方传的是正则，就被静默当成空，
  // 结果明明有文件却一个都不列——这种失败太安静了，所以两种都接。
  const rawExt = options.fileExt
  const matchFile = rawExt instanceof RegExp
    ? (name) => rawExt.test(name)
    : (typeof rawExt === 'string' && rawExt !== ''
      ? (name) => name.toLowerCase().endsWith(rawExt.toLowerCase())
      : () => false)

  // 空路径 = 列出盘符
  if (target === '') {
    if (!isWindows) {
      return { path: '', parent: '', dirs: [{ name: '/', path: '/', isComfy: false }], files: [] }
    }
    const drives = []
    // 只试 A-Z 里的常见盘，statSync 一次就知道存不存在，比 wmic 快也不会弹窗
    for (const letter of 'CDEFGHIJ') {
      const root = `${letter}:\\`
      try { if (existsSync(root)) drives.push({ name: `${letter}:`, path: root, isComfy: false }) } catch { /* 无权限，跳过 */ }
    }
    return { path: '', parent: '', dirs: drives, files: [] }
  }

  const dir = resolve(target)
  const dirStat = await stat(dir)
  if (!dirStat.isDirectory()) throw Object.assign(new Error(`不是目录：${dir}`), { code: 'ENOTDIR' })

  const entries = await readdir(dir, { withFileTypes: true })
  const dirs = []
  const files = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      dirs.push({ name: entry.name, path: full, isComfy: false })
      continue
    }
    // 只有明确要挑文件时才列文件，选目录的场景保持原样
    if (entry.isFile() && matchFile(entry.name)) {
      files.push({ name: entry.name, path: full })
    }
  }
  // 名字排序：ComfyUI 排前面，其余按字母
  dirs.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))

  // 标出 ComfyUI 目录：只看 main.py 是否存在 + 有没有标志性子目录，读一次目录就够
  for (const item of dirs) {
    try {
      const sub = await readdir(item.path, { withFileTypes: true })
      const names = new Set(sub.map((e) => e.name))
      item.isComfy = names.has('main.py') && COMFY_MARKERS.some((m) => names.has(m))
      item.hasModels = names.has('models')
    } catch { /* 读不了就当普通目录 */ }
  }
  dirs.sort((a, b) => {
    if (a.isComfy !== b.isComfy) return a.isComfy ? -1 : 1
    return a.name.localeCompare(b.name, 'en', { numeric: true })
  })

  files.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))

  const parent = dirname(dir)
  return { path: dir, parent: parent === dir ? '' : parent, dirs, files }
}
/* ------------------------------------------------------------ 推荐模型 ---- */

/**
 * 新用户不知道该装什么模型，这里给出经过实测的一套。
 * 插件不下载、不校验哈希，只负责在设置页提示缺哪个文件。
 */
const RECOMMENDED_ZIMAGE = {
  unet: {
    file: 'z_image_turbo_int8_convrot.safetensors',
    dir: 'models/diffusion_models',
    label: 'Z-Image-Turbo · int8',
    note: '8 步蒸馏版，8 GB 显存实测约 18 秒一张。显存更紧张可换 nvfp4（4.2 GB）。',
  },
  clip: {
    file: 'qwen_3_4b_fp8_mixed.safetensors',
    dir: 'models/text_encoders',
    label: 'Qwen3-4B · fp8',
    note: '和 Qwen-Image 用的 qwen3vl_8b 不是同一个文件，别混用。',
  },
  vae: {
    file: 'ae.safetensors',
    dir: 'models/vae',
    label: 'AE · Flux 系 VAE',
    note: '和 Qwen-Image 的 VAE 不通用。',
  },
}

const RECOMMENDED_MODELS = {
  unet: {
    file: 'qwen_image_2.1_int8_convrot.safetensors',
    dir: 'models/diffusion_models',
    label: 'Qwen-Image 2.1 · int8',
    note: '原生版，25 步左右出图，画质更好。想快可换 turbo 版（10 步，速度约快一倍，画质略降）。',
  },
  clip: {
    file: 'qwen3vl_8b_w4a8.safetensors',
    dir: 'models/text_encoders',
    label: 'Qwen3-VL 8B · w4a8',
    note: '文本编码器，负责理解提示词。',
  },
  vae: {
    file: 'qwen_image_2.1_vae_bf16.safetensors',
    dir: 'models/vae',
    label: 'Qwen-Image 2.1 VAE · bf16',
    note: '解码器，负责把 latent 变成图片。',
  },
}

/** models 端点统一回传的推荐数据（两套架构的推荐清单） */
const RECOMMENDED_ALL = () => ({
  recommended: RECOMMENDED_MODELS,
  recommendedZImage: RECOMMENDED_ZIMAGE,
})

/* ------------------------------------------------------------- ComfyUI 侧 ---- */

/**
 * 把本地图片上传进 ComfyUI 的 input 目录。
 * LoadImage 节点只能读 input 目录内的文件，所以必须先传上去。
 * @returns ComfyUI 侧的文件名（可能带 subfolder 前缀）
 */
async function uploadImage(baseUrl, localPath) {
  const resolved = String(localPath ?? '').trim()
  if (resolved === '') throw new Error('图片路径为空')
  if (!existsSync(resolved)) throw new Error(`图片不存在：${resolved}`)
  const buffer = await readFile(resolved)
  const form = new FormData()
  form.append('image', new Blob([buffer]), basename(resolved))
  form.append('overwrite', 'true')
  const res = await fetch(`${baseUrl}/upload/image`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(120000),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`上传图片失败（${res.status}）：${text.slice(0, 300)}`)
  }
  const data = await res.json()
  const name = data?.name
  if (!name) throw new Error(`上传图片未返回文件名：${JSON.stringify(data).slice(0, 200)}`)
  const sub = typeof data?.subfolder === 'string' && data.subfolder !== '' ? `${data.subfolder}/` : ''
  return `${sub}${name}`
}

/**
 * 图生图 / 编辑工作流：把参考图通过 TextEncodeQwenImageEditPlus 注入条件，
 * 支持 1-3 张（image1/image2/image3）。
 *
 * ★ latent 用参考图本身（VAEEncode）而不是空 latent，denoise 默认 0.75：
 *   只有在 denoise=1 + 空 latent（整图重画）时，链式迭代才会逐轮累积过曝
 *   （实测 3 轮亮度 127→168、纯白占比 0.18%→24%）。
 *   改成 VAEEncode + 0.75 后同样 3 轮亮度仅 127→128.7、纯白 1.49%。
 */
/**
 * SDXL 文生图：单文件 checkpoint 同时提供 model / clip / vae。
 * CheckpointLoaderSimple 的输出：0 = MODEL，1 = CLIP，2 = VAE。
 * 采样参数是 SDXL 的常规取值（28 步 / CFG 7.5 / dpmpp_2m + karras）。
 */
/**
 * 往工作流里串 LoRA 链：每个 LoRA 接上一环的 (model, clip) 输出。
 * 返回最后一环的 [modelRef, clipRef] 与实际用上的个数。
 */
function sdxlLoraChain(prompt, startModel, startClip, loras) {
  let modelRef = startModel
  let clipRef = startClip
  const metaMap = modelsCache?.loraMeta ?? {}
  const list = Array.isArray(loras)
    ? loras.filter((l) => {
      if (!l || String(l.name ?? '').trim() === '') return false
      // SD1.5 的 LoRA 在 SDXL 底模上根本加载不了，直接跳过，避免白跑一趟
      const fam = metaMap[l.name]?.family ?? 'unknown'
      if (fam === 'sd15') return false
      return true
    })
    : []
  // 节点 id 从 30 起，避开主链 1-9 和参考图 20+
  list.slice(0, 5).forEach((lora, index) => {
    const id = String(30 + index)
    // 权重 0 是合法值（等于关掉这个 LoRA），所以不能走 clampNumber 的「0 回落到默认」。
    // 空串 / null / 非数字一律用默认 0.8。
    const loraStrength = lora.strength
    const numericStrength = Number(loraStrength)
    const strength = loraStrength === '' || loraStrength === null || loraStrength === undefined
      || !Number.isFinite(numericStrength)
      ? 0.8
      : Math.min(Math.max(numericStrength, 0), 2)
    prompt[id] = {
      class_type: 'LoraLoader',
      inputs: {
        model: modelRef,
        clip: clipRef,
        lora_name: String(lora.name),
        strength_model: strength,
        strength_clip: strength,
      },
    }
    modelRef = [id, 0]
    clipRef = [id, 1]
  })
  return { modelRef, clipRef, count: Math.min(list.length, 5) }
}

function buildSdxlWorkflow(cfg, args) {
  const preset = SIZE_PRESETS[cfg.size] ?? SIZE_PRESETS['1:1']
  const [width, height] = preset
  const steps = clampNumber(cfg.sdxlSteps, 28, 1, 60, true)
  const cfgScale = clampNumber(cfg.sdxlCfg, 7.5, 1, 20)
  const seed = resolveSeed(args)

  const prompt = {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: cfg.checkpoint } },
  }
  // 串上 LoRA 链（没配 LoRA 时 modelRef/clipRef 就是 checkpoint 的直出）
  const { modelRef, clipRef } = sdxlLoraChain(prompt, ['1', 0], ['1', 1], cfg.sdxlLoras)

  Object.assign(prompt, {
    2: { class_type: 'CLIPTextEncode', inputs: { clip: clipRef, text: sdxlPosText(cfg, args) } },
    3: { class_type: 'CLIPTextEncode', inputs: { clip: clipRef, text: sdxlNegText(cfg) } },
    // SDXL 是 4 通道 latent，用 EmptyLatentImage（不是 Qwen 的 EmptySD3LatentImage）
    4: { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: 1 } },
    5: {
      class_type: 'KSampler',
      inputs: {
        model: modelRef,
        positive: ['2', 0],
        negative: ['3', 0],
        latent_image: ['4', 0],
        seed,
        steps,
        cfg: cfgScale,
        sampler_name: 'dpmpp_2m',
        scheduler: 'karras',
        denoise: 1,
      },
    },
    6: { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
    7: {
      class_type: 'SaveImage',
      inputs: { images: ['6', 0], filename_prefix: 'Easy Paint/easy-paint-sdxl' },
    },
  })

  return { width, height, steps, cfgScale, seed, prompt }
}

/**
 * SDXL 图生图：VAEEncode 参考图作 latent + denoise < 1 保留原图结构。
 *
 * ⚠ 和 Qwen 的关键差异：SDXL 没有 TextEncodeQwenImageEditPlus 那种指令式编辑节点，
 *   只能「照着这张图重画一张」，不理解「把背景换成海边」这类指令。
 *   只取第一张参考图，不支持多图融合。
 */
function buildSdxlEditWorkflow(cfg, args, imageNames) {
  const preset = SIZE_PRESETS[cfg.size] ?? SIZE_PRESETS['1:1']
  const [width, height] = preset
  const steps = clampNumber(cfg.sdxlSteps, 28, 1, 60, true)
  const cfgScale = clampNumber(cfg.sdxlCfg, 7.5, 1, 20)
  // SDXL 重绘默认值比 Qwen 低：太高会变成整图重画
  const denoise = clampNumber(cfg.sdxlEditDenoise, 0.6, 0.1, 1)
  const seed = resolveSeed(args)

  const prompt = {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: cfg.checkpoint } },
    2: { class_type: 'LoadImage', inputs: { image: imageNames[0] } },
    3: { class_type: 'VAEEncode', inputs: { pixels: ['2', 0], vae: ['1', 2] } },
  }
  // 图生图同样串 LoRA 链
  const { modelRef, clipRef } = sdxlLoraChain(prompt, ['1', 0], ['1', 1], cfg.sdxlLoras)
  Object.assign(prompt, {
    4: { class_type: 'CLIPTextEncode', inputs: { clip: clipRef, text: sdxlPosText(cfg, args) } },
    5: { class_type: 'CLIPTextEncode', inputs: { clip: clipRef, text: sdxlNegText(cfg) } },
    6: {
      class_type: 'KSampler',
      inputs: {
        model: modelRef,
        positive: ['4', 0],
        negative: ['5', 0],
        latent_image: ['3', 0],
        seed,
        steps,
        cfg: cfgScale,
        sampler_name: 'dpmpp_2m',
        scheduler: 'karras',
        denoise,
      },
    },
    7: { class_type: 'VAEDecode', inputs: { samples: ['6', 0], vae: ['1', 2] } },
    8: {
      class_type: 'SaveImage',
      inputs: { images: ['7', 0], filename_prefix: 'Easy Paint/easy-paint-sdxl-edit' },
    },
  })

  return { width, height, steps, cfgScale, seed, denoise, edit: true, refCount: 1, prompt }
}

/**
 * 模型架构注册表。
 *
 * 每个架构声明：显示名、需要哪些模型槽位、默认采样参数、工作流构建函数。
 * 新增一个架构 = 在这里加一个对象 + 写 build/buildEdit 两个函数，
 * 其余（ComfyUI 通信、启动、自检、进度、路由）全部复用，不需要动。
 */

/* ============================================================ 自定义工作流 ==== */

/**
 * 用户从 ComfyUI「Save (API Format)」导出的 JSON 放在这个目录里，
 * 插件自动扫描、识别哪些参数可以改，然后像内置三套一样出图。
 *
 * 识别的原则：只认「字面量」（string/number/boolean）。
 * 连到别的节点的值（数组 [nodeId, index]）一律不动——改了会断链。
 */

const CUSTOM_WORKFLOW_EXT = /\.json$/i
/** listChildDirs 只认后缀字符串，别把上面那个正则传进去 */
const CUSTOM_WORKFLOW_SUFFIX = '.json'
const CUSTOM_SIDECAR_EXT = /\.draw\.json$/i
/** ComfyUI 的文本编码节点，class_type 里带 textencode 的都算 */
const TEXT_ENCODE_RE = /textencode/i
/** 采样器：KSampler / KSamplerAdvanced / SamplerCustom */
const SAMPLER_RE = /ksampler|sampler/i

/** 字面量才算是可改的输入位置；连线不动 */
function isLiteralValue(value) {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

/** 把 { id: node } 里满足条件的挑出来，按 id 排序保证稳定 */
function pickNodes(workflow, predicate) {
  return Object.entries(workflow)
    .filter(([, node]) => node && typeof node === 'object' && predicate(node))
    .sort((a, b) => {
      const na = Number(a[0])
      const nb = Number(b[0])
      if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb
      return String(a[0]).localeCompare(String(b[0]))
    })
}

/**
 * 找出这个工作流里哪些参数可以替换。
 * 返回 { prompt: {node, input}, negative: {...}, seed: {...}, steps: {...}, ... }
 */
function detectWorkflowSlots(workflow) {
  const slots = {}

  // 正向 / 负向提示词：文本编码节点里写死的字符串。
  // 先看节点标题里的 pos/neg，没有就按节点 id 顺序取前两个。
  const textNodes = pickNodes(workflow, (node) =>
    TEXT_ENCODE_RE.test(String(node.class_type ?? ''))
    && (isLiteralValue(node.inputs?.text) || isLiteralValue(node.inputs?.prompt)))

  const promptInputOf = (node) => (isLiteralValue(node.inputs?.text) ? 'text' : 'prompt')
  const negativeInputOf = (node) => {
    if (isLiteralValue(node.inputs?.negative_prompt)) return 'negative_prompt'
    return isLiteralValue(node.inputs?.text) ? 'text' : undefined
  }
  const titleOf = (entry) => String(entry?.[1]?._meta?.title ?? '')
  const byTitle = (re) => textNodes.find((entry) => re.test(titleOf(entry)))?.[0]

  const positiveEntry = textNodes.find(([id]) => id === byTitle(/pos|正/i)) ?? textNodes[0]
  if (positiveEntry) {
    slots.prompt = { node: positiveEntry[0], input: promptInputOf(positiveEntry[1]) }
  }
  const negativeEntry = textNodes.find(([id]) => id === byTitle(/neg|负/i))
    ?? textNodes.find(([id, node]) => id !== positiveEntry?.[0] && negativeInputOf(node))
  if (negativeEntry) {
    slots.negative = { node: negativeEntry[0], input: negativeInputOf(negativeEntry[1]) }
  } else if (positiveEntry && isLiteralValue(positiveEntry[1].inputs?.negative_prompt)) {
    // 有些自定义编码节点（如 TextEncodeQwenImage21）把正负都放同一个节点里
    slots.negative = { node: positiveEntry[0], input: 'negative_prompt' }
  }

  // 采样参数：KSampler / KSamplerAdvanced / SamplerCustom
  const sampler = pickNodes(workflow, (node) => SAMPLER_RE.test(String(node.class_type ?? '')))[0]
  if (sampler) {
    const [id, node] = sampler
    const inputs = node.inputs ?? {}
    for (const key of ['seed', 'noise_seed']) {
      if (isLiteralValue(inputs[key])) { slots.seed = { node: id, input: key }; break }
    }
    for (const key of ['steps', 'cfg', 'denoise']) {
      if (isLiteralValue(inputs[key])) slots[key] = { node: id, input: key }
    }
  }

  // 画幅：同时有 width / height 字面量的节点（EmptyLatentImage 一类）
  const latent = pickNodes(workflow, (node) =>
    isLiteralValue(node.inputs?.width) && isLiteralValue(node.inputs?.height))[0]
  if (latent) {
    slots.width = { node: latent[0], input: 'width' }
    slots.height = { node: latent[0], input: 'height' }
  }

  // 输入图：LoadImage 的 image；第二个变 image2
  const loaders = pickNodes(workflow, (node) =>
    /loadimage/i.test(String(node.class_type ?? '')) && isLiteralValue(node.inputs?.image))
  if (loaders[0]) slots.image = { node: loaders[0][0], input: 'image' }
  if (loaders[1]) slots.image2 = { node: loaders[1][0], input: 'image' }

  // LoRA：已经有 LoraLoader 就用它的 lora_name
  const loraNode = pickNodes(workflow, (node) =>
    /lora/i.test(String(node.class_type ?? '')) && isLiteralValue(node.inputs?.lora_name))[0]
  if (loraNode) slots.lora = { node: loraNode[0], input: 'lora_name' }

  return slots
}

/** 默认参数 = 检测到的字面量值，让设置页能显示这个工作流原本是多少步、什么画幅 */
function detectWorkflowDefaults(workflow, slots) {
  const out = {}
  const skip = new Set(['prompt', 'negative', 'image', 'image2', 'lora'])
  for (const [name, slot] of Object.entries(slots)) {
    if (skip.has(name)) continue
    const value = workflow?.[slot.node]?.inputs?.[slot.input]
    if (isLiteralValue(value)) out[name] = value
  }
  return out
}

/** 工作流文件名 → 稳定 id（去掉扩展名，非字母数字换成横线） */
function customWorkflowId(fileName) {
  return String(fileName).replace(/\.json$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-')
}

/** 读同名的 .draw.json 覆盖文件（人工纠正识别错误用） */
async function readWorkflowSidecar(dir, fileName) {
  try {
    const text = await readFile(join(dir, fileName.replace(/\.json$/i, '.draw.json')), 'utf8')
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * 扫工作流目录，逐个解析并识别参数位置。
 * 单个文件坏了不影响整库，只在 errors 里记一条。
 */
async function discoverCustomWorkflows(dir) {
  const workflows = []
  const errors = []
  if (!dir) return { dir: '', workflows, errors }
  let names
  try {
    names = await readdir(dir)
  } catch {
    // 目录还不存在是常见情况：ComfyUI 在用户第一次保存工作流之前不会创建它。
    // 这里顺手建一个，用户存完工作流刷新就能看到，不用自己去翻文件夹。
    try {
      await mkdir(dir, { recursive: true })
      names = []
    } catch {
      return { dir, workflows, errors: [{ file: dir, error: '目录不存在，也创建不了' }] }
    }
  }
  for (const name of names
    .filter((entry) => CUSTOM_WORKFLOW_EXT.test(entry) && !CUSTOM_SIDECAR_EXT.test(entry))
    .sort()) {
    const file = join(dir, name)
    let raw
    try {
      raw = JSON.parse(await readFile(file, 'utf8'))
    } catch (error) {
      errors.push({ file: name, error: 'JSON 解析失败：' + (error?.message ?? String(error)) })
      continue
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push({ file: name, error: '不是 ComfyUI API 格式（应为「节点 id → 节点对象」的扁平结构）' })
      continue
    }
    // 真正的 API 格式：每个值都是对象且带 class_type
    const looksLikeApi = Object.values(raw).every((node) =>
      node && typeof node === 'object' && !Array.isArray(node) && typeof node.class_type === 'string')
    if (!looksLikeApi) {
      errors.push({ file: name, error: '不是 ComfyUI API 格式，可能是普通 Save 的 UI 图；请在 ComfyUI 里用 Save (API Format) 重新导出' })
      continue
    }
    const sidecar = await readWorkflowSidecar(dir, name)
    const detected = detectWorkflowSlots(raw)
    workflows.push({
      id: customWorkflowId(name),
      label: sidecar?.label ?? customWorkflowId(name),
      task: sidecar?.task ?? (detected.image ? 'img2img' : 't2i'),
      file: name,
      dir,
      // 人工覆盖优先：sidecar 里写了就用 sidecar 的
      slots: { ...detected, ...(sidecar?.slots ?? {}) },
      defaults: { ...detectWorkflowDefaults(raw, detected), ...(sidecar?.defaults ?? {}) },
      notes: sidecar?.notes ?? '',
    })
  }
  return { dir, workflows, errors }
}

/** 按 id 找一个工作流条目 */
async function findCustomWorkflow(dir, id) {
  const { workflows } = await discoverCustomWorkflows(dir)
  return workflows.find((entry) => entry.id === id)
}

/** 把值写进识别出来的槽位；value 为空就跳过（保留工作流原值） */
function setWorkflowSlot(workflow, entry, name, value) {
  if (value === undefined || value === null) return false
  const slot = entry.slots?.[name]
  if (!slot || Array.isArray(slot)) return false
  const node = workflow[slot.node]
  if (!node?.inputs) return false
  node.inputs[slot.input] = value
  return true
}

/**
 * 从自定义工作流构建一个可提交的 prompt。
 * args: { prompt, negative, width, height, steps, cfg, seed, denoise, imageNames }
 */
/**
 * ComfyUI 普通 Save 存出来的界面格式长这样：{ nodes: [...], links: [...], version }
 * API 格式则是平铺的 { "3": { class_type, inputs } }。两者结构完全不同。
 */
function isUiFormatWorkflow(value) {
  if (Array.isArray(value) || typeof value !== 'object' || value === null) return false

  // links 是界面独有的连线表，API 格式里没有
  if (Array.isArray(value.links)) return true

  // nodes 数组：元素带 type 就是界面节点
  if (Array.isArray(value.nodes)) {
    const first = value.nodes[0]
    if (first === undefined || first === null) return true
    return typeof first === 'object' && typeof first.type === 'string'
  }

  return false
}

/**
 * 把读工作流时抛出的各种错误翻译成用户能看懂的一句话。
 * 用户最常踩的坑是直接用 ComfyUI 的 Save 存了界面图，这里单独点名。
 */
function describeWorkflowError(error, value) {
  if (value !== undefined && isUiFormatWorkflow(value)) {
    return '这是普通 Save 导出的界面图，插件读不了。请在 ComfyUI 里用「Save (API Format)」重新导出。'
  }
  const code = error?.code
  if (code === 'ENOENT') return '文件不存在'
  if (code === 'EACCES') return '没有读取权限'
  if (error instanceof SyntaxError) return '文件内容不是合法的 JSON'
  return error?.message ?? String(error)
}

async function buildCustomWorkflow(cfg, args) {
  // 两种来源：
  //   1. 用户用「选择工作流文件」直接挑了一个 JSON —— 用绝对路径，不管它在哪
  //   2. 用户从目录列表里选了一个 —— 按 id 在目录里找
  const pickedPath = String(cfg.customWorkflowPath ?? '').trim()
  let entry
  let filePath
  if (pickedPath !== '') {
    if (!existsSync(pickedPath)) {
      throw new Error('选中的工作流文件不在了：' + pickedPath + '。请到设置页重新选一次。')
    }
    let raw
    try {
      raw = JSON.parse(await readFile(pickedPath, 'utf8'))
    } catch (error) {
      throw new Error('工作流文件读不出来：' + (error?.message ?? String(error)))
    }
    const detected = detectWorkflowSlots(raw)
    entry = {
      id: customWorkflowId(basename(pickedPath)),
      label: basename(pickedPath).replace(/\.json$/i, ''),
      file: basename(pickedPath),
      dir: dirname(pickedPath),
      slots: detected,
      defaults: detectWorkflowDefaults(raw, detected),
    }
    filePath = pickedPath
  } else {
    const dir = resolveCustomWorkflowDir(cfg)
    const id = String(cfg.customWorkflowId ?? '').trim()
    if (id === '') {
      throw new Error('还没选自定义工作流。请到 DSH 设置 → Easy Paint → 自定义工作流 里选一个文件。')
    }
    entry = await findCustomWorkflow(dir, id)
    if (!entry) {
      throw new Error('找不到工作流「' + id + '」：它可能被删掉了。请到设置页点「刷新列表」重新选择。')
    }
    filePath = join(entry.dir, entry.file)
  }
  const workflow = JSON.parse(await readFile(filePath, 'utf8'))

  // 正向 / 负向提示词
  const positive = joinPrompt(cfg.customPositive, args.prompt)
  setWorkflowSlot(workflow, entry, 'prompt', positive)
  const negative = joinPrompt(cfg.customNegative, args.negative)
  if (negative !== '') setWorkflowSlot(workflow, entry, 'negative', negative)

  // 采样参数：用户填了才覆盖，没填沿用工作流原值
  if (args.steps !== undefined && args.steps !== null) setWorkflowSlot(workflow, entry, 'steps', args.steps)
  if (args.cfg !== undefined && args.cfg !== null) setWorkflowSlot(workflow, entry, 'cfg', args.cfg)
  if (args.denoise !== undefined && args.denoise !== null) setWorkflowSlot(workflow, entry, 'denoise', args.denoise)

  // 画幅：只有工作流暴露了 width/height 才改
  if (args.width) setWorkflowSlot(workflow, entry, 'width', args.width)
  if (args.height) setWorkflowSlot(workflow, entry, 'height', args.height)

  // 种子
  const seed = resolveSeed(args)
  setWorkflowSlot(workflow, entry, 'seed', seed)

  // 输入图：有槽位才塞，没槽位说明这个工作流不吃图
  const imageNames = Array.isArray(args.imageNames) ? args.imageNames : []
  if (imageNames[0]) setWorkflowSlot(workflow, entry, 'image', imageNames[0])
  if (imageNames[1]) setWorkflowSlot(workflow, entry, 'image2', imageNames[1])

  // LoRA：工作流里有 LoraLoader 槽位才改
  const loraName = String(cfg.customLora ?? '').trim()
  if (loraName !== '') {
    const ok = setWorkflowSlot(workflow, entry, 'lora', loraName)
    if (ok) {
      const slot = entry.slots.lora
      const node = workflow[slot.node]
      const strength = clampNumber(cfg.customLoraStrength, 0.8, -2, 2)
      if (node?.inputs && typeof node.inputs.strength_model === 'number') node.inputs.strength_model = strength
      if (node?.inputs && typeof node.inputs.strength_clip === 'number') node.inputs.strength_clip = strength
    }
  }

  const readBack = (name) => {
    const slot = entry.slots?.[name]
    if (!slot) return null
    const value = Number(workflow?.[slot.node]?.inputs?.[slot.input])
    return Number.isFinite(value) ? value : null
  }

  return {
    width: readBack('width'),
    height: readBack('height'),
    steps: readBack('steps'),
    cfgScale: readBack('cfg'),
    seed,
    prompt: workflow,
    workflowLabel: entry.label,
  }
}

/**
 * 自定义工作流目录。
 *
 * 优先级：
 *   1. 用户在设置页手动指定的目录（customWorkflowsDir）
 *   2. ComfyUI 自己的 workflow 目录：<comfyRoot>/user/default/workflows
 *      （ComfyUI 的 folder_paths.py 里 user_directory = <base_path>/user，
 *       工作流就存在 user/default/workflows 下）
 *   3. 都没有就退回插件自己的 ~/.dsh/easy-paint/workflows
 *
 * 这样用户不用手动复制文件：在 ComfyUI 里存过的工作流直接就能选到。
 */
function resolveCustomWorkflowDir(cfg) {
  const raw = String(cfg?.customWorkflowsDir ?? '').trim()
  if (raw !== '') return raw
  const root = comfyRoot(cfg)
  if (root !== '') return join(root, 'user', 'default', 'workflows')
  return join(STATE_DIR, 'workflows')
}
const ARCHITECTURES = {
  'qwen-image': {
    id: 'qwen-image',
    label: 'Qwen-Image',
      shortLabel: 'Qwen',
    // 设置页要显示哪些模型字段
    modelSlots: ['unet', 'clip', 'vae'],
    // models 端点要查哪些 ComfyUI 加载器节点
    modelKinds: ['unet', 'clip', 'vae'],
    defaults: { steps: 10, cfg: 1 },
    supportsEdit: true,
    editKind: 'instruction',
    editNote: '支持指令式编辑：能理解「把背景换成海边」这类描述',
    build: buildQwenWorkflow,
    buildEdit: buildQwenEditWorkflow,
  },
  sdxl: {
    id: 'sdxl',
    label: 'SDXL',
      shortLabel: 'SDXL',
    modelSlots: ['checkpoint'],
    modelKinds: ['checkpoints'],
    defaults: { steps: 28, cfg: 7.5 },
    supportsEdit: true,
    editKind: 'repaint',
    editNote: '标准重绘：只能「照着这张图再画一张」，不支持指令式编辑',
    build: buildSdxlWorkflow,
    buildEdit: buildSdxlEditWorkflow,
  },
  'z-image': {
    id: 'z-image',
    label: 'Z-Image',
    shortLabel: 'Z-Image',
    // 分离式三件套，但和 Qwen 不是同一套文件，所以用独立字段，切架构不丢选择
    modelSlots: ['zImageUnet', 'zImageClip', 'zImageVae'],
    modelKinds: ['unet', 'clip', 'vae'],
    defaults: { steps: 8, cfg: 1 },
    // 官方 Z-Image-Edit 还没发布，但 Turbo 可以走标准重绘做图生图
    supportsEdit: true,
    editKind: 'repaint',
    editNote: '标准重绘：只能「照着这张图再画一张」，不支持「把杯子变红其他不动」这类指令',
    build: buildZImageWorkflow,
    buildEdit: buildZImageEditWorkflow,
  },
  custom: {
    id: 'custom',
    label: '自定义工作流',
    shortLabel: '自定义',
    // 没有固定的模型槽位：用哪些模型完全由工作流自己决定
    modelSlots: [],
    modelKinds: [],
    // 采样参数以工作流里存的值为准，这里只是兜底
    defaults: { steps: null, cfg: null },
    // 工作流里有没有 LoadImage 决定了它能不能吃图，不在这里写死
    supportsEdit: true,
    editKind: 'repaint',
    editNote: '能不能吃参考图取决于工作流本身：里面有 LoadImage 节点就会自动接上',
    build: buildCustomWorkflow,
    buildEdit: buildCustomWorkflow,
  },
}

/** 最近一次提交任务用的架构：状态座据此显示「Qwen 出图中」还是「SDXL 出图中」 */
let lastBusyArch = ''

/** 把默认正面词拼到用户描述前面；没填就直接用描述 */
function joinPrompt(prefix, prompt) {
  const head = String(prefix ?? '').trim()
  const body = String(prompt ?? '').trim()
  if (head === '') return body
  if (body === '') return head
  return `${head}, ${body}`
}

function qwenPosText(cfg, args) {
  return joinPrompt(cfg.qwenPositive, args.prompt)
}

function qwenNegText(cfg) {
  return String(cfg.qwenNegative ?? '')
}

function sdxlPosText(cfg, args) {
  return joinPrompt(cfg.sdxlPositive, args.prompt)
}

function sdxlNegText(cfg) {
  return String(cfg.sdxlNegative ?? '')
}

/**
 * 直接扫 ComfyUI 的 models 目录列文件，不依赖 ComfyUI 是否运行。
 * 新旧目录名都兼容（diffusion_models / unet，text_encoders / clip）。
 */
const MODEL_FILE_RE = /\.(safetensors|ckpt|pt|pth|bin|gguf)$/i

const MODEL_SUBDIRS = {
  unet: ['diffusion_models', 'unet'],
  clip: ['text_encoders', 'clip'],
  vae: ['vae'],
  checkpoints: ['checkpoints'],
  loras: ['loras'],
}

async function listFromDisk(modelsRoot, subs) {
  const out = []
  for (const sub of subs) {
    const dir = join(modelsRoot, sub)
    try {
      const entries = await readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isFile() && MODEL_FILE_RE.test(entry.name)) {
          out.push(entry.name)
        } else if (entry.isDirectory()) {
          // ComfyUI 支持 models/loras/子目录/文件，往里再扫一层
          try {
            const inner = await readdir(join(dir, entry.name), { withFileTypes: true })
            for (const f of inner) {
              if (f.isFile() && MODEL_FILE_RE.test(f.name)) out.push(entry.name + "/" + f.name)
            }
          } catch {}
        }
      }
    } catch {}
  }
  return Array.from(new Set(out)).sort((a, b) => a.localeCompare(b))
}

/** 解析 models 目录的绝对路径：优先用自定义 modelsDir，否则 <comfyWorkdir>/models */
function resolveModelsDir(cfg) {
  const custom = String(cfg?.modelsDir ?? '').trim()
  if (custom !== '') return custom
  const root = comfyRoot(cfg)
  return root === '' ? '' : join(root, 'models')
}

/** 从配置推导 ComfyUI 根目录 */
function comfyRoot(cfg) {
  const workdir = String(cfg?.comfyWorkdir ?? '').trim()
  if (workdir !== '') return workdir
  const mainPy = String(cfg?.comfyMainPy ?? '').trim()
  if (mainPy !== '') return dirname(mainPy)
  return ''
}

/**
 * 读 LoRA 文件（safetensors）头部的 __metadata__.ss_base_model_version。
 * 多数 Civitai / A1111 训练出来的 LoRA 带这个字段；没有就返回空串。
 * header 格式：前 8 字节小端 uint64 = JSON 字节长度，紧接着是 JSON。
 */
/** 读 LoRA 文件（safetensors）头部的 __metadata__ 里记录的底模标识，读不到返回空串 */
async function readLoraBaseModel(filePath) {
  try {
    const handle = await open(filePath, 'r')
    try {
      const lenBuf = Buffer.alloc(8)
      await handle.read(lenBuf, 0, 8, 0)
      const headerLen = Number(lenBuf.readBigUInt64LE(0))
      if (!Number.isFinite(headerLen) || headerLen <= 0 || headerLen > 50 * 1024 * 1024) return ''
      const headerBuf = Buffer.alloc(headerLen)
      await handle.read(headerBuf, 0, headerLen, 8)
      const header = JSON.parse(headerBuf.toString('utf8'))
      const meta = header?.__metadata__ ?? {}
      // 优先级：具体底模名 > 架构版本 > modelspec 架构。
      // ss_sd_model_name 记的是训练时用的具体底模（如 Illustrious-XL-v1.0），
      // ss_base_model_version 只是架构级（sdxl_base_v1-0），粗一档会漏掉变体。
      const raw = meta.ss_sd_model_name
        ?? meta.ss_base_model_version
        ?? meta['modelspec.architecture']
        ?? ''
      return typeof raw === 'string' ? raw : ''
    } finally {
      await handle.close()
    }
  } catch {
    // 文件读不了（权限、损坏、不是 safetensors）一律当作「判不了」，不影响出图
    return ''
  }
}

/** 把底模标识归一成 illustrious / pony / noob / sdxl / sd15 / unknown */
function normalizeBaseModel(raw) {
  const s = String(raw ?? '').toLowerCase()
  if (s === '') return 'unknown'
  if (s.includes('illustrious')) return 'illustrious'
  if (s.includes('pony')) return 'pony'
  if (s.includes('noob')) return 'noob'
  if (s.includes('sdxl') || s.includes('sd_xl')) return 'sdxl'
  if (s.includes('anything')) return 'sd15'
  if (s.includes('sd_v1') || s.includes('sd1') || s.includes('sd_1') || s.includes('1.5')) return 'sd15'
  return 'unknown'
}

/** 取架构定义，非法值回落到 Qwen-Image */
function resolveArch(cfg) {
  return ARCHITECTURES[cfg?.arch] ?? ARCHITECTURES['qwen-image']
}

/**
 * 出图前检查当前架构需要的模型字段有没有填。
 * 不检查的话会把空字符串塞进工作流，ComfyUI 那边报的错很难懂。
 */
function assertArchModels(cfg) {
  const arch = resolveArch(cfg)
  // 自定义工作流没有固定模型槽位：模型全由工作流自己挑，这里无处可查
  if (arch.modelSlots.length === 0) return
  const labels = {
    unet: '主模型',
    clip: '文本编码器',
    vae: 'VAE',
    checkpoint: 'Checkpoint',
    zImageUnet: '主模型',
    zImageClip: '文本编码器',
    zImageVae: 'VAE',
  }
  const missing = arch.modelSlots.filter((slot) => String(cfg[slot] ?? '').trim() === '')
  if (missing.length === 0) return
  const names = missing.map((slot) => labels[slot] ?? slot).join('、')
  throw new Error(
    `当前架构是 ${arch.label}，但还没选模型：${names}。`
    + '请到 DSH 设置 → Easy Paint → 模型设置里选择，然后重试。',
  )
}

/**
 * 当前配置和所选模型是否匹配。
 *
 * 起因：非 turbo 的 Qwen 模型配 CFG=1（turbo 蒸馏版的参数）时，提示词几乎
 * 没有引导力，图生图会表现得像「不响应描述」——但界面上一点提示都没有，
 * 用户只能靠出图后自己发现。
 *
 * 返回空数组表示没问题。只返回「可展示的一句话」，具体措辞交给前端翻译。
 */
/**
 * 所有架构的参数越界检查。
 *
 * 注意：这里检查的是「配置文件里全部三个架构的参数」，不是只看当前选的架构。
 * 起因是用户在设置页把 SDXL 步数改成 32（超出 25–30），但当前架构是 Qwen，
 * 只校验当前架构就漏掉了，状态胶囊不会变黄。而设置页前端的汇总本来就覆盖
 * 三个架构，两边行为必须一致，否则同一个问题在设置页有提示、在胶囊上没动静。
 */
function computeParamIssues(cfg) {
  const issues = []

  // Qwen-Image：turbo 版与原生版区间不同
  {
    const unet = String(cfg.unet ?? '').trim()
    // 没选模型不判——空字符串会被当成「非 turbo」，那是误报
    if (unet !== '') {
      const turbo = unet.toLowerCase().includes('turbo')
      const steps = Number(cfg.qwenSteps)
      const cfgScale = Number(cfg.qwenCfg)

      if (Number.isFinite(cfgScale)) {
        if (!turbo && cfgScale < 2.5) issues.push('cfgLowNative')
        if (!turbo && cfgScale > 4) issues.push('cfgHighNative')
        if (turbo && cfgScale > 1) issues.push('cfgHighTurbo')
      }
      if (Number.isFinite(steps) && steps > 0) {
        const low = turbo ? 8 : 20
        const high = turbo ? 12 : 30
        if (steps < low || steps > high) issues.push('stepsOutOfRange')
      }
    }
  }

  // SDXL：预警范围与文案里的推荐范围一致（CFG 7–8、步数 25–30）
  {
    const steps = Number(cfg.sdxlSteps)
    const cfgScale = Number(cfg.sdxlCfg)
    if (Number.isFinite(cfgScale)) {
      if (cfgScale < 7) issues.push('sdxlCfgLow')
      if (cfgScale > 8) issues.push('sdxlCfgHigh')
    }
    if (Number.isFinite(steps) && steps > 0 && (steps < 25 || steps > 30)) {
      issues.push('sdxlStepsOutOfRange')
    }
  }

  // Z-Image-Turbo：按 CFG 1 训练，步数 8 是官方甜点
  {
    const steps = Number(cfg.zImageSteps)
    const cfgScale = Number(cfg.zImageCfg)
    if (Number.isFinite(cfgScale) && cfgScale > 1) issues.push('zimageCfgHigh')
    if (Number.isFinite(steps) && steps > 0 && (steps < 6 || steps > 12)) {
      issues.push('zimageStepsOutOfRange')
    }
  }

  return issues
}

/**
 * 图生图要不要缩参考图，以及能缩到多大。
 *
 * ImageScaleToMaxDimension 是较新版本 ComfyUI 才有的节点，没有就不能插——
 * 插进去整条工作流会以「节点不存在」失败。所以先问一次 /object_info，
 * 结果按 baseUrl 缓存在模块级：同一个 ComfyUI 进程不用每次都问。
 */
const refScaleNodeCache = new Map()
async function resolveRefScaleOptions(cfg, baseUrl) {
  const maxSide = Math.max(0, Math.trunc(Number(cfg.refMaxSide) || 0))
  if (maxSide === 0) return undefined

  const key = String(baseUrl ?? '')
  if (refScaleNodeCache.has(key)) {
    return { refScaleMax: maxSide, hasScaleNode: refScaleNodeCache.get(key) }
  }
  let supported = false
  try {
    const res = await comfyFetch(`${baseUrl}/object_info/ImageScaleToMaxDimension`, {}, 15000)
    const data = await res.json()
    supported = data !== null && typeof data === 'object' && Object.keys(data).length > 0
  } catch {
    // 问不到就当没有：宁可慢一点，也别让出图直接失败
    supported = false
  }
  refScaleNodeCache.set(key, supported)
  return { refScaleMax: maxSide, hasScaleNode: supported }
}
/**
 * 给参考图接上「最长边缩到 maxSide」的节点。
 *
 * 起因是实测：同一套 8 步 turbo 参数，1344×768 的图生图出一张约 20 秒，
 * 2560×1600 的明显久得多——像素量正好 4 倍，采样时间也差不多 4 倍。
 * 图生图的 latent 就来自参考图本身，所以给多大图就按多大算。
 *
 * 用 ComfyUI 内置的 ImageScaleToMaxDimension：最长边缩到 maxSide，
 * 另一边等比，不拉伸不裁切。节点不存在时调用方传 hasScaleNode=false，
 * 这边根本不会被调用，行为退回原样。
 *
 * @returns 映射函数：index → 第 index 张参考图在 LoadImage 之后该被谁读取
 */
function attachRefScale(prompt, baseId, count, maxSide) {
  const scaleIds = []
  for (let index = 0; index < count; index += 1) {
    const srcId = String(baseId + index)
    const scaleId = String(baseId + 10 + index)
    prompt[scaleId] = {
      class_type: 'ImageScaleToMaxDimension',
      inputs: { image: [srcId, 0], upscale_method: 'lanczos', largest_size: maxSide },
    }
    scaleIds.push(scaleId)
  }
  return (index) => {
    const id = scaleIds[index]
    return id === undefined ? [String(baseId + index), 0] : [id, 0]
  }
}
function buildQwenEditWorkflow(cfg, args, imageNames, options) {
  // 采样参数一律来自设置页；调用参数不参与（用户要求严格限制）
  const preset = SIZE_PRESETS[cfg.size] ?? SIZE_PRESETS['1:1']
  const [width, height] = preset
  const steps = clampNumber(cfg.qwenSteps, 25, 1, 60, true)
  const cfgScale = clampNumber(cfg.qwenCfg, 2.5, 1, 8)
  const denoise = clampNumber(cfg.qwenEditDenoise, 1, 0.1, 1)
  const seed = resolveSeed(args)

  const prompt = {
    1: { class_type: 'UNETLoader', inputs: { unet_name: cfg.unet, weight_dtype: 'default' } },
    2: { class_type: 'CLIPLoader', inputs: { clip_name: cfg.clip, type: 'qwen_image' } },
    3: { class_type: 'VAELoader', inputs: { vae_name: cfg.vae } },
    4: {
      class_type: 'TextEncodeQwenImageEditPlus',
      inputs: {
        clip: ['2', 0],
        prompt: qwenPosText(cfg, args),
        vae: ['3', 0],
      },
    },
    5: {
      class_type: 'CLIPTextEncode',
      inputs: { clip: ['2', 0], text: qwenNegText(cfg) },
    },
    // latent 用参考图本身编码（不是空 latent）：配合 denoise < 1 保留原图，
    // 避免"整图重画"导致的逐轮过曝。实测 denoise 0.75 连续 3 轮亮度仅 +0.5。
    6: { class_type: 'VAEEncode', inputs: { pixels: ['20', 0], vae: ['3', 0] } },
    7: {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: ['4', 0],
        negative: ['5', 0],
        latent_image: ['6', 0],
        seed,
        steps,
        cfg: cfgScale,
        sampler_name: 'euler',
        scheduler: 'simple',
        denoise,
      },
    },
    8: { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
    9: { class_type: 'SaveImage', inputs: { images: ['8', 0], filename_prefix: 'Easy Paint/easy-paint-edit' } },
  }

  // 每张参考图挂一个 LoadImage，接进 TextEncodeQwenImageEditPlus 的 imageN
  // （节点 20 是第一张，同时被节点 6 的 VAEEncode 用作 latent 来源）
  //
  // 参考图过大时在 LoadImage 后面接 ImageScaleToMaxDimension：
  // latent 直接来自参考图，不缩就是按原图尺寸采样——2560×1600 的像素量
  // 是 1344×768 的 4 倍，采样时间也差不多 4 倍。
  const refOut = options?.refScaleMax > 0 && options?.hasScaleNode === true
    ? attachRefScale(prompt, 20, Math.min(imageNames.length, 3), options.refScaleMax)
    : (index) => [String(20 + index), 0]
  imageNames.slice(0, 3).forEach((name, index) => {
    const nodeId = String(20 + index)
    prompt[nodeId] = { class_type: 'LoadImage', inputs: { image: name } }
    prompt[4].inputs[`image${index + 1}`] = refOut(index)
  })
  // latent 也取自缩放后的图，否则采样尺寸还是原图那么大
  prompt[6].inputs.pixels = refOut(0)

  return { width, height, steps, cfgScale, seed, denoise, prompt, edit: true, refCount: imageNames.length }
}

function zImagePosText(cfg, args) {
  return joinPrompt(cfg.zImagePositive, args.prompt)
}

function zImageNegText(cfg) {
  return String(cfg.zImageNegative ?? '').trim()
}

/**
 * Z-Image 文生图和图生图共用的加载链。
 * 返回 1–5 号节点（UNET / CLIP / VAE / 正向编码 / AuraFlow）和是否要用真实负面词。
 * CFG=1 时负面条件完全不参与计算，用 ConditioningZeroOut 能省掉一次文本编码；
 * 用户把 CFG 调高时才有必要走真正的负面词编码。
 */
function zImageBaseNodes(cfg, args, cfgScale) {
  const nodes = {
    1: { class_type: 'UNETLoader', inputs: { unet_name: cfg.zImageUnet, weight_dtype: 'default' } },
    2: {
      class_type: 'CLIPLoader',
      inputs: { clip_name: cfg.zImageClip, type: 'lumina2', device: 'default' },
    },
    3: { class_type: 'VAELoader', inputs: { vae_name: cfg.zImageVae } },
    4: { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: zImagePosText(cfg, args) } },
    // ModelSamplingAuraFlow 夹在 UNET 和 KSampler 之间，shift 固定 3（官方就是 3）
    5: { class_type: 'ModelSamplingAuraFlow', inputs: { model: ['1', 0], shift: 3 } },
  }
  return { nodes, useRealNegative: cfgScale > 1 }
}

/**
 * 把负面条件节点挂进工作流，返回 KSampler 该连的 [id, slot]。
 * @param prompt 工作流对象（会就地写入新节点）
 * @param id 负面条件节点要用的编号
 */
function attachZImageNegative(prompt, cfg, useRealNegative, id) {
  const nodeId = String(id)
  if (useRealNegative) {
    prompt[nodeId] = { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: zImageNegText(cfg) } }
  } else {
    prompt[nodeId] = { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['4', 0] } }
  }
  return [nodeId, 0]
}
/**
 * Z-Image-Turbo 文生图。
 * 结构接近 Qwen（分离式三件套 + EmptySD3LatentImage），但有三处不同：
 *   1. CLIPLoader 的 type 是 'lumina2'（不是 'qwen_image'）
 *   2. 多一个 ModelSamplingAuraFlow（shift=3），接在 UNET 和 KSampler 之间
 *   3. 采样器是 res_multistep / simple，8 步
 */
function buildZImageWorkflow(cfg, args) {
  const preset = SIZE_PRESETS[cfg.size] ?? SIZE_PRESETS['1:1']
  const [width, height] = preset
  const steps = clampNumber(cfg.zImageSteps, 8, 1, 30, true)
  const cfgScale = clampNumber(cfg.zImageCfg, 1, 1, 8)
  const seed = resolveSeed(args)

  const { nodes, useRealNegative } = zImageBaseNodes(cfg, args, cfgScale)
  const prompt = { ...nodes }
  // 负面条件挂在 10 号，KSampler 自占 7 号
  const negative = attachZImageNegative(prompt, cfg, useRealNegative, 10)

  prompt[6] = { class_type: 'EmptySD3LatentImage', inputs: { width, height, batch_size: 1 } }
  prompt[7] = {
    class_type: 'KSampler',
    inputs: {
      model: ['5', 0],
      positive: ['4', 0],
      negative,
      latent_image: ['6', 0],
      seed,
      steps,
      cfg: cfgScale,
      sampler_name: 'res_multistep',
      scheduler: 'simple',
      denoise: 1,
    },
  }
  prompt[11] = { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } }
  prompt[12] = {
    class_type: 'SaveImage',
    inputs: { images: ['11', 0], filename_prefix: 'Easy Paint/easy-paint-zimage' },
  }

  return { width, height, steps, cfgScale, seed, prompt }
}

/**
 * Z-Image-Turbo 图生图（标准重绘）。
 * 官方 Z-Image-Edit 权重还没发布，但任何文生图模型都能走 VAEEncode + denoise 做重绘。
 * 不支持指令式编辑（"把杯子变红其他不动"），只能「照着这张图重画」。
 */
function buildZImageEditWorkflow(cfg, args, imageNames) {
  const preset = SIZE_PRESETS[cfg.size] ?? SIZE_PRESETS['1:1']
  const [width, height] = preset
  const steps = clampNumber(cfg.zImageSteps, 8, 1, 30, true)
  const cfgScale = clampNumber(cfg.zImageCfg, 1, 1, 8)
  // 重绘强度：0.6 保留原图结构，1.0 等于整图重画
  const denoise = clampNumber(cfg.zImageEditDenoise, 0.6, 0.1, 1)
  const seed = resolveSeed(args)

  const { nodes, useRealNegative } = zImageBaseNodes(cfg, args, cfgScale)
  const prompt = { ...nodes }
  const negative = attachZImageNegative(prompt, cfg, useRealNegative, 10)

  // 参考图先编码成 latent，KSampler 以它为起点配合 denoise < 1 保留结构
  prompt[6] = { class_type: 'LoadImage', inputs: { image: imageNames[0] } }
  prompt[8] = { class_type: 'VAEEncode', inputs: { pixels: ['6', 0], vae: ['3', 0] } }
  prompt[7] = {
    class_type: 'KSampler',
    inputs: {
      model: ['5', 0],
      positive: ['4', 0],
      negative,
      latent_image: ['8', 0],
      seed,
      steps,
      cfg: cfgScale,
      sampler_name: 'res_multistep',
      scheduler: 'simple',
      denoise,
    },
  }
  prompt[11] = { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } }
  prompt[12] = {
    class_type: 'SaveImage',
    inputs: { images: ['11', 0], filename_prefix: 'Easy Paint/easy-paint-zimage-edit' },
  }

  return { width, height, steps, cfgScale, seed, denoise, edit: true, refCount: 1, prompt }
}

function buildQwenWorkflow(cfg, args) {
  // 采样参数一律来自设置页；调用参数不参与（用户要求严格限制）
  const preset = SIZE_PRESETS[cfg.size] ?? SIZE_PRESETS['1:1']
  const [width, height] = preset
  const steps = clampNumber(cfg.qwenSteps, 25, 1, 60, true)
  const cfgScale = clampNumber(cfg.qwenCfg, 2.5, 1, 8)
  const seed = resolveSeed(args)

  return {
    width,
    height,
    steps,
    cfgScale,
    seed,
    prompt: {
      1: { class_type: 'UNETLoader', inputs: { unet_name: cfg.unet, weight_dtype: 'default' } },
      2: { class_type: 'CLIPLoader', inputs: { clip_name: cfg.clip, type: 'qwen_image' } },
      3: { class_type: 'VAELoader', inputs: { vae_name: cfg.vae } },
      4: { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: qwenPosText(cfg, args) } },
      5: {
        class_type: 'CLIPTextEncode',
        inputs: { clip: ['2', 0], text: qwenNegText(cfg) },
      },
      6: { class_type: 'EmptySD3LatentImage', inputs: { width, height, batch_size: 1 } },
      7: {
        class_type: 'KSampler',
        inputs: {
          model: ['1', 0],
          positive: ['4', 0],
          negative: ['5', 0],
          latent_image: ['6', 0],
          seed,
          steps,
          cfg: cfgScale,
          sampler_name: 'euler',
          scheduler: 'simple',
          denoise: 1,
        },
      },
      8: { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
      9: { class_type: 'SaveImage', inputs: { images: ['8', 0], filename_prefix: 'Easy Paint/easy-paint' } },
    },
  }
}

async function comfyFetch(url, init, timeoutMs) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`ComfyUI 返回 ${res.status}：${body.slice(0, 400)}`)
  }
  return res
}

/**
 * 让 ComfyUI 清掉累积的缓存（KV cache、中间张量、显存碎片），但**保留模型**。
 *
 * 为什么需要：这台机器 8 GB 显存装不下 Qwen 的完整组合（主模型 6.9 GB +
 * 文本编码器 6 GB + VAE 0.6 GB + 两张参考图的 KV cache 4.2 GB，合计约 17.8 GB），
 * ComfyUI 只能靠 dynamic VRAM loading 在显存和内存之间反复搬运。日志里连续
 * 任务之间反复出现「0 models unloaded」——它判断模型没变所以不卸载，但每个任务
 * 新建的 KV cache 和中间张量会累积，撑几次后 GPU 计算线程挂起（无 OOM、无报错、
 * 进程还在但 HTTP 全超时）。
 *
 * 统计过日志里 217 次成功记录：一张参考图成功 184 次很稳，两张只撑了 23 次。
 *
 * 这里只传 free_memory=true，不传 unload_models——模型本来就没完整驻留过显存，
 * 每次重新加载既慢又没意义；真正需要清掉的是缓存。
 * 失败静默处理：善后动作不该因为它出错就把出图判失败。
 */
async function flushComfyCache(baseUrl) {
  try {
    await comfyFetch(`${baseUrl}/free`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ unload_models: false, free_memory: true }),
    }, 15000)
    return true
  } catch {
    return false
  }
}

/**
 * 探活：ComfyUI 的 /system_stats 能不能通。
 *
 * 超时给到 30 秒而不是几秒 —— 出图期间 ComfyUI 在跑采样，HTTP 线程要排队，
 * 实测忙的时候 /system_stats 可能 10 秒以上才回。原来卡 8 秒，出图中轮询
 * 状态就会误判成「离线」，然后插件去重启 ComfyUI，端口又被旧进程占着，
 * 最后报一个和真实原因无关的错。
 *
 * busy=true 时再放宽一档：宁可多等，也不要在出图中间误报掉线。
 */
async function checkComfy(baseUrl, { busy = false } = {}) {
  const timeoutMs = busy ? 45000 : 30000
  try {
    const res = await comfyFetch(`${baseUrl}/system_stats`, {}, timeoutMs)
    const data = await res.json()
    return {
      online: true,
      version: data?.system?.comfyui_version ?? 'unknown',
      devices: Array.isArray(data?.devices) ? data.devices : [],
    }
  } catch (error) {
    return { online: false, reason: error?.message ?? String(error) }
  }
}

/** 上次成功探测到的硬件信息（离线时也能显示）。 */
let hardwareCache = null

/**
 * 按显存推算参考图安全上限。
 * 实测依据（RTX 5060 Laptop 8 GB / Qwen-Image 2.1 int8）：
 *   1 张 → KVCache 22 MB
 *   2 张 → KVCache 4128 MB    能跑
 *   3 张 → KVCache 6183 MB    撑爆、任务卡死、服务线程阻塞
 * 所以 8 GB 卡给 2 张，更小的卡保守给 1 张，更大的才允许 3 张（Plus 节点上限）。
 */
function autoRefLimit(vramMb) {
  if (!Number.isFinite(vramMb) || vramMb <= 0) return 2
  if (vramMb < 7000) return 1
  if (vramMb < 10000) return 2
  return 3
}

/** 从 devices 里取主 GPU 信息，转成 MB。 */
function readHardware(devices) {
  const device = Array.isArray(devices) ? devices[0] : null
  if (!device) return null
  const toMb = (bytes) => (Number.isFinite(Number(bytes)) ? Math.round(Number(bytes) / (1024 * 1024)) : null)
  return {
    gpuName: typeof device.name === 'string' ? device.name : '',
    vramTotalMb: toMb(device.vram_total),
    vramFreeMb: toMb(device.vram_free),
    at: Date.now(),
  }
}

/**
 * 实际生效的参考图上限 = min(用户配置, 按显存自动推算)。
 * 用户把 maxRefImages 设成 0 或非法值时按自动值走。
 */
function resolveRefLimit(cfg, hardware) {
  const vramMb = hardware?.vramTotalMb ?? null
  const auto = autoRefLimit(vramMb)
  const manual = Math.trunc(Number(cfg.maxRefImages))
  const userSet = Number.isFinite(manual) && manual > 0
  const limit = userSet ? Math.min(manual, auto) : auto
  return {
    effective: Math.max(Math.min(limit, 3), 1),
    auto,
    userSet: userSet ? manual : null,
    vramMb,
  }
}

/** 出图前的探活缓存：一次启动尝试同时服务多个并发请求，避免拉起两三个 ComfyUI。 */
let launching = false
let lastStartError = ''
// 上一次出图任务的错误（不是启动错误）。和 lastStartError 分开存：
// 任务失败时 ComfyUI 明明在线，不该让用户以为服务掉了。
let lastTaskError = ''

/** 当前任务的实时进度，供 status 端点读取；空闲时为 null。 */
let liveProgress = null
let busySince = 0

/** 上一次成功读到的模型列表（落盘，跨重启保留）。 */
let modelsCache = null

async function loadModelsCache() {
  try {
    const text = await readFile(MODELS_CACHE_FILE, 'utf8')
    const parsed = JSON.parse(text)
    if (parsed && Array.isArray(parsed.unet) && parsed.unet.length > 0) return parsed
  } catch {
    // 没有缓存是正常情况
  }
  return null
}

async function saveModelsCache(data) {
  try {
    await mkdir(STATE_DIR, { recursive: true })
    await writeFile(MODELS_CACHE_FILE, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  } catch {
    // 缓存写不进去不影响功能
  }
}

/**
 * 连 ComfyUI 的 /ws 收 progress 事件（{ value, max }）。
 * 拿不到 WebSocket 或连不上时静默失败，状态座会退回用时间估算。
 * @returns 关闭函数
 */
function attachProgressSocket(baseUrl, clientId, onProgress) {
  if (typeof WebSocket !== 'function') return () => {}
  const wsUrl = `${baseUrl.replace(/^http/u, 'ws')}/ws?clientId=${encodeURIComponent(clientId)}`
  let ws = null
  try {
    ws = new WebSocket(wsUrl)
  } catch {
    return () => {}
  }
  ws.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return
    try {
      const msg = JSON.parse(event.data)
      if (msg?.type === 'progress' && msg.data && typeof msg.data.value === 'number') {
        onProgress({ value: msg.data.value, max: typeof msg.data.max === 'number' ? msg.data.max : null })
      }
    } catch {
      // 非 JSON 消息直接忽略
    }
  })
  // 连不上不报错：进度是锦上添花，不能影响出图
  ws.addEventListener('error', () => {})
  return () => {
    try { ws.close() } catch { /* 已关闭 */ }
  }
}

function comfyPort(baseUrl) {
  try {
    const parsed = new URL(baseUrl)
    return parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
  } catch {
    return '8188'
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 端口上有没有人在监听。只判断「有没有」，不关心是谁。 */
function isPortOpen(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port, timeout: timeoutMs })
    const done = (value) => {
      socket.destroy()
      resolve(value)
    }
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

const IS_WINDOWS = process.platform === 'win32'

/** 按端口找监听进程的 PID（仅 Windows；其它平台返回 null，不冒险乱杀）。 */
function findPidByPort(port) {
  return new Promise((resolve) => {
    if (!IS_WINDOWS) { resolve(null); return }
    execFile('netstat', ['-ano', '-p', 'tcp'], { windowsHide: true }, (error, stdout) => {
      if (error) { resolve(null); return }
      for (const line of String(stdout).split(/\r?\n/u)) {
        // 形如：  TCP    127.0.0.1:8188         0.0.0.0:0              LISTENING       12345
        if (!line.includes(`:${port} `) || !/LISTENING/iu.test(line)) continue
        const parts = line.trim().split(/\s+/u)
        const pid = parts[parts.length - 1]
        if (pid && /^\d+$/u.test(pid)) { resolve(Number(pid)); return }
      }
      resolve(null)
    })
  })
}

/** 取进程名，用于确认要杀的是 python 而不是别的程序。 */
function getProcessName(pid) {
  return new Promise((resolve) => {
    if (!IS_WINDOWS) { resolve(''); return }
    execFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true }, (error, stdout) => {
      if (error) { resolve(''); return }
      const match = String(stdout).match(/^"([^"]+)"/mu)
      resolve(match ? match[1].toLowerCase() : '')
    })
  })
}

function killProcess(pid) {
  return new Promise((resolve) => {
    if (IS_WINDOWS) {
      execFile('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true }, (error) => resolve(!error))
      return
    }
    try { process.kill(pid, 'SIGTERM'); resolve(true) } catch { resolve(false) }
  })
}

/** 用配置里的 python + main.py 把 ComfyUI 拉起来，输出写进日志文件而不是终端。 */
/**
 * 最近一次由本插件拉起的 ComfyUI 进程。
 *
 * 为什么要记：ComfyUI 刚启动时还在加载，端口往往还没绑上，这时候
 * findPidByPort 什么都找不到，用户点「终止」只能得到「已经停了」的答复，
 * 而进程其实还在慢慢起来。留着这个句柄就能直接杀掉它。
 */
let launchChild = null

async function launchComfy(cfg) {
  const python = String(cfg.comfyPython ?? '').trim()
  const mainPy = String(cfg.comfyMainPy ?? '').trim()
  if (python === '' || mainPy === '') {
    throw new Error('没有配置 comfyPython / comfyMainPy，无法自动启动 ComfyUI')
  }
  if (!existsSync(python)) throw new Error(`comfyPython 指向的文件不存在：${python}`)
  if (!existsSync(mainPy)) throw new Error(`comfyMainPy 指向的文件不存在：${mainPy}`)

  const workdir = String(cfg.comfyWorkdir ?? '').trim() || dirname(mainPy)
  const baseUrl = String(cfg.comfyUrl ?? DEFAULTS.comfyUrl).replace(/\/+$/u, '')

  await mkdir(STATE_DIR, { recursive: true })
  let out = 'ignore'
  try { out = openSync(COMFY_LOG, 'a') } catch { out = 'ignore' }

  const child = spawn(python, [mainPy, '--port', comfyPort(baseUrl)], {
    cwd: workdir,
    windowsHide: true, // 不弹黑窗口
    stdio: ['ignore', out, out], // 日志落文件，不占用终端
    detached: false,
  })
  launchChild = child
  // 进程退出或启动失败时清掉句柄，避免 onStop 拿到一个已经结束的进程
  const forget = () => { if (launchChild === child) launchChild = null }
  child.on('exit', forget)
  child.on('error', (error) => { lastStartError = error?.message ?? String(error); forget() })
  return child
}

/**
 * 确保 ComfyUI 在线：已在线直接返回，离线则拉起并等到就绪。
 * 超时不代表失败——模型加载慢时 ComfyUI 往往还在启动，可以稍后直接重试出图。
 */
async function ensureComfy(cfg) {
  const baseUrl = String(cfg.comfyUrl ?? DEFAULTS.comfyUrl).replace(/\/+$/u, '')
  let health = await checkComfy(baseUrl)
  if (health.online) return health

  if (cfg.autoStart === false) {
    throw new Error(`连不上 ComfyUI（${baseUrl}）：${health.reason}。自动启动已在设置里关闭。`)
  }

  // 端口有人监听但 HTTP 不通：可能正在启动，也可能是显存溢出后卡死的僵尸进程。
  // 先给一个有限的等待窗口（正常启动也要时间），等不到再判断占用者身份——
  // 是 python 就清掉重来，不是就带着排查线索报错，绝不盲杀。
  const port = Number(comfyPort(baseUrl))
  if (Number.isFinite(port) && await isPortOpen(port)) {
    const waitMs = Math.max(Number(cfg.portWaitMs) || 60000, 5000)
    const deadline = Date.now() + waitMs
    while (Date.now() < deadline) {
      await sleep(3000)
      health = await checkComfy(baseUrl)
      if (health.online) return health
    }

    // 等不到响应：显存溢出后模型加载会挂死，进程还在、端口还占着，但永远不会自己恢复。
    // 这种僵尸不清理的话，用户点多少次启动都绑不上端口，只能去任务管理器里翻。
    let cleared = false
    const stuckPid = await findPidByPort(port)
    if (stuckPid !== null) {
      const stuckName = await getProcessName(stuckPid)
      if (stuckName !== '' && stuckName.includes('python') && await killProcess(stuckPid)) {
        for (let i = 0; i < 20; i += 1) {
          await sleep(500)
          if (!(await isPortOpen(port, 800))) { cleared = true; break }
        }
      }
    }
    if (!cleared) {
      throw new Error(
        `端口 ${port} 有程序在监听，但 ${Math.round(waitMs / 1000)} 秒内一直没有响应 ComfyUI 的接口。`
        + ` 可能的情况：① ComfyUI 还在加载（稍后直接重试出图即可）`
        + ` ② 端口被别的程序占用 ③ ComfyUI 卡死且无法自动清理。`
        + ` 排查占用者：netstat -ano | findstr :${port}。`
        + ` 确认后要么结束占用进程，要么在设置里把 ComfyUI 地址改到别的端口。`,
      )
    }
  }

  if (!launching) {
    launching = true
    lastStartError = ''
    try {
      await launchComfy(cfg)
    } catch (error) {
      launching = false
      throw error
    }
  }

  const timeoutMs = Math.max(Number(cfg.startupTimeoutMs) || 240000, 15000)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await sleep(2000)
    health = await checkComfy(baseUrl)
    if (health.online) {
      launching = false
      return health
    }
  }
  launching = false
  const hint = lastStartError === '' ? '' : `（启动错误：${lastStartError}）`
  throw new Error(
    `等 ComfyUI 启动超时（${Math.round(timeoutMs / 1000)} 秒）。它可能还在加载模型，稍后直接重试出图即可。日志：${COMFY_LOG}${hint}`,
  )
}

async function runWorkflow(baseUrl, prompt, { timeoutMs, signal }) {
  const clientId = `easy-paint-${Date.now()}`
  const res = await comfyFetch(`${baseUrl}/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, client_id: clientId }),
  }, 60000)
  const submitted = await res.json()
  const promptId = submitted?.prompt_id
  if (!promptId) throw new Error(`ComfyUI 未返回 prompt_id：${JSON.stringify(submitted).slice(0, 300)}`)

  // 任务已入队：挂上 WebSocket 收每步进度，供状态座显示「出图中 12/25」
  liveProgress = null
  busySince = Date.now()
  const stopProgress = attachProgressSocket(baseUrl, clientId, (p) => {
    liveProgress = { ...p, at: Date.now() }
  })

  try {
    const deadline = Date.now() + timeoutMs
    // 连续多少次查不到 /history 就认定服务挂了。原来是无限 continue：
    // ComfyUI 卡死时一路吞错等到总超时（10 分钟），对话那边就一直干等。
    // 连不上 3 次（约 45 秒）基本可以确定不是「任务慢」而是「服务没了」。
    const MAX_PROBE_FAILS = 3
    let probeFails = 0
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('已取消')
      await new Promise((resolve) => setTimeout(resolve, 1000))
      let history
      try {
        const hr = await comfyFetch(`${baseUrl}/history/${promptId}`, {}, 15000)
        history = await hr.json()
        probeFails = 0
      } catch (error) {
        probeFails += 1
        if (probeFails >= MAX_PROBE_FAILS) {
          throw new Error(
            `出图中途连不上 ComfyUI（连续 ${probeFails} 次查不到任务状态）：${error?.message ?? error}。`
              + ' 任务可能已中断——确认 ComfyUI 还活着后重新出图即可。',
          )
        }
        continue
      }
      const entry = history?.[promptId]
      if (!entry) continue
      const status = entry.status ?? {}
      if (status.status_str === 'error') {
        throw new Error(`ComfyUI 任务失败：${JSON.stringify(status.messages ?? []).slice(0, 600)}`)
      }
      const images = []
      for (const nodeOutput of Object.values(entry.outputs ?? {})) {
        for (const image of nodeOutput?.images ?? []) images.push(image)
      }
      if (images.length > 0) return images
    }
    throw new Error(`等待出图超时（${Math.round(timeoutMs / 1000)} 秒），任务可能仍在 ComfyUI 队列里`)
  } finally {
    stopProgress()
    liveProgress = null
    busySince = 0
    // 每张出完清一次缓存：日志里连续任务之间出现「0 models unloaded」，
    // KV cache 和中间张量会累积，8 GB 显卡撑几次就卡死。
    // 只清缓存、不卸模型，下一次出图不用等重新加载。
    await flushComfyCache(baseUrl)
  }
}

/**
 * 把 ComfyUI 返回的图片描述换算成本地绝对路径，不下载、不写文件。
 *
 * image 是 ComfyUI 在 SaveImage 完成后回传的对象：
 *   { filename, subfolder, type }
 * 实际位置 = <ComfyUI 根>/<type>/<subfolder>/<filename>
 *
 * 插件不再把这个文件复制一份 —— 图本来就已经在硬盘上了（而且就是用户能
 * 直接打开的那个位置），再写一份既浪费空间，又让 DSH 每次都要放行写权限。
 */
async function saveImage(image, cfg) {
  const root = comfyRoot(cfg)
  if (root === '') return ''
  const type = String(image.type ?? 'output')
  const sub = String(image.subfolder ?? '').replace(/^[/\\]+|[/\\]+$/gu, '')
  const name = String(image.filename ?? 'out.png')
  const source = sub === '' ? join(root, type, name) : join(root, type, sub, name)

  // 用户填了别的目录：把图挪过去，并删掉 ComfyUI 里的那份 ——
  // 用户明确指定了存哪，就不该在 ComfyUI 的 output 里再留一堆。
  // 留空时什么也不做，图就留在 ComfyUI 的 output\Easy Paint\。
  const copyTo = resolveCopyDir(cfg)
  if (copyTo !== '') {
    try {
      await mkdir(copyTo, { recursive: true })
      const dest = join(copyTo, name)
      try {
        // 同一个盘：rename 是原子的，又快
        await rename(source, dest)
      } catch {
        // 跨盘（C: → D:）rename 会失败，退回「复制 + 删原件」
        await copyFile(source, dest)
        await rm(source, { force: true })
      }
      return dest
    } catch {
      // 挪不过去（权限/路径不可达）就保留 ComfyUI 那份，出图不算失败
      return source
    }
  }
  return source
}

/* ------------------------------------------------------------------ 入口 ---- */

export function apply(ctx, rawConfig) {
  let fileConfig = {}

  const loadFileConfig = async () => {
    try {
      const text = await readFile(STATE_FILE, 'utf8')
      const parsed = JSON.parse(text)
      fileConfig = parsed && typeof parsed === 'object' ? sanitize(parsed) : {}
    } catch {
      fileConfig = {}
    }
  }

  // 启动即读一次；之后的写会在 POST 里同步更新内存，不必每张图都读盘。
  void loadFileConfig()
  void loadModelsCache().then((cached) => { modelsCache = cached })

  // 出图自检依赖的服务：attachments 用于把图存成可引用的附件，llm 用于视觉检查。
  // 两者都可能不存在（profile 差异），缺了就降级跳过，不影响出图本身。
  // attachments / llm 不写进 inject：它们是「有就用、没有就降级」的服务。
  // 用 ctx.inject() 的回调形式等待——这两个服务在 dsh-web-app 里一定有，
  // 等到了就填进去，等不到则自检和识图走「缺服务」分支，出图不受影响。
  const checkServices = { attachments: null, llm: null }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['attachments', 'llm'], (sub) => {
      checkServices.attachments = sub?.attachments ?? null
      checkServices.llm = sub?.llm ?? null
    })
  }
  /** 自检进行中标记：出图已完成但还在检查，状态座据此显示「自检中」。 */
  let selfChecking = false

  const currentConfig = () => resolveConfig(rawConfig, fileConfig)

  /* -------------------------------------------------------------- 工具 ---- */

/**
 * 出图互斥：同一时刻只允许一个任务。
 *
 * ComfyUI 是单 GPU，同时跑多个工作流会抢显存——8 GB 的机器上两个任务并行
 * 就可能把显存撑爆，整个队列卡死，连已经提交的任务都回不来。
 *
 * 这里选择「直接拒绝后到的请求」而不是排队：
 * 排队会让用户不知道自己排第几、还要等多久；明确拒绝能让他自己决定
 * 是等当前任务结束再来，还是改需求。
 *
 * 检查和置位是同步的（Node 单线程），中间没有 await，所以不存在竞态。
 */
let drawBusy = false

async function generateImage(args, exec) {
  if (drawBusy) {
    throw new Error(
      '已有生图任务正在进行，请等当前任务结束后再提交新的生图请求。'
      + '（本机 ComfyUI 单卡同一时间只能跑一个任务，并发提交会把显存撑爆）',
    )
  }
  drawBusy = true
  lastTaskError = ''
  try {
    return await generateImageUnlocked(args, exec)
  } catch (error) {
    // 只记「任务本身」的失败。ComfyUI 在线但节点报错、超时、模型没配，
    // 这些都不等于服务掉线，状态座要能如实区分。
    lastTaskError = String(error?.message ?? error)
    throw error
  } finally {
    drawBusy = false
    // 不管成功还是失败，都要把「忙」的状态清掉。
    // 失败时 runWorkflow 的 finally 可能根本走不到（比如 ComfyUI 中途崩了），
    // 那 busySince 会一直留着，状态座就永远显示「出图中」。
    busySince = 0
    liveProgress = null
    lastBusyArch = ''
  }
}

async function generateImageUnlocked(args, exec) {
        const calledAt = Date.now()
        const cfg = currentConfig()
        const baseUrl = String(cfg.comfyUrl ?? DEFAULTS.comfyUrl).replace(/\/+$/u, '')

        // ★ 一开始就告诉状态座「用哪个架构、从什么时候开始忙」。
        //   原来这两个值要等提交成功后才设，中途失败（ComfyUI 崩了、模型没配）
        //   状态座就只剩个空壳，只看得到「出图中」却不知道在出什么。
        const archNow = resolveArch(cfg)
        lastBusyArch = archNow.id
        busySince = calledAt

        // 离线就先拉起来再提交，省得用户自己去开 ComfyUI
        const beforeStart = Date.now()
        await ensureComfy(cfg)
        const startupSeconds = Math.round((Date.now() - beforeStart) / 1000)

        // 收集参考图：image（单张）与 images（数组）合并、去重、最多 3 张
        const refPaths = []
        const single = typeof args.image === 'string' ? args.image.trim() : ''
        if (single !== '') refPaths.push(single)
        if (Array.isArray(args.images)) {
          for (const item of args.images) {
            if (typeof item === 'string' && item.trim() !== '') refPaths.push(item.trim())
          }
        }
        const uniqueRefs = [...new Set(refPaths)]
        // ★ 硬上限 = min(用户配置, 按显存自动推算)，超过的部分直接丢弃，
        //   否则会撑爆显存把任务卡死（8 GB 下 3 张实测必卡）
        const refLimit = resolveRefLimit(cfg, hardwareCache)
        const maxRefs = refLimit.effective
        const usedRefs = uniqueRefs.slice(0, maxRefs)
        const ignoredRefs = uniqueRefs.length - usedRefs.length

        // 参考图只需上传一次，多张抽卡复用同一批文件名
        let uploadedRefs = []
        if (usedRefs.length > 0) {
          for (const localPath of usedRefs) {
            uploadedRefs.push(await uploadImage(baseUrl, localPath))
          }
        }
        // 先确认当前架构的模型字段都填了，不然空字符串塞进工作流会报难懂的错
        assertArchModels(cfg)
        /**
         * 按当前架构构建工作流。
         * 自定义工作流要读盘，所以这里是 async；内置三套只是同步返回。
         */
        const buildOnce = async () => {
          // 按当前架构分发：Qwen / SDXL / Z-Image / 自定义 的节点图各不相同
          const arch = resolveArch(cfg)
          if (uploadedRefs.length > 0 && !arch.supportsEdit) {
            // 不支持的架构别悄悄丢掉参考图，直接说清楚
            throw new Error(
              `${arch.label} 不支持图生图（${arch.editNote ?? '该架构只做文生图'}）。`
              + '请切到 Qwen-Image 或 SDXL 再试，或去掉参考图按文生图出。',
            )
          }
          // 自定义工作流：设置页填了才覆盖，没填沿用工作流里存的值
          const buildArgs = arch.id === 'custom'
            ? {
              ...args,
              imageNames: uploadedRefs,
              steps: cfg.customSteps ?? undefined,
              cfg: cfg.customCfg ?? undefined,
              denoise: uploadedRefs.length > 0 ? (cfg.customEditDenoise ?? undefined) : undefined,
              width: undefined,
              height: undefined,
            }
            : args
          // 图生图要不要缩参考图：查一次 ImageScaleToMaxDimension 是否存在（带缓存）。
          // 老版本 ComfyUI 没这个节点，那就别插——插进去整条工作流都会失败。
          const refOptions = uploadedRefs.length > 0
            ? await resolveRefScaleOptions(cfg, baseUrl)
            : undefined
          return uploadedRefs.length > 0 && arch.supportsEdit
            ? arch.buildEdit(cfg, buildArgs, uploadedRefs, refOptions)
            : arch.build(cfg, buildArgs)
        }

        const timeoutMs = Math.max(Number(cfg.timeoutMs) || 600000, 30000)
        const checkMode = String(cfg.selfCheck ?? 'off')

        // 自动重试次数：0 = 只出一张；N = 连出 1+N 张（各自不同随机种子）供挑选
        const retryMax = Math.max(0, Math.min(5, Math.trunc(Number(cfg.autoRetry)) || 0))
        const total = 1 + retryMax
        const shots = []
        let lastWorkflow = null

        for (let index = 0; index < total; index += 1) {
          // 每次重新构建工作流 → 未指定 seed 时自然抽到新种子
          const workflow = await buildOnce()
          lastWorkflow = workflow
          const images = await runWorkflow(baseUrl, workflow.prompt, { timeoutMs, signal: exec?.signal })
          const file = await saveImage(images[0], cfg)

          // 图生图的尺寸由参考图决定（VAEEncode 用原图 latent），不是配置的画幅；
          // 这里用实际输出尺寸覆盖，免得工具报告和真实文件对不上
          let outputBuffer = null
          try {
            outputBuffer = await readFile(file)
            const actual = pngSize(outputBuffer)
            if (actual !== null) {
              workflow.width = actual.width
              workflow.height = actual.height
            }
          } catch {
            // 读不出来就沿用构建时的值，不阻断出图
          }

          // 出图自检：只有「视觉」一档需要走这里。
          // 「轻量」那档（读 PNG 头比尺寸）已经删掉——它几乎不会真的抓到问题，
          // 反而会误报，让调用方以为图坏了去重画一遍。
          let selfCheck = { mode: 'off', ok: true, issues: [] }
          let selfCheckSeconds = 0
          if (checkMode === 'vision') {
            const checkStart = Date.now()
            selfChecking = true
            try {
              const buffer = outputBuffer ?? await readFile(file)
              selfCheck = await visionCheck(checkServices, buffer, String(args.prompt ?? ''), cfg)
            } catch (error) {
              selfCheck = { mode: 'vision', ok: true, skipped: true, issues: [`自检执行失败：${error?.message ?? error}`] }
            } finally {
              selfChecking = false
              selfCheckSeconds = Math.round((Date.now() - checkStart) / 1000)
            }
          }

          // 自检没过：把这张图存成附件，让 render 能直接贴在对话里。
          // render 是同步的、存附件是异步的，所以在这里（还能 await）先备好。
          let preview = null
          if (selfCheck.mode !== 'off' && selfCheck.ok === false && checkServices.attachments) {
            try {
              const buf = outputBuffer ?? await readFile(file)
              const refs = await checkServices.attachments.saveImages([{
                data: buf, mediaType: 'image/png', name: basename(file),
              }])
              preview = refs[0] ?? null
            } catch {
              // 存附件失败不影响出图，只是这次没法自动贴图
            }
          }

          shots.push({ path: file, seed: workflow.seed, selfCheck, selfCheckSeconds, preview })
          // 多张之间留一点间隔，避免把 ComfyUI 队列挤爆
          if (index + 1 < total) await sleep(300)
        }

        // 调用方传了已停用的采样参数：这些值被忽略，如实说明，别让用户以为设置没生效
        const ignoredArgs = []
        if (args.steps !== undefined) ignoredArgs.push('steps')
        if (args.cfg !== undefined) ignoredArgs.push('cfg')
        if (args.size !== undefined) ignoredArgs.push('size')
        if (args.negative !== undefined) ignoredArgs.push('negative')

        const first = shots[0]
        return {
          path: first.path,
          paths: shots.map((shot) => shot.path),
          seeds: shots.map((shot) => shot.seed),
          checks: shots.map((shot) => shot.selfCheck),
            // 自检未通过那些图的附件引用：render 用它把图贴出来；没有失败项就是 null。
            // 没有预览的项用空对象占位——schema 声明的是 array of object，灌 null 会校验不过
            previews: shots.map((shot) => shot.preview ?? {}),
          width: lastWorkflow.width,
          height: lastWorkflow.height,
          steps: lastWorkflow.steps,
          cfg: lastWorkflow.cfgScale,
          seed: first.seed,
          // 从被调用那一刻算起，含启动等待，用户看到的就是真实等待时长
          seconds: Math.round((Date.now() - calledAt) / 1000),
          startupSeconds,
          refCount: usedRefs.length,
          ignoredRefs,
          selfCheck: first.selfCheck,
          selfCheckSeconds: shots.reduce((sum, shot) => sum + shot.selfCheckSeconds, 0),
          ignoredArgs,
          // 本地图片路径不能直接写进 markdown（DSH 渲染器只认 http/data:），
          // 要展示必须调 read_image。这里把做法直接告诉模型，省得它猜。
          displayHint: '要在对话里展示图片，请对 path（或 paths 里每个）调用 read_image；直接写 ![](本地路径) 显示不出来。',
        }
}

  ctx.tools.register({
    name: 'draw_image',
    description: '用本机 ComfyUI 生成一张图片，返回图片绝对路径与本次采样参数。'
      + '画幅、步数、CFG、负面词一律取设置页的值，不从这里传。'
      + '出图失败不要自动重画，把错误告诉用户。',
    parameters: {
      prompt: {
        type: 'string',
        required: true,
        description: '画面描述。带参考图时写「要怎么改」（如「把杯子改成红色，其他保持原样」）；不带图时写「要画什么」。',
      },
      image: {
        type: 'string',
        description: '参考图路径（单张本地绝对路径）。给了就走图生图：保留原图构图，只按描述修改。',
      },
      images: {
        type: 'array',
        items: { type: 'string' },
        description: '参考图路径数组（与 image 合并、去重）。默认最多 2 张，超出会被忽略。',
      },
      size: {
        type: 'string',
        description: '已停用，请改设置页。',
      },
      steps: {
        type: 'integer',
        description: '已停用，请改设置页。',
      },
      cfg: {
        type: 'number',
        description: '已停用，请改设置页。',
      },
        seed: { type: 'integer', minimum: 0, maximum: 1125899906842623, description: '随机种子，范围 0 到 2^50-1。不填则随机——通常不要传。' },
      negative: {
        type: 'string',
        description: '已停用，请改设置页。',
      },
    },
    // 工具超时比插件内部的出图超时（cfg.timeoutMs，默认 600 秒）多 60 秒：
    // 让插件自己先抛「等待出图超时」这个有信息量的错，而不是被 DSH 先掐掉、
    // 留在对话里一个没有原因的「工具调用中断」。
    timeoutMs: 660000,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
          seeds: { type: 'array', items: { type: 'number' } },
          checks: { type: 'array', items: { type: 'object', additionalProperties: true } },
            // 用 array of object 而不是 [object, null] 联合类型：DSH 的 schema 校验只认单一 type 字符串，
            // 写联合类型会让整个工具注册失败，apply 直接中断，后面的路由一条都注册不上。
            previews: { type: 'array', items: { type: 'object', additionalProperties: true } },
          width: { type: 'number' },
          height: { type: 'number' },
          steps: { type: 'number' },
          cfg: { type: 'number' },
          seed: { type: 'number' },
          seconds: { type: 'number' },
          startupSeconds: { type: 'number' },
          refCount: { type: 'number' },
          ignoredRefs: { type: 'number' },
          selfCheck: {
            type: 'object',
            additionalProperties: true,
            properties: {
              mode: { type: 'string' },
              ok: { type: 'boolean' },
              skipped: { type: 'boolean' },
              issues: { type: 'array', items: { type: 'string' } },
            },
            required: ['mode', 'ok'],
          },
          selfCheckSeconds: { type: 'number' },
          ignoredArgs: { type: 'array', items: { type: 'string' } },
          displayHint: { type: 'string' },
        },
        required: [
        'path',
        'paths',
        'seeds',
        'checks',
          'previews',
        'width',
        'height',
        'steps',
        'cfg',
        'seed',
        'seconds',
        'startupSeconds',
        'refCount',
        'ignoredRefs',
        'selfCheck',
        'selfCheckSeconds',
        'ignoredArgs',
          'displayHint',
      ],
      },
      render: (_args, value) => {
        // 启动耗时为 0 时不提，避免每次都多一句废话
        const startup = value.startupSeconds > 0 ? '（其中启动 ComfyUI ' + value.startupSeconds + 's）' : ''
        const mode = value.refCount > 0 ? '图生图·' + value.refCount + ' 张参考' : '文生图'
        // 被上限挡掉的参考图要如实说出来，不能让用户以为都用上了
        const dropped = value.ignoredRefs > 0
          ? '〔注意：另有 ' + value.ignoredRefs + ' 张参考图被忽略——本机显存上限 ' + value.refCount + ' 张〕'
          : ''

        // 自检结论。failed 单独拿出来：它决定要不要把图贴出来、要不要提醒「别自己重画」
        let checkText = ''
        let failed = false
        const sc = value.selfCheck
        if (sc && sc.mode !== 'off') {
          const label = sc.mode === 'vision' ? '视觉自检' : '轻量自检'
          const spent = value.selfCheckSeconds > 0 ? ' ' + value.selfCheckSeconds + 's' : ''
          const why = (sc.issues ?? []).join('；')
          if (sc.skipped) {
            checkText = '〔' + label + '未完成' + spent + '：' + why + '〕'
          } else if (sc.ok) {
            checkText = '〔' + label + '通过' + spent + '〕'
          } else {
            failed = true
            checkText = '〔' + label + '未通过' + spent + '：' + why + '〕'
          }
        }

        // 自检没过 ≠ 该重画。重不重画由用户决定（设置页的自动重试），
        // 插件这一轮已经出完了。不写清楚这句，模型看到「未通过」就会反复调工具重画。
        const failedNote = failed
          ? '〔这张图保留在上面那个路径。插件不会因为你看到「未通过」就自动重画——'
            + '要不要重画等用户说；想让它固定出几张不同种子，到 DSH 设置 → Easy Paint 调「自动重试」〕'
          : ''

        // 调用方传了已停用的采样参数：明确告诉用户这些被忽略了、该去哪儿改
        const ignoredText = Array.isArray(value.ignoredArgs) && value.ignoredArgs.length > 0
          ? '〔注意：' + value.ignoredArgs.join(' / ') + ' 参数已忽略——采样设置以设置页为准（当前 '
            + value.steps + ' 步 / CFG ' + value.cfg + ' / ' + value.width + '×' + value.height
            + '）。要改请到 DSH 设置 → Easy Paint〕'
          : ''

        // 多张抽卡：逐张列出路径与自检结论，让用户自己挑
        const multi = Array.isArray(value.paths) && value.paths.length > 1
        const list = multi
          ? value.paths.map((path, i) => {
            const c = Array.isArray(value.checks) ? value.checks[i] : null
            let tag = ''
            if (c && c.mode !== 'off') tag = c.skipped ? '（自检未完成）' : (c.ok ? '（自检通过）' : '（自检未通过）')
            return '  ' + (i + 1) + '. ' + path + '　seed ' + (value.seeds?.[i] ?? '?') + tag
          }).join('\n')
          : ''

        const head = multi
          ? '已出图 ' + value.paths.length + ' 张（' + mode + '，' + value.width + '×' + value.height + '，'
            + value.steps + ' 步 / CFG ' + value.cfg + '，共用时 ' + value.seconds + 's' + startup + '）：\n' + list
          : '已出图（' + mode + '）：' + value.path + '（' + value.width + '×' + value.height + '，'
            + value.steps + ' 步 / CFG ' + value.cfg + '，seed ' + value.seed + '，用时 ' + value.seconds + 's' + startup + '）'

        const text = [head, dropped, ignoredText, checkText, failedNote].filter((x) => x !== '').join('\n')

        const out = [{ type: 'text', text }]

        // 自检没通过时把图直接贴出来：只有一句「未通过」，用户根本没法判断该不该重画，
        // 得让他看到画面。previews 是 generateImage 提前存好的附件引用（render 是同步的）。
        const previews = Array.isArray(value.previews) ? value.previews : []
        for (const ref of previews) {
          // 没预览的位置是空对象，跳过
          if (ref && Object.keys(ref).length > 0) out.push({ type: 'image', attachment: ref })
        }
        return out
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      return await generateImage(args, exec)
    },
  })
  // ---------------------------------------------------------------- 识图 ----

  /**
   * 让配置的视觉模型描述一张图，返回文字。
   *
   * 为什么需要：图生图的参考图是交给 ComfyUI 处理的，本来和对话模型能不能
   * 看图无关。但用户把图片贴进对话时，DSH 会先把它交给对话模型 —— 非多模态
   * 模型在这一步就被拦下，插件根本没有机会拿到路径。
   *
   * 所以补一条「看图转文字」的通道：把参考图交给设置页里配好的识图模型，
   * 拿回一段描述，对话模型据此拼出提示词再调 draw_image。整条链路上只有
   * 这一步需要视觉能力，而它由插件自己保证。
   */
  async function describeImage(args) {
    const cfg = currentConfig()
    const provider = String(cfg.selfCheckProvider ?? '').trim()
    const model = String(cfg.selfCheckModel ?? '').trim()
    if (provider === '' || model === '') {
      throw new Error(
        '还没配置视觉模型。请到 DSH 设置 → Easy Paint → 生图参数设置，'
        + '在「选择视觉模型」里选一个——识图和出图自检共用这个模型。',
      )
    }

    const file = String(args?.path ?? '').trim()
    if (file === '') throw new Error('path 不能为空')
    if (!existsSync(file)) throw new Error('图片不存在：' + file)
    const buffer = await readFile(file)

    const ask = String(args?.question ?? '').trim()
    const instruction = ask === ''
      ? [
          '请客观描述这张图片，供另一个人据此改写它。必须覆盖以下五点：',
          '1. 主体（人物或物体）及其位置、朝向、姿态；',
          '2. 画风与媒介（写实 / 卡通 / 水彩 / 像素等）、色调与光线；',
          '3. 背景与构图（近景 / 中景 / 远景、镜头角度、画面比例）；',
          '4. 画面里出现的所有文字，原样抄下来；',
          '5. 需要保留的细节（服饰、道具、表情）。',
          '只输出描述本身，不要客套话。',
        ].join('\n')
      : ask

    // 识图失败要明确报出来（不像自检那样静默跳过）：调用方拿不到描述就没法继续
    const { text } = await runVision(checkServices, buffer, basename(file), instruction, {
      provider, model, maxTokens: 900, temperature: 0.2,
    })

    const out = text.trim()
    if (out === '') {
      const twin = provider.endsWith('-vision')
      throw new Error(twin
        ? provider + ' 是识图包装路由但没有返回内容。检查该模型的上游服务，或换一个模型。'
        : '识图模型没有返回内容')
    }
    return { text: out, provider, model, path: file }
  }

  ctx.tools.register({
    name: 'describe_image',
    description: '让配置的识图模型描述一张本地图片，返回文字。用户把图贴进对话、而当前对话模型看不了图时，先用它把图转成文字描述，再把描述和图片路径一起交给 draw_image 做图生图。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: '本地图片绝对路径' },
        question: { type: 'string', description: '想问图的具体问题。留空则返回通用描述（主体 / 画风 / 构图 / 文字 / 细节）' },
      },
      required: ['path'],
    },
    timeoutMs: 120000,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string' },
          provider: { type: 'string' },
          model: { type: 'string' },
          path: { type: 'string' },
        },
        required: ['text', 'provider', 'model', 'path'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: '识图（' + value.model + '）：' + value.text,
      }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      return await describeImage(args)
    },
  })


  /* ---------------------------------------------------- 设置页用 HTTP 端点 ---- */

  const onConfig = async (req, res) => {
    if (!isLocalRequest(req)) {
      respondJson(res, 403, { ok: false, error: '只接受本机请求' })
      return
    }
    try {
      if (req.method === 'GET' || req.method === 'HEAD') {
        respondJson(res, 200, {
          ok: true,
          config: currentConfig(),
          patch: sanitize(rawConfig),
          overrides: { ...fileConfig },
          defaults: DEFAULTS,
          sizes: Object.keys(SIZE_PRESETS),
          stateFile: STATE_FILE,
          // 自动推导出的 models 目录（modelsDir 为空时用它），供前端做输入框占位提示
          resolvedModelsDir: resolveModelsDir(currentConfig()),
        })
        return
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req)
        const incoming = sanitize(body?.config ?? body ?? {})
        const next = { ...fileConfig, ...incoming }
        // 只有「明确把自检关掉」时才清掉视觉模型字段，避免配置里留着一串模型名，
        // 让人误以为轻量自检也会调模型。
        //
        // ★ 不能写成「next.selfCheck 不是 vision 就删」：选视觉模型时前端分两次提交
        //   （先 provider、再 model），两次请求里 selfCheck 都还是旧值 off，一进来就被
        //   删掉，用户看到的就是「选了模型又自动弹回不自检」。
        //   改成只在这次请求真的把 selfCheck 设成非 vision 时才清。
        const turningOff = incoming.selfCheck !== undefined && incoming.selfCheck !== 'vision'
        if (turningOff) {
          delete next.selfCheckProvider
          delete next.selfCheckModel
        }
        await mkdir(STATE_DIR, { recursive: true })
        await writeFile(STATE_FILE, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
        fileConfig = next
        respondJson(res, 200, { ok: true, config: currentConfig(), overrides: { ...fileConfig } })
        return
      }
      res.writeHead(405, { Allow: 'GET, HEAD, POST' })
      res.end()
    } catch (error) {
      respondJson(res, 400, { ok: false, error: error?.message ?? String(error) })
    }
  }

  const onStatus = async (req, res) => {
    if (!isLocalRequest(req)) {
      respondJson(res, 403, { ok: false, error: '只接受本机请求' })
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' })
      res.end()
      return
    }
    const cfg = currentConfig()
    const baseUrl = String(cfg.comfyUrl ?? DEFAULTS.comfyUrl).replace(/\/+$/u, '')
    // 正在出图（busySince 有值）就把探活超时放宽：采样期间 /system_stats 排队很慢，
    // 按空闲时的超时去判，出图中盘一半会被误报成「离线」。
    const health = await checkComfy(baseUrl, { busy: busySince > 0 })
    // 在线时顺手刷新硬件快照，离线时沿用上次的（设置页仍能显示机器信息）
    if (health.online) {
      const hw = readHardware(health.devices)
      if (hw && hw.vramTotalMb !== null) hardwareCache = hw
    }
    // 队列忙不忙决定状态座显示「出图中」还是「就绪」；读不到队列就按空闲处理。
    let busy = false
    let running = 0
    let pending = 0
    if (health.online) {
      try {
        const queueRes = await comfyFetch(`${baseUrl}/queue`, {}, 8000)
        const queue = await queueRes.json()
        running = Array.isArray(queue?.queue_running) ? queue.queue_running.length : 0
        pending = Array.isArray(queue?.queue_pending) ? queue.queue_pending.length : 0
        busy = running + pending > 0
      } catch (error) {
        busy = false
      }
    }
    // 进度只认 10 秒内的新鲜数据，避免任务结束后残留一个旧百分比
    const fresh = liveProgress && Date.now() - liveProgress.at < 10000 ? liveProgress : null
    // 配置待优化项：状态座和设置页据此变黄提示
    const paramIssues = computeParamIssues(cfg)
    respondJson(res, 200, {
      ok: true,
      endpoint: baseUrl,
      arch: lastBusyArch,
      archLabel: lastBusyArch === ''
        ? ''
        : (ARCHITECTURES[lastBusyArch]?.shortLabel ?? ARCHITECTURES[lastBusyArch]?.label ?? ''),
      paramIssues,
      online: health.online === true,
      version: health.version ?? '',
      ...(health.online ? {} : { reason: health.reason }),
      busy,
      running,
      pending,
      starting: launching,
      // 出图已完成但还在自检：状态座据此显示「自检中」而不是「就绪」
      checking: selfChecking,
      autoStart: cfg.autoStart !== false,
      progress: fresh === null ? null : { value: fresh.value, max: fresh.max },
      busySince: busySince > 0 ? busySince : null,
      // 进度样式固定为填充，不再下发
      // 离线时把上次启动失败的原因带出去，状态座的 tooltip 能显示
      lastError: health.online ? '' : lastStartError,
      // 在线时也要能告诉用户「上一次出图为什么失败」——
      // 这类错误（节点异常、显存不足、参数不对）和服务掉线是两回事
      taskError: health.online ? lastTaskError : '',
      // 机器信息与参考图上限（设置页展示用）
      hardware: hardwareCache,
      refLimit: resolveRefLimit(cfg, hardwareCache),
      // 自动探测到的 ComfyUI 安装位置：设置页顶部状态栏直接显示，用户不用再去填路径
      comfy: (() => {
        const workdir = comfyRoot(cfg)
        return {
          workdir,
          mainPy: String(cfg.comfyMainPy ?? '').trim(),
          python: String(cfg.comfyPython ?? '').trim(),
          modelsDir: resolveModelsDir(cfg),
          // 路径写出来了，但里面到底有没有 ComfyUI？状态栏据此区分
          // 「已关联，等待启动」和「路径下没有 ComfyUI」
          valid: isComfyDirSync(workdir),
        }
      })(),
    })
  }

  /** HTTP 版出图：给不方便走 tool 调用的场景用（本机请求才放行） */
  const onDraw = async (req, res) => {
    if (!isLocalRequest(req)) {
      respondJson(res, 403, { ok: false, error: '只接受本机请求' })
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' })
      res.end()
      return
    }
    try {
      const body = await readJsonBody(req)
      const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : ''
      if (prompt === '') {
        respondJson(res, 400, { ok: false, error: 'prompt 不能为空' })
        return
      }
      const args = { prompt }
      if (typeof body?.image === 'string' && body.image.trim() !== '') args.image = body.image.trim()
      if (Array.isArray(body?.images)) args.images = body.images.filter((x) => typeof x === 'string')
      // 原样传进去，负数/超界由 resolveSeed 统一夹进合法区间
      if (Number.isFinite(Number(body?.seed))) args.seed = Number(body.seed)
      const result = await generateImage(args)
      respondJson(res, 200, { ok: true, ...result })
    } catch (error) {
      respondJson(res, 500, { ok: false, error: error?.message ?? String(error) })
    }
  }

  /**
   * 读回一张已生成的图，给设置页「快速出图」显示缩略图用。
   *
   * 安全：path 参数先转绝对路径，再和输出目录做 relative 比对。
   * 只要有 `..` 前缀就拒绝——否则这个路由就变成「读任意本地文件」的洞。
   * 输出目录本身也允许（rel === '' 时按目录处理，readFile 会报 EISDIR，走 500）。
   */
  const onImage = async (req, res) => {
    if (!isLocalRequest(req)) {
      respondJson(res, 403, { ok: false, error: '只接受本机请求' })
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' })
      res.end()
      return
    }
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const raw = (url.searchParams.get('path') ?? '').trim()
      if (raw === '') {
        respondJson(res, 400, { ok: false, error: 'path 不能为空' })
        return
      }
      const cfg = currentConfig()
      const root = resolve(resolveOutputDir(cfg))
      const target = resolve(raw)
      const rel = relative(root, target)
      if (rel === '' || rel.startsWith('..')) {
        respondJson(res, 403, { ok: false, error: '只能读取输出目录里的图片' })
        return
      }
      const buffer = await readFile(target)
      const dot = target.lastIndexOf('.')
      const ext = dot >= 0 ? target.slice(dot).toLowerCase() : ''
      const type = ext === '.jpg' || ext === '.jpeg'
        ? 'image/jpeg'
        : ext === '.webp'
          ? 'image/webp'
          : 'image/png'
      res.writeHead(200, {
        'Content-Type': type,
        'Content-Length': buffer.length,
        'Cache-Control': 'no-store',
      })
      res.end(req.method === 'HEAD' ? undefined : buffer)
    } catch (error) {
      const status = error?.code === 'ENOENT' ? 404 : 500
      respondJson(res, status, { ok: false, error: error?.message ?? String(error) })
    }
  }
  /**
   * 在系统文件管理器里定位一张已生成的图。
   *
   * 和 image 路由同一套路径校验：只允许输出目录里的文件，避免「打开任意路径」
   * 被跨站请求利用。Windows 用 explorer /select 顺手选中那个文件；macOS 用
   * open -R；其余平台退化成打开所在目录。
   */
  /**
   * 接收前端拖进来的图片，落到临时目录，返回真实路径。
   *
   * 为什么要走上传：浏览器拖放只能拿到 File 对象（有内容、没有路径），
   * 而参考图最终要交给 ComfyUI 的 LoadImage 读盘，路径是必须的。
   * 所以先把字节传上来存成文件，再把路径回给前端当参考图用。
   *
   * 存到 %TEMP%\easy-paint-refs\ 而不是输出目录：这是中间产物，
   * 不该混进用户的成品文件夹。重名自动加时间戳，不会互相覆盖。
   */
  const onUploadImage = async (req, res) => {
    if (!isLocalRequest(req)) { respondJson(res, 403, { ok: false, error: '只接受本机请求' }); return }
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(); return }
    try {
      // 文件名走 header：中文名用 encodeURIComponent 编码，这里解码回来
      const rawName = String(req.headers['x-filename'] ?? '').trim()
      let name = 'image.png'
      try { if (rawName !== '') name = decodeURIComponent(rawName) } catch { name = rawName }

      // 只留文件名本身，防路径穿越
      name = basename(name).replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_')
      if (name === '' || name === '.' || name === '..') name = 'image.png'
      const ext = (name.match(/\.[^.]+$/u)?.[0] ?? '').toLowerCase()
      if (!['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif'].includes(ext)) {
        respondJson(res, 400, { ok: false, error: '只接受图片文件（png / jpg / webp / bmp / gif）' })
        return
      }

      const dir = join(tmpdir(), 'easy-paint-refs')
      await mkdir(dir, { recursive: true })
      // 时间戳前缀：同一个文件反复拖进来不会覆盖前一次的
      const target = join(dir, `${Date.now()}-${name}`)

      // 流式写入：大图也不会把整个文件读进内存
      await new Promise((resolvePromise, rejectPromise) => {
        const out = createWriteStream(target)
        req.on('error', rejectPromise)
        out.on('error', rejectPromise)
        out.on('finish', resolvePromise)
        req.pipe(out)
      })

      const size = statSync(target).size
      if (size === 0) {
        await rm(target, { force: true })
        respondJson(res, 400, { ok: false, error: '收到的文件是空的' })
        return
      }
      respondJson(res, 200, { ok: true, path: target, name, size })
    } catch (error) {
      respondJson(res, 200, { ok: false, error: error?.message ?? String(error) })
    }
  }

  const onReveal = async (req, res) => {
    if (!isLocalRequest(req)) {
      respondJson(res, 403, { ok: false, error: '只接受本机请求' })
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' })
      res.end()
      return
    }
    try {
      const body = await readJsonBody(req)
      const raw = typeof body?.path === 'string' ? body.path.trim() : ''
      if (raw === '') {
        respondJson(res, 400, { ok: false, error: 'path 不能为空' })
        return
      }
      const cfg = currentConfig()
      const root = resolve(resolveOutputDir(cfg))
      const target = resolve(raw)
      const rel = relative(root, target)
      if (rel === '' || rel.startsWith('..')) {
        respondJson(res, 403, { ok: false, error: '只能打开输出目录里的图片' })
        return
      }
      if (!existsSync(target)) {
        respondJson(res, 404, { ok: false, error: '文件不存在，可能已被移走' })
        return
      }
      if (process.platform === 'win32') {
        // 要「打开文件夹并选中这个文件」，参数必须原样是 /select,"C:\完整路径"。
        // 默认的 spawn 会给含空格的参数整体套一层引号，拼成
        // "/select,C:\...\Easy Paint\x.png"（整个带引号），explorer 认不出，
        // 点了毫无反应。windowsVerbatimArguments 让参数不经 shells 处理直接传过去。
        spawn('explorer.exe', [`/select,"${target}"`], {
          detached: true,
          stdio: 'ignore',
          windowsVerbatimArguments: true,
        }).unref()
      } else if (process.platform === 'darwin') {
        spawn('open', ['-R', target], { detached: true, stdio: 'ignore' }).unref()
      } else {
        spawn('xdg-open', [dirname(target)], { detached: true, stdio: 'ignore' }).unref()
      }
      respondJson(res, 200, { ok: true })
    } catch (error) {
      respondJson(res, 500, { ok: false, error: error?.message ?? String(error) })
    }
  }
  /**
   * 打开配置里的输出目录。
   *
   * 不接收参数，路径一律取当前配置——这个按钮的语义是「打开我的出图目录」，
   * 让前端传路径反而多一个可被跨站请求利用的入口。
   * 目录还没建（一张都没出过）就先建出来，否则资源管理器会弹一个错误框。
   */
  const onOpenOutput = async (req, res) => {
    if (!isLocalRequest(req)) {
      respondJson(res, 403, { ok: false, error: '只接受本机请求' })
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' })
      res.end()
      return
    }
    try {
      const cfg = currentConfig()
      const folder = resolve(resolveOutputDir(cfg))
      // 先回响应，再在后台拉 explorer。
      // explorer.exe 冷启动通常要几百毫秒，等它跑完再响应会让按钮一直转圈；
      // 反正窗口弹出来时请求早就结束了，没必要让前端陪着等。
      // 这里不 mkdir：目录由 ComfyUI 保存图片时自己建，插件不再碰文件系统。
      respondJson(res, 200, { ok: true, path: folder, missing: !existsSync(folder) })
      void (async () => {
        try {
          if (process.platform === 'win32') {
            spawn('explorer.exe', [folder], { detached: true, stdio: 'ignore' }).unref()
          } else if (process.platform === 'darwin') {
            spawn('open', [folder], { detached: true, stdio: 'ignore' }).unref()
          } else {
            spawn('xdg-open', [folder], { detached: true, stdio: 'ignore' }).unref()
          }
        } catch {}
      })()
    } catch (error) {
      respondJson(res, 500, { ok: false, error: error?.message ?? String(error) })
    }
  }

  /**
   * 列出工作流目录里的自定义工作流，附带自动识别出来的参数位置。
   * GET 直接返回列表；前端「刷新工作流列表」就是重新打这个接口。
   */
  const onWorkflows = async (req, res) => {
    if (!isLocalRequest(req)) {
      respondJson(res, 403, { ok: false, error: '只接受本机请求' })
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' })
      res.end()
      return
    }
    try {
      const cfg = currentConfig()
      const dir = resolveCustomWorkflowDir(cfg)
      const { workflows, errors } = await discoverCustomWorkflows(dir)
      respondJson(res, 200, {
        ok: true,
        dir,
        workflows: workflows.map((entry) => ({
          id: entry.id,
          label: entry.label,
          task: entry.task,
          file: entry.file,
          // 设置页要显示「这个工作流能吃几张图」「有没有 LoRA 槽位」
          hasImageInput: Boolean(entry.slots.image),
          hasSecondImage: Boolean(entry.slots.image2),
          hasNegative: Boolean(entry.slots.negative),
          hasLora: Boolean(entry.slots.lora),
          hasSize: Boolean(entry.slots.width),
          defaults: entry.defaults,
          notes: entry.notes,
        })),
        errors,
      })
    } catch (error) {
      respondJson(res, 200, { ok: false, error: error?.message ?? String(error) })
    }
  }

  const onModels = async (req, res) => {
    if (!isLocalRequest(req)) {
      respondJson(res, 403, { ok: false, error: '只接受本机请求' })
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' })
      res.end()
      return
    }
    const cfg = currentConfig()
    const baseUrl = String(cfg.comfyUrl ?? DEFAULTS.comfyUrl).replace(/\/+$/u, '')
    const health = await checkComfy(baseUrl)

    // 优先直接扫磁盘：切模型只是写配置，不该依赖 ComfyUI 是否运行。
    // 扫到东西就直接返回，扫不到（路径没配 / 目录不存在）再退回 ComfyUI 或缓存。
    try {
      const modelsRoot = resolveModelsDir(cfg)
      if (modelsRoot !== '') {
        const [unet, clip, vae, checkpoints, loras] = await Promise.all([
          listFromDisk(modelsRoot, MODEL_SUBDIRS.unet),
          listFromDisk(modelsRoot, MODEL_SUBDIRS.clip),
          listFromDisk(modelsRoot, MODEL_SUBDIRS.vae),
          listFromDisk(modelsRoot, MODEL_SUBDIRS.checkpoints),
          listFromDisk(modelsRoot, MODEL_SUBDIRS.loras),
        ])
        const total = unet.length + clip.length + vae.length + checkpoints.length + loras.length
        if (total > 0) {
          const loraMeta = {}
          const loraDir = join(modelsRoot, 'loras')
          for (const name of loras) {
            const full = join(loraDir, ...name.split('/'))
            const got = await readLoraBaseModel(full)
            loraMeta[name] = { raw: got, family: normalizeBaseModel(got) }
          }
          const next = { unet, clip, vae, checkpoints, loras, loraMeta }
          modelsCache = next
          void saveModelsCache(next)
          respondJson(res, 200, {
            ok: true,
            stale: false,
            source: 'disk',
            ...next,
            ...RECOMMENDED_ALL(),
          })
          return
        }
      }
    } catch {}

    // 磁盘扫不到就退回缓存（ComfyUI 也不必在线）
    if (modelsCache) {
      respondJson(res, 200, {
        ok: true,
        stale: true,
        reason: health.online ? 'disk empty' : health.reason,
        ...modelsCache,
        ...RECOMMENDED_ALL(),
      })
      return
    }
    if (!health.online) {
      respondJson(res, 200, {
        ok: false,
        error: `ComfyUI 未运行，也没有可用的缓存列表（${health.reason}）`,
        ...RECOMMENDED_ALL(),
      })
      return
    }

    // 从 ComfyUI 的加载器节点反查它真正认得的文件，列表才和磁盘一致。
    const pick = (data, nodeType, field) => {
      const list = data?.[nodeType]?.input?.required?.[field]?.[0]
      if (!Array.isArray(list)) return []
      // VAELoader 会混进 pixel_space 这类伪条目，只保留真实文件名
      return list.filter((item) => typeof item === 'string' && /\.[a-z0-9]+$/iu.test(item))
    }
    try {
      const [unetData, clipData, vaeData, ckptData, loraData] = await Promise.all([
        comfyFetch(`${baseUrl}/object_info/UNETLoader`, {}, 15000).then((r) => r.json()),
        comfyFetch(`${baseUrl}/object_info/CLIPLoader`, {}, 15000).then((r) => r.json()),
        comfyFetch(`${baseUrl}/object_info/VAELoader`, {}, 15000).then((r) => r.json()),
        comfyFetch(`${baseUrl}/object_info/CheckpointLoaderSimple`, {}, 15000).then((r) => r.json()),
        comfyFetch(`${baseUrl}/object_info/LoraLoader`, {}, 15000).then((r) => r.json()),
      ])
      const next = {
        unet: pick(unetData, 'UNETLoader', 'unet_name'),
        clip: pick(clipData, 'CLIPLoader', 'clip_name'),
        vae: pick(vaeData, 'VAELoader', 'vae_name'),
        // SDXL 等单文件 checkpoint 走这个加载器
        checkpoints: pick(ckptData, 'CheckpointLoaderSimple', 'ckpt_name'),
        loras: pick(loraData, 'LoraLoader', 'lora_name'),
        // 每个 LoRA 的底模标识，供前端做「和 Checkpoint 是否同系」的提示
        loraMeta: await (async () => {
          const names = pick(loraData, 'LoraLoader', 'lora_name')
          const out = {}
          if (names.length === 0) return out
          const cfg = currentConfig()
          const root = String(cfg.comfyWorkdir || '').trim()
            || (String(cfg.comfyMainPy || '').trim() !== '' ? dirname(String(cfg.comfyMainPy)) : '')
          if (root === '') {
            for (const name of names) out[name] = { raw: '', family: 'unknown' }
            return out
          }
          const loraDir = join(root, 'models', 'loras')
          for (const name of names) {
            const full = join(loraDir, ...name.split('/'))
            const got = await readLoraBaseModel(full)
            out[name] = { raw: got, family: normalizeBaseModel(got) }
          }
          return out
        })(),
      }
      modelsCache = next
      void saveModelsCache(next)
      respondJson(res, 200, { ok: true, stale: false, ...next, ...RECOMMENDED_ALL() })
    } catch (error) {
      // 实时读取失败也退回缓存，别让下拉突然消失
      if (modelsCache) {
        respondJson(res, 200, {
          ok: true,
          stale: true,
          reason: error?.message ?? String(error),
          ...modelsCache,
          ...RECOMMENDED_ALL(),
        })
        return
      }
      respondJson(res, 200, { ok: false, error: error?.message ?? String(error), ...RECOMMENDED_ALL() })
    }
  }

  /**
   * 手动拉起 ComfyUI。
   *
   * 端口被占用时先等 15 秒（可能对方正在启动），等不到就判断占用者：是 python
   * 就清掉僵尸再启动，一次点击就能恢复；不是就拒绝并说明，绝不盲杀。
   *
   * force 参数保留兼容前端调用，但现在两条路径都走同一套自动清理，不再区分
   * 「第一次只提示、第二次才强制」。
   *
   * launching 挂着但端口空着时，认为是上次启动失败留下的标志，复位后继续。
   */
  const onLaunch = async (req, res) => {
    if (!isLocalRequest(req)) {
      respondJson(res, 403, { ok: false, error: '只接受本机请求' })
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' })
      res.end()
      return
    }

    let force = false
    try {
      const body = await readJsonBody(req)
      force = body?.force === true
    } catch {
      // 空 body 或非法 JSON 一律按普通模式处理
    }

    const cfg = currentConfig()
    const baseUrl = String(cfg.comfyUrl ?? DEFAULTS.comfyUrl).replace(/\/+$/u, '')

    if (launching) {
      // 「正在启动」这个标志可能是上一次启动失败后没复位留下的。
      // 判断依据：真在启动的话，端口早就该有人在监听了；端口空着却还挂着
      // launching，说明那次启动其实已经死了——自愈后继续，不让用户干等 240 秒。
      const alivePort = Number(comfyPort(baseUrl))
      const portListening = Number.isFinite(alivePort) && await isPortOpen(alivePort)
      if (portListening) {
        respondJson(res, 200, { ok: true, already: true, note: '正在启动中' })
        return
      }
      launching = false
      lastStartError = ''
    }
    if (cfg.autoStart === false) {
      respondJson(res, 200, { ok: false, error: '自动启动已在设置里关闭，先打开那个开关' })
      return
    }

    const health = await checkComfy(baseUrl)
    if (health.online) {
      respondJson(res, 200, { ok: true, already: true, version: health.version })
      return
    }

    // 前置检查启动所需文件，失败立刻告诉用户，不用等超时
    const python = String(cfg.comfyPython ?? '').trim()
    const mainPy = String(cfg.comfyMainPy ?? '').trim()
    if (python === '' || mainPy === '') {
      respondJson(res, 200, { ok: false, error: '没有配置 comfyPython / comfyMainPy' })
      return
    }
    if (!existsSync(python)) {
      respondJson(res, 200, { ok: false, error: `comfyPython 指向的文件不存在：${python}` })
      return
    }
    if (!existsSync(mainPy)) {
      respondJson(res, 200, { ok: false, error: `comfyMainPy 指向的文件不存在：${mainPy}` })
      return
    }

    const port = Number(comfyPort(baseUrl))
    const occupied = Number.isFinite(port) && await isPortOpen(port)

    if (occupied) {
      // 端口有人：先给一点时间（可能是用户刚手动启动、模型还在加载）
      const probeWaitMs = 15000
      const probeDeadline = Date.now() + probeWaitMs
      while (Date.now() < probeDeadline) {
        await sleep(2000)
        const h = await checkComfy(baseUrl)
        if (h.online) {
          respondJson(res, 200, { ok: true, already: true, version: h.version })
          return
        }
      }

      // 15 秒还没响应：显存溢出后模型加载会挂死，进程还在、端口还占着但永远不恢复。
      // 这里直接清掉重来——用户点一次启动就该恢复，不需要再点两次确认。
      // 安全闸保留：只杀进程名含 python 的，别的一律拒绝并如实说明。
      const pid = await findPidByPort(port)
      if (pid === null) {
        respondJson(res, 200, { ok: false, error: `端口 ${port} 被占用，但找不到占用进程` })
        return
      }
      const processName = await getProcessName(pid)
      if (processName === '' || !processName.includes('python')) {
        respondJson(res, 200, {
          ok: false,
          zombie: true,
          pid,
          processName,
          port,
          error: processName === ''
            ? `端口 ${port} 被一个无法识别的进程（pid ${pid}）占用，为安全起见已拒绝终止。请手动结束它。`
            : `端口 ${port} 被 ${processName}（pid ${pid}）占用，不是 ComfyUI，已拒绝终止。`
              + ' 请手动结束后再启动，或在设置里把 ComfyUI 地址改到别的端口。',
        })
        return
      }
      const killed = await killProcess(pid)
      if (!killed) {
        respondJson(res, 200, { ok: false, error: `终止卡死的 pid ${pid} 失败，可能需要管理员权限` })
        return
      }
      for (let i = 0; i < 24; i += 1) {
        await sleep(500)
        if (!await isPortOpen(port, 800)) break
      }
      if (await isPortOpen(port, 800)) {
        respondJson(res, 200, { ok: false, error: `已终止 pid ${pid}，但端口 ${port} 仍被占用` })
        return
      }
      // 端口干净了，落到下面的正常启动流程
    }

    // 异步启动并等待就绪；launching 由 ensureComfy 内部维护，status 会反映 starting
    void ensureComfy(cfg).catch((error) => {
      lastStartError = error?.message ?? String(error)
    })
    respondJson(res, 200, { ok: true, started: true, forced: force })
  }

  /** 手动终止 ComfyUI 释放显存。带进程名校验，绝不误杀别的程序。 */
  const onStop = async (req, res) => {
    if (!isLocalRequest(req)) {
      respondJson(res, 403, { ok: false, error: '只接受本机请求' })
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' })
      res.end()
      return
    }
    const cfg = currentConfig()
    const baseUrl = String(cfg.comfyUrl ?? DEFAULTS.comfyUrl).replace(/\/+$/u, '')
    const port = Number(comfyPort(baseUrl))
    if (!Number.isFinite(port) || port <= 0) {
      respondJson(res, 200, { ok: false, error: '无法从 comfyUrl 解析出端口' })
      return
    }

    // 启动中的 ComfyUI 还没绑端口，靠端口找不到人。直接杀我们自己的句柄最准，
    // 否则用户点「终止」只会得到「已经停了」，而进程其实还在慢慢起来。
    if (launchChild !== null && launchChild.exitCode === null && launchChild.killed !== true) {
      const childPid = launchChild.pid
      try {
        launchChild.kill()
      } catch (error) {
        respondJson(res, 200, { ok: false, error: `终止启动中的进程失败：${error?.message ?? error}` })
        return
      }
      for (let i = 0; i < 20; i += 1) {
        await sleep(500)
        if (launchChild === null) break
      }
      // ★ 关键：ensureComfy 还在那个最长 240 秒的等待循环里等这个进程起来。
      // 不把启动标志复位的话，状态座会永远停在「启动中」，点启动也只回
      // 「正在启动中」——进程明明已经没了，界面却还卡着。
      launching = false
      lastStartError = ''
      respondJson(res, 200, { ok: true, pid: childPid, killedLaunching: true })
      return
    }

    const health = await checkComfy(baseUrl)
    const pid = await findPidByPort(port)

    // HTTP 不通不等于「没在跑」：显存溢出后模型加载会挂住，进程还在、端口还占着，
    // 但所有接口都超时。这时如果直接回「已经停了」，用户点多少次都起不来新的——
    // 必须把这个僵尸进程清掉，端口腾出来，下一次启动才能绑上去。
    if (!health.online) {
      if (pid === null) {
        respondJson(res, 200, { ok: true, already: true })
        return
      }
      const stuckName = await getProcessName(pid)
      if (stuckName === '' || !stuckName.includes('python')) {
        respondJson(res, 200, {
          ok: false,
          error: stuckName === ''
            ? `端口 ${port} 被一个无法识别的进程（pid ${pid}）占用，为安全起见已拒绝终止`
            : `端口 ${port} 被 ${stuckName}（pid ${pid}）占用，不是 ComfyUI，已拒绝终止`,
        })
        return
      }
      const killedStuck = await killProcess(pid)
      if (!killedStuck) {
        respondJson(res, 200, { ok: false, error: `终止卡死的 pid ${pid} 失败，可能需要管理员权限` })
        return
      }
      for (let i = 0; i < 20; i += 1) {
        await sleep(500)
        if (!(await isPortOpen(port, 800))) {
          respondJson(res, 200, { ok: true, pid, killedStuck: true })
          return
        }
      }
      respondJson(res, 200, { ok: false, error: `已请求终止 pid ${pid}，但端口 ${port} 仍被占用` })
      return
    }

    if (pid === null) {
      respondJson(res, 200, { ok: false, error: `找不到监听 ${port} 端口的进程` })
      return
    }
    // ★ 安全闸：确认目标进程确实是 python，避免把占用同端口的别的程序杀掉
    const procName = await getProcessName(pid)
    if (procName === '' || !procName.includes('python')) {
      respondJson(res, 200, {
        ok: false,
        error: procName === ''
          ? `无法确认 pid ${pid} 的进程名，为安全起见已拒绝终止`
          : `端口 ${port} 被 ${procName}（pid ${pid}）占用，不是 ComfyUI，已拒绝终止`,
      })
      return
    }
    const killed = await killProcess(pid)
    if (!killed) {
      respondJson(res, 200, { ok: false, error: `终止 pid ${pid} 失败，可能需要管理员权限` })
      return
    }
    // 等端口真正释放，再回报成功
    for (let i = 0; i < 20; i += 1) {
      await sleep(500)
      const stillOpen = await isPortOpen(port, 800)
      if (!stillOpen) {
        respondJson(res, 200, { ok: true, pid })
        return
      }
    }
    respondJson(res, 200, { ok: false, error: `已请求终止 pid ${pid}，但端口 ${port} 仍被占用` })
  }

  /** 列出 DSH 里声明了 image 输入的模型，供设置页选择视觉自检用哪个。 */
  const onVisionModels = async (req, res) => {
    if (!isLocalRequest(req)) {
      respondJson(res, 403, { ok: false, error: '只接受本机请求' })
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' })
      res.end()
      return
    }
    const llm = checkServices.llm
    if (!llm) {
      respondJson(res, 200, { ok: false, error: '当前 profile 没有 llm 服务，无法列模型' })
      return
    }
    try {
      const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
      const list = []
      const debug = []
      for (const provider of providers) {
        const providerId = String(provider?.provider ?? provider?.id ?? provider?.name ?? '')
        if (providerId === '') continue
        let models = []
        try {
          models = await llm.listModels(providerId)
        } catch {
          models = []
        }
        debug.push({ provider: providerId, count: Array.isArray(models) ? models.length : 0 })
        for (const model of models) {
          const modalities = Array.isArray(model?.inputModalities) ? model.inputModalities : []
          // 只列明确声明支持 image 的；未声明模态的不列，避免选了却用不了
          if (!modalities.includes('image')) continue
          list.push({
            provider: providerId,
            model: String(model?.model ?? model?.id ?? ''),
            name: String(model?.name ?? model?.displayName ?? model?.model ?? model?.id ?? ''),
          })
        }
      }
      respondJson(res, 200, { ok: true, models: list, scanned: debug })
    } catch (error) {
      respondJson(res, 200, { ok: false, error: error?.message ?? String(error) })
    }
  }

  /** 首次安装时探测 ComfyUI 与 Python 路径。 */
  const onDetect = async (req, res) => {
    if (!isLocalRequest(req)) {
      respondJson(res, 403, { ok: false, error: '只接受本机请求' })
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' })
      res.end()
      return
    }
    try {
      // body.root 有值时按用户指定目录深扫，否则走常见位置粗扫
      let body = null
      try {
        body = await readJsonBody(req)
      } catch {
        body = null
      }
      const customRoot = typeof body?.root === 'string' ? body.root.trim() : ''
      // shallow: true → 只在这个目录自己 + 直接子目录里找，几毫秒就返回。
      // 目录树里每点一下都走这条，用户不用等 30 秒深扫。
      if (body?.shallow === true && customRoot !== '') {
        const found = await findComfyInDir(customRoot)
        respondJson(res, 200, { ok: true, ...found })
        return
      }
      const result = customRoot === ''
        ? await detectComfyInstallations()
        : await detectInCustomRoot(customRoot)
      respondJson(res, 200, { ok: true, ...result })
    } catch (error) {
      respondJson(res, 200, { ok: false, error: error?.message ?? String(error) })
    }
  }

  /**
   * 列目录 + 列工作流文件，给设置页的「选工作流」弹窗用。
   *
   * 和选 ComfyUI 路径那个弹窗是同一套 qwd-picker 界面，区别只是这里会把
   * .json 文件也列出来点。不用系统文件对话框：插件界面本来就有一套自己
   * 风格的弹窗，混用会很跳，而且系统对话框在浏览器被压到后面时还容易看不见。
   */
  const onBrowseWorkflows = async (req, res) => {
    if (!isLocalRequest(req)) {
      respondJson(res, 403, { ok: false, error: '只接受本机请求' })
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' })
      res.end()
      return
    }
    try {
      let body = null
      try { body = await readJsonBody(req) } catch { body = null }
      const target = typeof body?.path === 'string' ? body.path.trim() : ''
      const result = await listChildDirs(target, { fileExt: CUSTOM_WORKFLOW_SUFFIX })

        // 顺手把每个 json 的识别结果带上，用户点一下就知道这个工作流能干什么。
        // 判定顺序和 onReadWorkflow 保持一致：先看是不是界面图，再看有没有提示词。
        const workflows = []
        for (const file of result.files) {
          let raw
          try {
            raw = JSON.parse(await readFile(file.path, 'utf8'))
          } catch (error) {
            // 连 JSON 都不是，也列出来并说原因，省得用户以为文件丢了
            workflows.push({
              name: file.name, path: file.path, ok: false,
              error: describeWorkflowError(error),
            })
            continue
          }

          if (Array.isArray(raw) || typeof raw !== 'object' || raw === null) {
            workflows.push({
              name: file.name, path: file.path, ok: false,
              error: '这不是一个工作流文件',
            })
            continue
          }

          if (isUiFormatWorkflow(raw)) {
            workflows.push({
              name: file.name, path: file.path, ok: false,
              error: describeWorkflowError(null, raw),
            })
            continue
          }

          const slots = detectWorkflowSlots(raw)
          if (!slots.prompt) {
            workflows.push({
              name: file.name, path: file.path, ok: false,
              error: '这个工作流里没找到提示词节点，没法用来出图',
            })
            continue
          }

          workflows.push({
            name: file.name,
            path: file.path,
            ok: true,
            slots: {
              prompt: true,
              negative: Boolean(slots.negative),
              steps: Boolean(slots.steps),
              cfg: Boolean(slots.cfg),
              denoise: Boolean(slots.seed),
              width: Boolean(slots.width),
              height: Boolean(slots.height),
              image: Boolean(slots.image),
              image2: Boolean(slots.image2),
              lora: Boolean(slots.lora),
            },
          })
        }

      respondJson(res, 200, { ok: true, ...result, workflows })
    } catch (error) {
      const code = error?.code
      const msg = code === 'ENOENT' ? '目录不存在'
        : code === 'ENOTDIR' ? '不是目录'
          : code === 'EACCES' ? '没有访问权限'
            : (error?.message ?? String(error))
      respondJson(res, 200, { ok: false, error: msg })
    }
  }

  /**
   * 读一个工作流文件并返回识别结果（选好之后确认用）。
   */
  const onReadWorkflow = async (req, res) => {
    if (!isLocalRequest(req)) {
      respondJson(res, 403, { ok: false, error: '只接受本机请求' })
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' })
      res.end()
      return
    }
    try {
      let body = null
      try { body = await readJsonBody(req) } catch { body = null }
      const target = typeof body?.path === 'string' ? body.path.trim() : ''
      if (target === '') throw new Error('没有指定工作流文件')
      if (!existsSync(target)) throw new Error('文件不存在：' + target)

      const raw = JSON.parse(await readFile(target, 'utf8'))
      if (Array.isArray(raw) || typeof raw !== 'object' || raw === null) {
        throw new Error('这不是一个工作流文件')
      }
      // ComfyUI 的普通 Save 存的是界面格式（nodes/links），API 格式是平铺的节点表
      if (isUiFormatWorkflow(raw)) {
        throw new Error('这是普通 Save 导出的界面图，插件读不了。请在 ComfyUI 里用「Save (API Format)」重新导出。')
      }

      const slots = detectWorkflowSlots(raw)
      if (!slots.prompt) throw new Error('这个工作流里没找到提示词节点，没法用来出图。')

      respondJson(res, 200, {
        ok: true,
        path: target,
        file: basename(target),
        label: basename(target).replace(/\.json$/i, ''),
        slots: {
          prompt: true,
          negative: Boolean(slots.negative),
          steps: Boolean(slots.steps),
          cfg: Boolean(slots.cfg),
          width: Boolean(slots.width),
          height: Boolean(slots.height),
          image: Boolean(slots.image),
          image2: Boolean(slots.image2),
          lora: Boolean(slots.lora),
        },
        defaults: detectWorkflowDefaults(raw, slots),
      })
    } catch (error) {
      respondJson(res, 200, { ok: false, error: error?.message ?? String(error) })
    }
  }

  const onBrowse = async (req, res) => {
    if (!isLocalRequest(req)) {
      respondJson(res, 403, { ok: false, error: '只接受本机请求' })
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' })
      res.end()
      return
    }
    try {
      let body = null
      try { body = await readJsonBody(req) } catch { body = null }
      const target = typeof body?.path === 'string' ? body.path.trim() : ''
      const result = await listChildDirs(target)
      respondJson(res, 200, { ok: true, ...result })
    } catch (error) {
      const code = error?.code
      const msg = code === 'ENOENT' ? '目录不存在' : code === 'ENOTDIR' ? '不是目录' : code === 'EACCES' ? '没有访问权限' : (error?.message ?? String(error))
      respondJson(res, 200, { ok: false, error: msg })
    }
  }

  // 设置页要用的 HTTP 路由。webServer 已在 inject 里声明，走到这里它一定就绪，
  // 直接同步注册即可（和 dsh-archive-manager 等插件同一套写法）。
  ctx.effect(() => {
    const disposers = [
      ctx.webServer.register({ kind: 'exact', path: CONFIG_PATH, handler: onConfig }),
      ctx.webServer.register({ kind: 'exact', path: STATUS_PATH, handler: onStatus }),
      ctx.webServer.register({ kind: 'exact', path: MODELS_PATH, handler: onModels }),
      ctx.webServer.register({ kind: 'exact', path: LAUNCH_PATH, handler: onLaunch }),
      ctx.webServer.register({ kind: 'exact', path: STOP_PATH, handler: onStop }),
      ctx.webServer.register({ kind: 'exact', path: VISION_MODELS_PATH, handler: onVisionModels }),
      ctx.webServer.register({ kind: 'exact', path: DETECT_PATH, handler: onDetect }),
      ctx.webServer.register({ kind: 'exact', path: BROWSE_PATH, handler: onBrowse }),
      ctx.webServer.register({ kind: 'exact', path: DRAW_PATH, handler: onDraw }),
      ctx.webServer.register({ kind: 'exact', path: IMAGE_PATH, handler: onImage }),
      ctx.webServer.register({ kind: 'exact', path: REVEAL_PATH, handler: onReveal }),
      ctx.webServer.register({ kind: 'exact', path: OPEN_OUTPUT_PATH, handler: onOpenOutput }),
      ctx.webServer.register({ kind: 'exact', path: WORKFLOWS_PATH, handler: onWorkflows }),
      ctx.webServer.register({ kind: 'exact', path: BROWSE_WORKFLOWS_PATH, handler: onBrowseWorkflows }),
      ctx.webServer.register({ kind: 'exact', path: READ_WORKFLOW_PATH, handler: onReadWorkflow }),
      ctx.webServer.register({ kind: 'exact', path: UPLOAD_IMAGE_PATH, handler: onUploadImage }),
    ]
    return () => { for (const dispose of disposers) dispose() }
  }, 'easy-paint: settings routes')
}
