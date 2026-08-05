/**
 * PiDeck Sudo Run Extension（桌面端兼容版）
 *
 * 注册 sudo_run 工具：以 root 执行 shell 命令，但必须先在桌面端 UI 获得用户
 * 显式审批与（必要时）密码。解决 pi 无 TTY 环境下 `sudo` 无法交互输密码的问题。
 *
 * 流程（全部走 RPC 对话框协议 select/input，桌面端原生支持，不依赖 TUI custom()）：
 *   1. 审批：弹 select 展示「AI 意图 + 完整命令」，用户选「✅ 允许执行 / 🚫 拒绝」；
 *      60 秒无操作自动拒绝（dead-man's switch）。
 *   2. 密码（仅当 `sudo -n true` 无有效 PAM ticket 时）：弹 input 输入 sudo 密码，
 *      最多 3 次尝试，每次 60 秒无输入自动取消；密码经 stdin 管道传给 `sudo -S -v`
 *      校验并刷新 PAM ticket。
 *   3. 执行：`sudo -S -- sh -c <command>`，空密码，依赖第 2 步刷新的 ticket。
 *
 * 安全设计（密码只进 sudo、不进日志）：
 *   - 密码只存在于本扩展进程内存，经 stdin 管道传给 sudo，绝不写盘；
 *   - 密码绝不进入工具参数、工具结果 content/details —— 不会落入会话日志；
 *   - stderr 中 `[sudo] password for...` 提示行被过滤；
 *   - 每次执行都要求显式审批；超时自动拒绝；无 UI（headless）模式直接报错；
 *   - 输出截断 50KB / 2000 行。
 *
 * 已知限制（RPC 协议所限，与 pix-sudo 的 TUI 遮罩 overlay 不同）：
 *   - 密码输入框无法遮罩（RPC input 协议无 secret 字段），输入时明文显示；
 *     但内容只经本机回环传到桌面端，不经过 LLM、不落日志，风险是旁窥。
 *
 * @packageDocumentation
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn } from "node:child_process";

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

const MAX_OUTPUT_BYTES = 50 * 1024;
const MAX_OUTPUT_LINES = 2000;
const APPROVAL_TIMEOUT_MS = 60_000;
const PASSWORD_TIMEOUT_MS = 60_000;
const MAX_PASSWORD_ATTEMPTS = 3;

const LABEL_ALLOW = "✅ 允许执行";
const LABEL_DENY = "🚫 拒绝";

// ---------------------------------------------------------------------------
// sudo 进程辅助（纯函数，便于测试）
// ---------------------------------------------------------------------------

interface SudoResult {
	stdout: string;
	stderr: string;
	code: number;
}

/** 过滤 sudo 写到 stderr 的密码提示行（含本地化文案，如 "[sudo] ysdirector 的密码："） */
function filterSudoPrompt(raw: string): string {
	return raw
		.split("\n")
		.filter((l) => !/^\[sudo\]/.test(l))
		.join("\n");
}

/** 认证失败检测：exit≠0 且 stderr 出现失败文案（兼容中英文） */
function detectAuthFailure(code: number, stderr: string): boolean {
	if (code === 0) return false;
	const lower = stderr.toLowerCase();
	return (
		// 英文
		lower.includes("incorrect password") ||
		lower.includes("authentication failure") ||
		lower.includes("sorry,") ||
		stderr.includes("3 incorrect password attempts") ||
		// 中文（sudo 本地化输出）
		lower.includes("对不起") ||
		lower.includes("重试") ||
		lower.includes("密码错误") ||
		lower.includes("未提供密码") ||
		lower.includes("密码失败")
	);
}

