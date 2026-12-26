# 走到哪

在 Orca 右侧栏查看当前对话的派工步骤、进度和关联对话。点开一条派工即可读取该次回复原文。

## 本地安装

需要 macOS 上的 Orca 1.4.323 或更新版本。在仓库根目录执行以下命令，准备仅含插件文件的安装目录。

```sh
stage=$(mktemp -d)
mkdir "$stage/src"
cp orca-plugin.json README.md LICENSE "$stage/"
cp src/*.mjs src/panel.html "$stage/src/"
orca plugin inspect "$stage"
orca plugin install "$stage"
```

检查 Orca 列出的权限，然后按它提示的命令附上批准指纹安装。安装后点击右侧栏的「走到哪」图标。

- `workspace:read` 用来辨认当前工作区和查找对话所属工作区。
- `agent:read` 用来匹配对话与 Orca 可定位的终端。
- `workspace:write` 只在点 ↗ 时切换工作区或聚焦对应终端。对于结构化对话，面板显示要找的对话名，方便在目标工作区找到它。

后台只读本机 Orca 数据库和当前工作流状态。插件全程在本地运行，关闭面板即停止刷新。

## 本地检查

```sh
node --test
orca plugin validate .
orca plugin check .
node preview.mjs --fixture test/fixtures/flow.json --theme light
```
