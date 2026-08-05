# pi extensions

个人 pi 编码代理的扩展集合，位于 `~/.pi/agent/extensions/`，由 pi 在每次创建会话时自动加载（`resourceLoader.reload()` → `clearExtensionCache()`，改完新会话即生效）。

## 扩展清单

| 文件 | 工具 / 功能 |
|---|---|
| `ask-question.ts` | `ask_question` — 向用户提问（单问题 + `__piDeckBatchAsk__` 批量 Tab 问卷）。兼容含 envelope 支持的客户端（pi-web、pi-deck）；缺 options 的 select 自动降级为文本输入 |
| `sudo-run.ts` | `sudo_run` — 审批 + 密码输入 + RPC 模态执行 root 命令 |
| `plan-mode.ts` | 计划模式 / 输出选择阶段 |
| `todo.ts` | 待办列表（`todo` 工具） |
| `web-search.ts` | DeepSeek 原生 web_search 工具注入 |
| `nul-redirect-fix.ts` | 其他运行时修复 |

## 维护

```bash
cd ~/.pi/agent/extensions
git add -A && git commit -m "..." && git push
```

> 注意：本仓库是**公开**的。扩展代码里不含真实密钥/密码（已扫描确认）；添加新扩展时请勿提交任何 API key 或私密信息。