/** 执行 sudo，密码经 stdin 管道传入；信号中止时 SIGTERM 杀掉子进程 */
function spawnSudo(args: string[], password: string, signal?: AbortSignal): Promise<SudoResult> {
	return new Promise((resolve, reject) => {
		const proc = spawn("sudo", args, { stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		proc.stdout.on("data", (c: Buffer) => {
			stdout += c.toString();
		});
		proc.stderr.on("data", (c: Buffer) => {
			const filtered = filterSudoPrompt(c.toString());
			if (filtered) stderr += filtered;
		});
		proc.on("error", reject);
		proc.on("close", (code) => {
			resolve({ stdout, stderr, code: code ?? 1 });
		});
		proc.stdin.write(`${password}\n`);
		proc.stdin.end();
		if (signal) {
			signal.addEventListener(
				"abort",
				() => {
					proc.kill("SIGTERM");
					reject(new Error("Cancelled"));
				},
				{ once: true },
			);
		}
	});
}

/** 是否有有效 sudo PAM ticket：`sudo -n true` 退出码 0 表示有 */
function hasValidTicket(): Promise<boolean> {
	return new Promise((resolve) => {
		const proc = spawn("sudo", ["-n", "true"], { stdio: ["ignore", "ignore", "ignore"] });
		proc.on("error", () => resolve(false));
		proc.on("close", (code) => resolve(code === 0));
	});
}

/** 输出截断：50KB / 2000 行 */
function truncateOutput(text: string): { text: string; truncated: boolean } {
	const lines = text.split("\n");
	const byteLen = Buffer.byteLength(text, "utf8");
	if (lines.length <= MAX_OUTPUT_LINES && byteLen <= MAX_OUTPUT_BYTES) {
		return { text, truncated: false };
	}
	const kept = lines.slice(0, MAX_OUTPUT_LINES);
	let result = kept.join("\n");
	if (Buffer.byteLength(result, "utf8") > MAX_OUTPUT_BYTES) {
		result = Buffer.from(result, "utf8").slice(0, MAX_OUTPUT_BYTES).toString("utf8");
	}
	return { text: result, truncated: true };
}

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "sudo_run",
		label: "Run as root (approved)",
		description: [
			"Execute a shell command with root (sudo) privileges after the user approves it in the desktop UI.",
			"The command is NEVER executed without explicit per-call approval; if no valid sudo session exists,",
			"the user is also prompted to enter their sudo password (validated via `sudo -S -v`, refreshed PAM ticket).",
			"Password input is handled by the desktop dialog and piped directly to sudo stdin — it is NEVER passed",
			"to the agent, never written to disk, and never stored in logs or tool results.",
			"Use only when the task genuinely requires elevated permissions (e.g. writing to /etc, system services, system-wide installs).",
			"You MUST provide a clear `reason` explaining why root is needed — it is shown to the user for review.",
			"Never put passwords in this tool's arguments.",
		].join(" "),
		promptSnippet:
			"Execute a shell command as root after the user approves the command and (if needed) enters their sudo password in the desktop UI",
		promptGuidelines: [
			"Use sudo_run ONLY when root privileges are strictly required — prefer plain bash for everything else.",
			"Always set `reason` to a short plain-English sentence explaining why root is needed (e.g. \"Installing ripgrep system-wide to /usr/bin\").",
			"NEVER include passwords, API keys, or secrets in any tool argument, including sudo_run — passwords are entered by the user in the UI and handled by the extension itself.",
		],

		parameters: Type.Object({
			command: Type.String({
				description: "Shell command to run as root (passed to `sh -c`).",
			}),
			reason: Type.Optional(
				Type.String({
					description:
						"Short plain-English explanation of why root is needed. Shown to the user so they can make an informed decision.",
				}),
			),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const command = String(params?.command ?? "").trim();
			const reason = params?.reason as string | undefined;

			// 无 UI（headless / print / json 模式）：直接拒绝，绝不执行
			if (!ctx.hasUI) {
				return {
					content: [
						{
							type: "text" as const,
							text: "sudo_run 需要交互式会话（当前环境无 UI），已拒绝执行。",
						},
					],
					details: { command, outcome: "error", errorKind: "no-ui" },
					isError: true,
				};
			}

			if (!command) {
				return {
					content: [{ type: "text" as const, text: "sudo_run 未执行：command 为空。" }],
					details: { command, outcome: "error", errorKind: "no-result" },
					isError: true,
				};
			}

			// ── 阶段 1：审批 ──────────────────────────────────────────────────
			const cached = await hasValidTicket();
			const intent = reason?.trim() ? reason.trim() : "(AI 未提供原因)";
			const title = [
				"🔐 ROOT COMMAND REQUEST",
				`Intent: ${intent}`,
				`Command: ${command}`,
				cached
					? "(sudo 会话有效 — 只需批准，无需密码)"
					: "(需要输入 sudo 密码)",
				"60 秒无操作将自动拒绝：",
			].join("\n");

			let approved = false;
			try {
				const choice = await ctx.ui.select(title, [LABEL_ALLOW, LABEL_DENY], {
					timeout: APPROVAL_TIMEOUT_MS,
				});
				// 桌面端回传选中文案；取消/超时返回 null/undefined → 视为拒绝
				approved = choice === LABEL_ALLOW;
			} catch {
				approved = false;
			}

			if (!approved) {
				ctx.ui.notify("🔐 sudo 请求未获批准（拒绝或超时）", "warning");
				return {
					content: [
						{
							type: "text" as const,
							text: "已取消：sudo 请求未获批准（用户拒绝或 60 秒超时自动拒绝）。",
						},
					],
					details: { command, outcome: "denied" },
				};
			}

			// ── 阶段 2：密码（仅当无有效 PAM ticket）───────────────────────────
			if (!cached) {
				let validated = false;
				for (let attempt = 1; attempt <= MAX_PASSWORD_ATTEMPTS; attempt++) {
					const hint =
						attempt === 1 ? "" : `（第 ${attempt} 次尝试，最多 ${MAX_PASSWORD_ATTEMPTS} 次）`;
					let pw: string | undefined;
					try {
						pw = await ctx.ui.input(
							`输入 sudo 密码${hint}（60 秒无输入自动取消）`,
							"",
							// secret: true → 渲染为密码框（依赖本地补丁 pi-web-secret-input）
							{ timeout: PASSWORD_TIMEOUT_MS, secret: true } as { timeout?: number; secret?: boolean },
						);
					} catch {
						pw = undefined;
					}

					if (!pw?.trim()) {
						ctx.ui.notify("🔐 sudo 已取消：未输入密码", "warning");
						return {
							content: [
								{
									type: "text" as const,
									text: "已取消：未输入 sudo 密码。",
								},
							],
							details: {
								command,
								outcome: "cancelled",
								cancellationKind: "missing-password",
							},
						};
					}

					// 记录本次输入的哈希与长度（临时诊断用，已移除）

					try {
						const validation = await spawnSudo(["-S", "-v"], pw, signal);
						if (detectAuthFailure(validation.code, validation.stderr)) {
							ctx.ui.notify(`🔐 sudo 密码错误（第 ${attempt} 次）`, "error");
							continue;
						}
						if (validation.code !== 0) {
							return {
								content: [
									{
										type: "text" as const,
										text: `sudo 密码校验失败: ${validation.stderr || "未知错误"}`,
									},
								],
								details: { command, outcome: "error", errorKind: "authentication" },
								isError: true,
							};
						}
						validated = true;
						break;
					} catch (err) {
						const msg = err instanceof Error ? err.message : String(err);
						const aborted = signal?.aborted === true;
						return {
							content: [
								{
									type: "text" as const,
									text: aborted
										? "sudo_run 已中止。"
										: `sudo 密码校验异常: ${msg}`,
								},
							],
							details: {
								command,
								outcome: aborted ? "cancelled" : "error",
								cancellationKind: aborted ? "aborted" : undefined,
								errorKind: aborted ? undefined : "authentication",
							},
							isError: !aborted,
						};
					}
				}

				if (!validated) {
					ctx.ui.notify(`🔐 sudo 认证失败：${MAX_PASSWORD_ATTEMPTS} 次尝试均错误`, "error");
					return {
						content: [
							{
								type: "text" as const,
								text:
									`sudo 认证失败：${MAX_PASSWORD_ATTEMPTS} 次密码均错误。` +
									"\n提示：如果密码确认无误，可能是 pam_faillock 临时锁定了账户" +
									"（连续失败默认 3 次锁 10 分钟），可运行 `faillock --user $(whoami)` 查看，或用正确密码在终端认证一次解锁。",
							},
						],
						details: {
							command,
							outcome: "error",
							errorKind: "authentication",
						},
						isError: true,
					};
				}
			}

			// ── 阶段 3：执行（空密码，依赖 -v 刷新的 PAM ticket）───────────────
			ctx.ui.notify("🔐 已批准，正在以 root 执行…", "info");
			let result: SudoResult;
			try {
				result = await spawnSudo(["-S", "--", "sh", "-c", command], "", signal);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				const aborted = signal?.aborted === true;
				return {
					content: [
						{
							type: "text" as const,
							text: aborted ? "sudo_run 已中止。" : `sudo_run 执行失败: ${msg}`,
						},
					],
					details: {
						command,
						outcome: aborted ? "cancelled" : "error",
						cancellationKind: aborted ? "aborted" : undefined,
						errorKind: aborted ? undefined : "execution",
					},
					isError: !aborted,
				};
			}

			if (detectAuthFailure(result.code, result.stderr)) {
				return {
					content: [
						{
							type: "text" as const,
							text: "sudo 执行时认证失败（PAM ticket 失效？请重试）。",
						},
					],
					details: {
						command,
						outcome: "error",
						errorKind: "authentication",
						exitCode: result.code,
					},
					isError: true,
				};
			}

			// ── 输出整理：合并、截断、绝不包含密码 ───────────────────────────
			const combined = [result.stdout, result.stderr].filter(Boolean).join("\n") || "(no output)";
			const { text: truncatedText, truncated } = truncateOutput(combined);
			const suffix = truncated
				? `\n\n[输出已截断至 ${MAX_OUTPUT_LINES} 行 / ${MAX_OUTPUT_BYTES / 1024}KB]`
				: "";
			const lineCount = combined.split("\n").filter((l) => l.trim()).length;

			return {
				content: [
					{
						type: "text" as const,
						text: `Exit code: ${result.code}\n\n${truncatedText}${suffix}`,
					},
				],
				details: {
					command,
					reason: reason?.trim() || undefined,
					outcome: result.code === 0 ? "success" : "error",
					exitCode: result.code,
					lineCount,
					truncated,
					...(result.code === 0 ? {} : { errorKind: "exit-code" as const }),
				},
				isError: result.code !== 0,
			};
		},
	});
}
