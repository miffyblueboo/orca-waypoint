# 走到哪（orca-waypoint）

Orca 右侧边栏插件：打开任意一个对话，3 秒内看懂它背后的派工流程有几步、现在走到了哪一步、要不要你处理，以及每一步是谁做的。

<table>
  <tr>
    <td><img src="docs/preview-dark.png" alt="深色模式预览（模拟数据）" width="320"></td>
    <td><img src="docs/preview-light.png" alt="浅色模式预览（模拟数据）" width="320"></td>
  </tr>
</table>

## 功能特点

- **一眼看懂流程主干**：竖向流程线标出当前步骤、已完成、已跳过和未到的步骤。当前步骤自动展开，回退时合并同一步的派工次数。
- **需要你处理时高亮提醒**：仅在等待用户回复时在顶部显示黄色提示；其余状态保持克制，「没完成」不用刺眼红色。
- **进行中的步骤一眼可见**：蓝弧旋转，光点沿流程线进入当前步骤，卡片上缘有一条轻扫的蓝光。流程暂停、叫停或遇到问题时，面板用静态标记指出停在哪一步。系统开启减少动态效果时，进行中的步骤保留静态高亮。
- **自动跟随当前对话**：在 Orca 内切换对话或工作区时，右侧面板自动切换到对应流程；查看子对话时也会展示完整流程并标出「你正在看这个」。
- **点开看原始回复**：步骤和派工详情默认收起，点击即可展开查看原因与回复原文，不调用 AI 总结。
- **直接打开关联对话**：点击主对话或派工旁的 `↗` 即可打开对应的标签页，必要时先切到所属工作区。终端 Agent 优先聚焦终端。
- **纯本地、轻量**：以只读方式访问本机 Orca 数据库与可选的工作流状态文件。面板隐藏时停止轮询，所有操作都在本机完成。
- **深浅色与窄栏适配**：适配 Orca 主题色，常用 400px 及最窄 220px 侧栏均可清晰浏览。

## 安装方式

需要 macOS 上的 Orca `1.4.323` 或更新版本。

### 方式一：通过 Orca 社区插件市场安装

1. 在 Orca 打开 **Settings → Plugins → Add marketplace**。
2. 填写社区目录地址：`https://github.com/stablyai/orca-community-plugins.git`（Ref：`main`）。
3. 搜索 **走到哪**（`miffyblueboo.waypoint`）并安装批准权限。

### 方式二：通过 Git 地址直接安装

```sh
orca plugin install https://github.com/miffyblueboo/orca-waypoint.git
```

按提示检查权限并附带批准指纹完成安装。

### 方式三：从本地仓库安装

在仓库根目录执行以下命令，准备仅含插件文件的临时目录并安装：

```sh
stage=$(mktemp -d)
mkdir "$stage/src"
cp orca-plugin.json README.md LICENSE "$stage/"
cp src/*.mjs src/panel.html "$stage/src/"
orca plugin inspect "$stage"
orca plugin install "$stage"
```

安装完成后，点击 Orca 右侧边栏的旗子图标（「走到哪」）即可打开。

## 权限说明

- `trusted-worker`（本机后台进程）：以只读方式读取 Orca 数据库和工作流状态文件。点击 `↗` 时调用本机 `orca` 命令读取 Orca 窗口的辅助功能元素并点击目标标签。
- `workspace:read`：识别当前工作区及关联对话所属工作区。
- `agent:read`：匹配关联对话与可聚焦的终端。
- `workspace:write`：点击 `↗` 时用于切换到对应工作区或聚焦终端。
- macOS 辅助功能：打开普通对话标签需要在「系统设置 → 隐私与安全性 → 辅助功能」中允许 Orca Computer Use。

## 使用说明

- 默认从 Orca 派工记录识别步骤，零配置。普通派工按首次发生的顺序显示常见任务类型或任务名。存在本地工作流状态文件时，面板使用工作流提供的完整阶段和当前步骤。
- 切换对话后，面板通常在 2–6 秒内跟随更新（取决于 Orca 写入当前标签状态的时间）。
- `↗` 打开已存在的标签页，确认 Orca 选中目标对话后即完成。首次点击后若未确认切换，会尝试滚动标签栏并重试一次。标签页已关闭或暂时无法确认位置或切换时，面板会显示对话名和原因。
- 点击通常在后台执行。如果 Orca 明确因标题末尾的省略号拒绝后台点击，插件会在核对原窗口和目标后，用 `--restore-window` 重试一次。此时该 Orca 窗口可能切到前台。
- 在终端标签中直接运行的 Agent 暂不支持流程追踪。
- 标签识别的实现思路参考了 [orca-review-board](https://github.com/ahang008/orca-review-board)。

## 本地验证

```sh
node --test
orca plugin validate .
orca plugin check .
node preview.mjs --fixture test/fixtures/flow.json --theme light
```

## License

[MIT](LICENSE) © miffyblueboo
