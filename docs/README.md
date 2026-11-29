# docs

README 引用的界面截图，`screenshots.json` 列的就是这里的文件。

| 文件 | 对应界面 |
|---|---|
| `settings-overview.png` | 设置页总览 |
| `comfy-path-picker.png` | ComfyUI 路径选择面板 |
| `fold-quickdraw.png` | 快速出图面板（已展开） |
| `fold-basic.png` | 基础设置面板（已展开） |
| `fold-sdxl.png` | SDXL 设置面板（已展开） |
| `fold-qwen.png` | Qwen-Image 设置面板（已展开） |
| `fold-zimage.png` | Z-Image 设置面板（已展开） |
| `status-seat.png` | 状态胶囊的 9 种状态 |

## 制作方式

截图不是真机截屏，而是用 `client.js` 里真实的 `STYLE` 常量（约 34 KB CSS）加
`SEAT_STYLE`（胶囊样式），按 JSX 的实际结构渲染，再用 headless 浏览器截图。

这样做的原因：真机截屏受系统主题、缩放、字体渲染影响，同一版本在不同机器上不一致；
用真实 CSS 渲染能保证与插件源码同步，改样式后重新生成即可。

**时效说明**：`settings-overview.png`、`fold-basic.png`、`fold-qwen.png` 三张对应最新布局，
其余单面板图（`fold-quickdraw` / `fold-sdxl` / `fold-zimage` / `comfy-path-picker` / `status-seat`）
对应 0.5.0。

这几轮改的东西：
- 面板顺序调成「基础设置 → 快速出图 → Qwen-Image → SDXL → Z-Image」
- 「Qwen 设置」改名「Qwen-Image 设置」
- 「外观设置」不单开一个折叠，其中的状态胶囊开关并进基础设置
- 基础设置新增「选择视觉模型」下拉、「出图后自检」由下拉改成开关
- 「连不上时自动启动」改名「自动拉起」，状态胶囊的显隐改成保存即生效

所以重画了总览、基础设置、Qwen-Image 三张。其余面板内部内容和样式没变，不影响参考价值。

**版式约定**：所有图的界面内容在画面里**水平居中**，左右留白相等。
生成时用 `body { display: flex; justify-content: center }` 把内容容器推到中间，
再按实际内容裁掉多余上下留白——早期几张是靠左贴边的，已统一。

如果之后又调整了样式或布局，需要按同样方式重新生成。
