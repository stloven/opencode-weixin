# 发布流程

固定发布流程。每次发版按顺序执行，任何一步失败都先修复再继续，不要跳过。

发布账号：`stloven` / `stloven@163.com`。

## 1. 确认版本

- 功能新增或行为变更：minor（例如 `0.2.0` → `0.3.0`）
- 仅修复：patch
- 0.x 阶段的不兼容调整按 minor 处理
- 更新版本号并同步所有引用：

```bash
npm version <x.y.z> --no-git-tag-version
```

`npm version` 会更新 `package.json` 和 `package-lock.json`，还需要手动同步：

- `src/config.ts` 的 `PLUGIN_VERSION`
- `README.md` 配置表中 `botAgent` 的默认值
- `CHANGELOG.md` 新增对应版本段落（新增 / 变更 / 修复 / 测试）

## 2. 敏感信息检查（必须，人工）

按本机 `AGENTS.md` 中的“敏感信息检查”清单执行。`AGENTS.md` 已加入 `.gitignore`，
只保存在本地，不提交、不推送、不打包。

检查范围：

- 所有会被 Git 跟踪或打包的文本文件，以及文件名
- Git 提交作者
- Git 远程地址

拦截内容：

- 公司、关联公司及其英文名称/缩写
- 除发布账号之外的邮箱
- 除发布账号之外的用户名：家目录路径、GitHub/Gitee 账号、Git 作者/远程

要求：

- 邮箱只允许发布账号，以及测试假域名（`im.wechat`、`im.bot`、`example.com`、`example.test`）
- 用户名、路径、Git 账号只允许发布账号
- 确认 `AGENTS.md` 未被跟踪：`git check-ignore AGENTS.md` 应输出 `AGENTS.md`
- 命中后按文件:行号清理，不要用 `--no-verify` 绕过

`npm publish` 的 `prepublishOnly` 只自动执行类型检查和测试，不会替你做敏感信息检查。

## 3. 质量校验

```bash
npm run typecheck
npm test
```

也可以一次执行：

```bash
npm run release:verify
```

要求全部通过，不能带失败用例发布。

## 4. 打包检查

```bash
npm pack --dry-run
```

确认：

- 版本号正确
- 包含 `src/`、`docs/`、`README.md`、`CHANGELOG.md`、`SECURITY.md`、`LICENSE`
- 新增模块（如 `src/tools.ts`）已包含
- 不包含 `test/`、`AGENTS.md`、`RELEASE.md`、状态文件、凭据、日志或媒体文件

需要更直观地检查时，可以实际打包后解压抽查：

```bash
npm pack
tar -tzf stloven-opencode-weixin-<x.y.z>.tgz
rm stloven-opencode-weixin-<x.y.z>.tgz
```

## 5. 提交与打标签

```bash
git add -A
git commit -m "准备 v<x.y.z> 发布：<一句话摘要>"
git tag -a v<x.y.z> -m "v<x.y.z>"
git check-ignore AGENTS.md
git status
git log --oneline -3
```

要求工作区干净、`AGENTS.md` 未被跟踪，标签指向本次发布提交。

## 6. 发布

```bash
npm publish
```

- 确认 npm 登录的是发布账号：`npm whoami`
- 如启用 2FA，按提示输入验证码
- 发布失败时先看 `prepublishOnly` 的类型检查/测试输出，不要直接重复重试

## 7. 推送与验证

```bash
git push origin master
git push origin v<x.y.z>
npm view @stloven/opencode-weixin version
```

可选：在临时目录安装刚发布的版本，确认能正常加载：

```bash
mkdir -p /tmp/opencode-weixin-check && cd /tmp/opencode-weixin-check
npm init -y
npm install @stloven/opencode-weixin@<x.y.z>
```

## 8. 发布后

- 在 GitHub/Gitee 创建 release，附 `CHANGELOG.md` 摘要
- 发现严重问题时优先 `npm deprecate` 并发布修复版本，不要直接删除已发布版本
