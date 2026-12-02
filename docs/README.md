# docs

README 引用的界面截图，`screenshots.json` 列的就是这里的文件。

| 文件 | 对应界面 |
|---|---|
| `settings-overview.png` | 面板总览（完整两栏） |
| `comfy-path-picker.png` | ComfyUI 路径选择弹窗 |
| `fold-quickdraw.png` | 快速出图卡片（右栏） |
| `fold-basic.png` | 基础设置（已展开） |
| `fold-sdxl.png` | SDXL 设置（已展开） |
| `fold-qwen.png` | Qwen-Image 设置（已展开） |
| `fold-zimage.png` | Z-Image 设置（已展开） |
| `fold-custom.png` | 自定义工作流（已展开） |
| `status-seat.png` | 状态胶囊的 9 种状态 |

## 制作方式

截图不是真机截屏，而是用 `client.js` 里真实的 `STYLE` 常量（约 30 KB CSS）加
`SEAT_STYLE`（胶囊样式），按 JSX 的实际结构渲染，再用 headless 浏览器截图。

这样做的原因：真机截屏受系统主题、缩放、字体渲染影响，同一版本在不同机器上不一致；
用真实 CSS 渲染能保证与插件源码同步，改样式后重新生成即可。

**当前时效：全部对应 1.0.0**（入口搬到侧栏、两栏布局的这一版）。

### 1.0.0 这几张的变化

- `settings-overview.png` 重画成两栏：左边状态条 + 五个折叠面板 + 保存栏，右边快速出图卡片
- `fold-quickdraw.png` 不再是一个折叠面板，改成右栏那张卡片的单独截图
- 新增 `fold-custom.png`（自定义工作流面板）
- `comfy-path-picker.png`、`status-seat.png` 沿用旧图 —— 这两处界面没变

### 生成时的两个坑

1. **`.qwd-root` 在 flex 容器里要写死宽度**：它是 flex item，只写 `max-width`
   会被内容撑成 shrink-to-fit，内容少的图（比如推荐模型表）整张卡片会缩窄。
   要 `width: 660px` + `#wrap { flex: none }`。
2. **推荐模型表是真 `<table>`**：`.qwd-recommend-table` 的
   `width: 100%; table-layout: fixed` 只对 table 元素生效，
   用 div 模拟会让表格塌成内容宽度。

### 版式约定

所有图的界面内容在画面里**水平居中**，左右留白相等（16px）。
单面板图按 `.qwd-fold` 的实际边界裁剪，不多留空白。

如果之后又调整了样式或布局，需要按同样方式重新生成。
