# 安全说明

这个插件会在本机保存微信 bot 凭据、context token 和消息缓存。请把它们当作敏感数据对待。

## 不要提交的内容

- `~/.local/state/opencode/wechat-clawbot/`（默认状态目录）：`sdk/`、`binding.json`、`sessions.json`、`processed.json`、`plugin.log`、`media/`
- 本机 `opencode.json`（已在 `.gitignore` 中忽略）
- 任何二维码截图、微信账号 id、context token、bot token

## 报告漏洞

请不要公开提交包含凭据或可利用细节的 issue，直接邮件联系：

`stloven@163.com`

请描述影响范围、复现步骤和受影响版本。确认后会尽快修复并在发布说明中致谢（如你愿意）。
