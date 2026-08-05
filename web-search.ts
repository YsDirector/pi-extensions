/**
 * pi-web-search 扩展
 *
 * 为 DeepSeek Responses API (deepseek-v4-flash) 注入服务端内置的 `web_search`
 * 工具。DeepSeek 的 Responses API 支持 `tools: [{ type: "web_search" }]`（服务端
 * 执行搜索，模型输出 `web_search_call` item 后继续生成基于搜索结果的回答）。
 *
 * 实现原理：
 *   pi 的 SDK 提供 `before_provider_request` 扩展事件：在请求 payload 发给
 *   provider 之前触发，handler 可以返回修改后的 payload。我们借此把
 *   `{ type: "web_search" }` 追加进 `payload.tools`。
 *
 * 与 bing-cn-search 技能互斥（双通道）：
 *   1. frontmatter 通道：开启时向 bing-cn-search/SKILL.md 写入
 *      `disable-model-invocation: true`（与 pi-web 的 PATCH /api/skills 一致），
 *      pi-web 技能面板会显示为禁用；关闭时移除该字段恢复。
 *   2. 提示词通道：`before_agent_start` 事件每轮触发，且 `event.systemPrompt`
 *      传的是基础版系统提示词（含全部技能块）。当 web_search 开启且当前模型
 *      是 deepseek 时，从系统提示词中剔除 bing-search 的 `<skill>` 块（模型
 *      感知不到该技能，不会自动触发 bing-cn-search，省下提示词上下文）；
 *      同时追加一段 web_search 使用引导，提示模型优先使用原生 search /
 *      open_page / find_in_page 工具（服务端 web_search），而不是用 bash/curl
 *      抓网页或直接采用 wiki 历史快照（实测仅注入不保证模型会主动调用，
 *      需在提示词中显式引导）。返回 undefined 时系统自动恢复基础版提示词。
 *   - 模型感知：`model_select` 事件监听模型切换，切到非 deepseek 模型
 *     （web_search 注入不生效）时自动恢复 bing-cn-search（用户仍需它搜索）。
 *
 * 开关方式（随时可切换，无需重启）：
 *   - `/websearch`          查看当前状态
 *   - `/websearch on`       开启 web_search（模型自主决定是否搜索）
 *   - `/websearch force`    开启并强制每次请求都执行搜索
 *   - `/websearch off`      关闭（默认）
 *
 * 状态持久化：~/.pi/agent/websearch-state.json（跨会话、跨重启保留）。
 *
 * 安全性：
 *   - 只对 api === "openai-responses" 的请求生效（DeepSeek Responses API）
 *   - 只修改请求 payload，不读取/不透传任何凭据
 *   - handler 异常不影响主请求（捕获后静默跳过注入）
 *
 * @packageDocumentation
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

const STATE_FILE = join(process.env.HOME ?? "", ".pi", "agent", "websearch-state.json");
const WEB_SEARCH_TOOL = { type: "web_search" } as const;

// bing-cn-search 技能 SKILL.md（互斥目标）。实际文件在 @evensix66 目录，
// ~/.agents/skills/bing-cn-search 是指向它的符号链接。
const BING_SKILL_FILE = join(
	process.env.HOME ?? "",
	".agents",
	"skills",
	"@evensix66",
	"bing-cn-search",
	"SKILL.md"
);
const BING_SKILL_LEGACY_FILE = join(process.env.HOME ?? "", ".agents", "skills", "bing-cn-search", "SKILL.md");
const DISABLE_KEY = "disable-model-invocation";

interface WebSearchState {
	enabled: boolean;
	force: boolean;
}

// ---------------------------------------------------------------------------
// 状态读写（简单 JSON 文件持久化）
// ---------------------------------------------------------------------------

function defaultState(): WebSearchState {
	return { enabled: false, force: false };
}

function loadState(): WebSearchState {
	try {
		if (existsSync(STATE_FILE)) {
			const raw = JSON.parse(readFileSync(STATE_FILE, "utf-8"));
			return {
				enabled: raw.enabled === true,
				force: raw.force === true,
			};
		}
	} catch {
		// 文件损坏等：回落默认值
	}
	return defaultState();
}

function saveState(state: WebSearchState): void {
	try {
		mkdirSync(join(process.env.HOME ?? "", ".pi", "agent"), { recursive: true });
		writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf-8");
	} catch {
		// 写入失败不致命：本次会话内仍生效，仅无法持久化
	}
}

// ---------------------------------------------------------------------------
// bing-cn-search 技能 frontmatter 控制（与 pi-web 的 PATCH /api/skills 行为一致）
// ---------------------------------------------------------------------------

/** 解析出技能文件的真实路径（优先 @evensix66 目录，回退符号链接目录） */
function resolveBingSkillFile(): string | null {
	for (const p of [BING_SKILL_FILE, BING_SKILL_LEGACY_FILE]) {
		if (existsSync(p)) return p;
	}
	return null;
}

