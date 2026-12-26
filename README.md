# 走到哪（orca-waypoint）

Orca 右侧边栏插件：打开任意一个对话，3 秒内看懂它背后的派工流程有几步、现在走到了哪一步、要不要你处理，以及每一步是谁做的。

<table>
  <tr>
    <td><img src="docs/preview-dark.png" alt="深色模式预览（模拟数据）" width="320"></td>
    <td><img src="docs/preview-light.png" alt="浅色模式预览（模拟数据）" width="320"></td>
  </tr>
</table>

## 功能特点

- **一眼看懂流程主干**：用竖向流程线展示全部步骤，当前步骤高亮自动展开，已完成步骤收成一行，未到步骤置灰；步骤回退时自动合并计数，不重复堆叠。
- **需要你处理时高亮提醒**：仅在等待用户回复时在顶部显示黄色提示；其余状态保持克制，「没完成」不用刺眼红色。
- **自动跟随当前对话**：在 Orca 内切换对话或工作区时，右侧面板自动切换到对应流程；查看子对话时也会展示完整流程并标出「你正在看这个」。
- **点开看原始回复**：步骤和派工详情默认收起，点击即可展开查看原因与回复原文，不调用 AI 总结。
- **纯本地、只读、轻量**：仅只读访问本机 Orca 数据库与可选的工作流状态文件，不联网、不上传任何数据；面板隐藏时停止轮询。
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

- `trusted-worker`（本机后台进程）：仅以只读方式读取本机 Orca 数据库及工作流状态文件，不修改任何数据，不联网。
- `workspace:read`：识别当前工作区及关联对话所属工作区。
- `agent:read`：匹配关联对话与可聚焦的终端。
- `workspace:write`：仅在你点击 `↗` 时用于切换到对应工作区或聚焦终端。由于 Orca 暂未向插件公开直接跳转普通结构化对话的接口，点击后会先切到目标工作区并提示对话名称，方便在标签栏中定位。

## 使用说明

- 切换对话后，面板通常在 2–6 秒内跟随更新（取决于 Orca 写入当前标签状态的时间）。
- 在终端标签中直接运行的 Agent 暂不支持流程追踪。

## 本地验证

```sh
node --test
orca plugin validate .
orca plugin check .
node preview.mjs --fixture test/fixtures/flow.json --theme light
```

## License

[MIT](LICENSE) © miffyblueboo
