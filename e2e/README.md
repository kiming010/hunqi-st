# 在真的 ST 里实测

起一个真的 SillyTavern，用浏览器点真的按钮，把"存档 → 删掉角色 → 唤醒"走一遍，再去服务端的文件里核对。
最近一次的结果在 [`报告.md`](报告.md)。

只给开发用。ST 装插件时不用管这个文件夹，插件本身没有任何依赖。
`node --test` 不会跑到这里，要跑就用下面的命令。

## 准备

1. Node 20 以上（我用的 22）
2. 一份装好依赖的 ST，**放在这个仓库外面**：

   ```bash
   git clone --depth 1 -b 1.19.1 https://github.com/SillyTavern/SillyTavern
   ```
   ```bash
   cd SillyTavern && npm ci --omit=dev
   ```
3. Playwright 和它的 Chromium，**也装在这个仓库外面**，用 `PLAYWRIGHT_DIR` 指到那个 `playwright` 文件夹（能直接 `require('playwright')` 的话不用指）
4. 文件夹路线的用例还要 Linux 上的 `Xvfb`、`xdotool`、ImageMagick。没有就自动跳过，最后会写明跳过了哪些

不需要任何密钥。模型是 `fake-model.mjs` 起的假接口。

## 跑

全跑（4 核机器大约三四分钟）：

```bash
ST_DIR=/某处/SillyTavern node e2e/run.mjs
```

只跑名字里带这些字的：

```bash
ST_DIR=/某处/SillyTavern node e2e/run.mjs 主路线 长聊天
```

有没过的，退出码是 1。

| 环境变量 | 干什么 | 默认 |
|---|---|---|
| `ST_DIR` | ST 在哪，必填 | |
| `WORK_DIR` | 临时数据和截图放哪。**里面的 `case-数字` 文件夹会被清掉** | 系统临时文件夹 |
| `JOBS` | 同时跑几个用例 | 3 |
| `PLUGIN_DIR` | 换一个版本的插件来试，比如旧版本的 `git worktree`，用来做前后对比 | 这个仓库 |
| `PLAYWRIGHT_DIR` | `playwright` 装在哪 | |
| `INSTALL_BRANCH` | "从 GitHub 安装"那个用例装哪个分支 | 仓库的默认分支 |

## 它怎么做的

- 每个用例都是全新的 ST 数据、全新的浏览器，互不影响。不碰你平时用的 ST 数据
- 一个用例最多 90 秒。中途断了会截图，放在 `WORK_DIR/case-数字/broken-*.png`
- 主路线用这台机器自己的局域网地址打开（`http://`，不是 localhost），浏览器会当成不安全的页面。ST 的白名单里只加了这台机器自己，外面的机器连不进来
- 文件夹路线开的是有界面的浏览器，跑在虚拟屏幕里。"选择文件夹"的系统窗口、"允许编辑文件吗"的提示都是真的，用 `xdotool` 点
- 角色和聊天全是编的

## 文件

- `run.mjs`：入口
- `cases.mjs`：用例和验收
- `ui.mjs`：在 ST 界面上怎么点
- `st.mjs`：起临时的 ST，把插件复制进去
- `screen.mjs`：虚拟屏幕、系统窗口
- `fake-model.mjs`：假模型，能指定下一次怎么出错