/**
 * 设置/移除 SKILL.md frontmatter 中的 disable-model-invocation 字段。
 * 复刻 pi-web 前端 PATCH /api/skills 的写盘逻辑：
 *   - 加字段：在开头 `---\n` 之后插入 `disable-model-invocation: true\n`
 *   - 移字段：用行首正则删除该行
 */
function setSkillDisableModelInvocation(disabled: boolean): boolean {
	const file = resolveBingSkillFile();
	if (!file) return false;
	try {
		let content = readFileSync(file, "utf-8");
		const hasDisable = new RegExp(`^${DISABLE_KEY}\\s*:`, "m").test(content);
		if (disabled && !hasDisable) {
			const withField = content.replace(/^---\r?\n/, `---\n${DISABLE_KEY}: true\n`);
			content = withField === content ? `---\n${DISABLE_KEY}: true\n---\n${content}` : withField;
			writeFileSync(file, content, "utf-8");
			return true;
		}
		if (!disabled && hasDisable) {
			content = content.replace(new RegExp(`^${DISABLE_KEY}\\s*:.*\\r?\\n`, "m"), "");
			writeFileSync(file, content, "utf-8");
			return true;
		}
		return false; // 状态已一致，无需写盘
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------
// 互斥：从系统提示词中剔除指定技能的 <skill> 块
// ---------------------------------------------------------------------------

/**
 * 从系统提示词中剔除包含指定技能名（或路径）的 <skill>...</skill> 块。
 * 系统提示词中的技能块格式（见 skills.js formatSkillsForPrompt）：
 *
 *   <available_skills>
 *     <skill>
 *       <name>bing-search</name>
 *       <description>...</description>
 *       <location>/path/to/SKILL.md</location>
 *     </skill>
 *   </available_skills>
 */
function stripSkillFromPrompt(systemPrompt: string, skillNames: string[]): string {
	const blockRe = /<skill>[\s\S]*?<\/skill>/g;
	return systemPrompt.replace(blockRe, (block) => {
		// 块内包含任一目标技能名（<name> 或 <location> 命中）则整块剔除
		if (skillNames.some((name) => block.includes(`<name>${name}</name>`) || block.includes(name))) {
			return "";
		}
		return block;
	});
}

/** 当前模型是否为 deepseek（web_search 注入实际生效的模型） */
function isDeepseekModel(modelId: string | undefined): boolean {
	return (modelId ?? "").toLowerCase().includes("deepseek");
}

// ---------------------------------------------------------------------------
// 扩展入口
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	let state = loadState();

	/**
	 * 统一同步函数：按「state.enabled && 当前模型是 deepseek」同步 bing-cn-search
	 * 的 frontmatter。返回 true 表示 frontmatter 实际发生了写盘变更。
	 */
	function syncFrontmatter(modelId: string | undefined): boolean {
		const shouldDisable = state.enabled && isDeepseekModel(modelId);
		return setSkillDisableModelInvocation(shouldDisable);
	}

	// 启动同步：进程启动/reload 时对齐 frontmatter 与 state，消除漂移。
	// 背景：/websearch on 在非 deepseek 模型下只写 state 不写 disable（bing-cn 需保留），
	// 之后若切回 deepseek 或进程重启，模型感知的 model_select 不触发，frontmatter 就漂移。
	// 注意：session_start 触发时技能缓存已按旧 frontmatter 加载，此处同步只能修正
	// UI 面板（pi-web 动态读文件）与后续启动；提示词通道由 before_agent_start 兜底。
	pi.on("session_start", (event, ctx) => {
		try {
			// 启动早期 ctx.model 可能未就绪，回退到环境变量 PI_MODEL
			const modelId = ctx?.model?.id ?? process.env.PI_MODEL;
			const changed = syncFrontmatter(modelId);
			// 恢复 bing-cn（state=off 或非 deepseek 模型）但进程技能缓存已在启动时
			// 按旧 frontmatter 加载（disable 期间不含 bing-search）——提示用户 /reload
			if (changed && !(state.enabled && isDeepseekModel(modelId))) {
				ctx?.ui?.notify?.("🌐 web_search 已关闭/模型切换：bing-cn-search 已恢复（若技能未出现在提示词中，请 /reload）", "warning");
			}
		} catch {
			// 失败不影响主流程
		}
	});

	// 模型感知联动：切换模型时自动同步 bing-cn-search 的 frontmatter
	// （deepseek + websearch on → 禁用 bing-cn；其它模型 → 恢复 bing-cn）
	pi.on("model_select", (event) => {
		try {
			// 新模型是 deepseek 且 websearch 开启 → 保持禁用 bing-cn；
			// 新模型非 deepseek → 立即恢复 bing-cn（用户仍需它搜索）
			syncFrontmatter(event?.model?.id);
		} catch {
			// 失败不影响主流程
		}
	});

	// web_search 使用引导：追加到系统提示词，提示模型优先使用原生 web_search 工具
	// （服务端自动执行搜索，返回精炼结果），而不是用 bash/curl 抓网页或直接采用 wiki 历史快照。
	// 实测：仅注入工具不保证模型会主动调用（深圳南山测试中模型偏好 curl）；
	// 而在提示词中明确引导后（此前会话“只用原生 web_search 工具”实验）模型会调用。
	// 成本依据：同一任务 web_search 方案累计 token ≈ 8.7k，curl 方案 ≈ 22k（约 2.5 倍差距），
	// 故 curl/bash 抓取仅作为 web_search 不可用时的降级方案。
	const WEB_SEARCH_GUIDE =
		"\n\n[web_search 使用说明] 当前会话已启用 DeepSeek 原生 web_search（服务端自动联网搜索）。" +
		"当需要查询实时或时效性信息（如天气、新闻、股价、最新数据等）时，**请优先使用 search / open_page / find_in_page " +
		"工具进行联网搜索**（无需手工拼 URL 或抓网页）：服务端直接返回精炼结果，token 消耗远低于 curl/bash 抓取" +
		"（实测同一任务约省 60%）。**bash/curl 抓取网页只是 web_search 不可用时的降级方案**；" +
		"即使 wiki 中记录了具体站点的 curl 抓取方法，也请先尝试用 search 工具获取，curl 仅在 search 无法满足时使用。" +
		"不要直接采用本地 wiki 中的历史快照（可能已过期）。";

	// 互斥 + 引导：web_search 开启且当前模型为 deepseek 时：
	//   1) 从系统提示词剔除 bing-cn-search 技能块（互斥）
	//   2) 追加 web_search 使用引导，提高原生搜索的优先级
	pi.on("before_agent_start", (event, ctx) => {
		try {
			if (!state.enabled) return; // off：返回 undefined，系统自动恢复基础提示词（bing-search 保留）

			// 模型感知：只有 deepseek（web_search 注入实际生效的模型）才处理；
			// 其它模型即使忘记 off，bing-cn-search 也保留（用户仍需要它搜索）
			if (!isDeepseekModel(ctx?.model?.id)) return;

			const prompt = event.systemPrompt;
			if (!prompt) return;

			let modified = prompt;
			// 1) 剔除 bing-search 技能块（若存在）
			if (prompt.includes("bing-search")) {
				modified = stripSkillFromPrompt(modified, ["bing-search"]);
			}
			// 2) 追加 web_search 引导（避免重复追加）
			if (!modified.includes("[web_search 使用说明]")) {
				modified = modified + WEB_SEARCH_GUIDE;
			}

			if (modified === prompt) return; // 无变化不返回，避免多余覆盖
			return { systemPrompt: modified };
		} catch {
			// 处理失败不影响主流程
			return;
		}
	});

	// 在请求发给 provider 前注入 web_search 工具
	pi.on("before_provider_request", (event) => {
		try {
			const payload = event.payload as Record<string, unknown> | undefined;
			if (!payload || typeof payload !== "object") return;

			// 只处理 OpenAI Responses API 请求（DeepSeek Responses API 走此通道）
			const model = typeof payload.model === "string" ? payload.model : "";
			if (!model) return;

			// 通过 api 特征识别：Responses API 的 payload 一定有 input 数组
			if (!Array.isArray(payload.input)) return;

			if (!state.enabled) return;

			// 追加 web_search 工具（避免重复注入）
			const tools = Array.isArray(payload.tools) ? payload.tools : [];
			if (!tools.some((t) => (t as { type?: string })?.type === "web_search")) {
				tools.push({ ...WEB_SEARCH_TOOL });
			}
			payload.tools = tools;

			// force 模式：强制执行联网搜索
			if (state.force) {
				payload.tool_choice = { type: "web_search" };
			} else {
				// auto 模式：不指定 tool_choice，让模型自主决定是否搜索
				delete payload.tool_choice;
			}

			return payload;
		} catch {
			// 注入失败不影响主请求
			return;
		}
	});

	// 命令：/websearch [on|off|force]
	pi.registerCommand("websearch", {
		description: "开关 DeepSeek 原生 web_search 工具：/websearch on | force | off | status",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			// 命令也模型感知：当前是 deepseek 才互斥禁用 bing-cn；
			// 非 deepseek 时只改状态（web_search 注入对其它模型无效，bing-cn 必须保留）
			const currentIsDeepseek = isDeepseekModel(ctx?.model?.id);
			if (arg === "on") {
				state = { enabled: true, force: false };
				saveState(state);
				if (currentIsDeepseek) {
					// 互斥：禁用 bing-cn-search（UI 技能面板显示禁用，提示词中不再出现）
					syncFrontmatter(ctx?.model?.id);
					ctx.ui.notify("🌐 web_search 已开启；bing-cn-search 技能已互斥禁用（pi-web 技能面板与提示词同步生效）");
				} else {
					ctx.ui.notify("🌐 web_search 已开启（当前非 deepseek 模型，bing-cn-search 保持可用；切回 deepseek 时自动互斥）");
				}
			} else if (arg === "force") {
				state = { enabled: true, force: true };
				saveState(state);
				if (currentIsDeepseek) {
					syncFrontmatter(ctx?.model?.id);
					ctx.ui.notify("🌐 web_search 已开启（强制搜索）；bing-cn-search 技能已互斥禁用");
				} else {
					ctx.ui.notify("🌐 web_search 已开启（强制搜索）；当前非 deepseek 模型，bing-cn-search 保持可用");
				}
			} else if (arg === "off") {
				state = { enabled: false, force: false };
				saveState(state);
				// 恢复 bing-cn-search（无论模型）
				syncFrontmatter(ctx?.model?.id);
				ctx.ui.notify("🌐 web_search 已关闭；bing-cn-search 技能已恢复");
			} else {
				// status / 无参数
				const mode = state.enabled ? (state.force ? "force（强制搜索）" : "on（自主搜索）") : "off";
				ctx.ui.notify(`🌐 web_search 当前状态：${mode}`);
			}
		},
	});
}
