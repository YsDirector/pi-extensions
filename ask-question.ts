/**
 * Ask Question Extension
 *
 * 注册 ask_question 工具，让 LLM 可以向用户提问并从客户端 UI 获取回答。
 * 这是 pi-deck-ask-question.ts 的替代实现（修复批量问卷在非 pi-deck 客户端
 * （如 pi-web）上把自由文本误判成「取消」的问题）。
 *
 * 交互协议：
 *   - 单问题：走标准 RPC Extension UI（ctx.ui.select/input/editor/confirm），
 *     所有客户端（pi-web / pi-deck）都能原生渲染。
 *   - 批量（questions 数组）：一次 ctx.ui.input 发送 __piDeckBatchAsk__ JSON
 *     envelope；支持 envelope 的客户端（pi-deck、打了补丁的 pi-web）会渲染
 *     Tab 问卷并回传 JSON 字符串 {"answers":[...],"cancelled"?}。
 *
 * 稳健性（本次修复重点）：
 *   1. 如果客户端不支持 envelope（例如未打补丁的 pi-web），用户只能看到普通输入框，
 *      输入的自由文本会以非 JSON 字符串回传。旧实现直接 JSON.parse 失败 → 判定
 *      「用户取消了问卷」，把用户输入静默丢弃。新实现：
 *        - 单问题批量：自由文本按答案处理（select 优先匹配选项 value/label，否则按
 *          自定义输入），不再误报取消；
 *        - 多问题批量：无法把一段文本拆成 N 个答案时，把用户原文透出给 LLM（而不是
 *          只说「取消」），并标记 cancelled 供 LLM 决定下一步。
 *   2. select 若未提供 options（模型漏传/传空），不再直接报错/误报取消，而是降级为
 *      文本输入（对话框始终能弹出，用户可直接打字），并在结果里提示 LLM 补 options。
 *
 * select 选项支持字符串或 {label, value?, description?} 对象；allowOther（默认
 * true）由扩展层在末尾追加「✎ 自行输入...」，选中后走 ctx.ui.input 收集。
 * confirm 不调用 ctx.ui.confirm：RPC 把 cancelled 解析成 false，与「否」无法区分；
 * 改走 select(是/否)，点叉走 value:null，与 select 取消语义一致。
 *
 * @packageDocumentation
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";

// 归一化后的选项：select 专用
interface NormalizedOption {
	label: string;
	value: string;
	description?: string;
	isOther?: boolean;
}

// 归一化后的问题
interface NormalizedQuestion {
	id: string;
	type: "select" | "confirm" | "input" | "editor";
	question: string;
	options?: NormalizedOption[];
	allowOther?: boolean;
	placeholder?: string;
	prefill?: string;
}

// 单个答案
interface Answer {
	id: string;
	type: string;
	value: string | boolean | null;
	label?: string;
	wasCustom?: boolean;
}

// askOne 需要的上下文子集
interface AskCtx {
	hasUI: boolean;
	ui: {
		select: (question: string, options: string[]) => Promise<string>;
		confirm: (question: string, description?: string) => Promise<boolean>;
		input: (question: string, placeholder?: string) => Promise<string>;
		editor: (question: string, prefill?: string) => Promise<string>;
	};
}

/** 批量 envelope 协议标记（与 pi-deck 客户端兼容，pi-web 补丁也识别它） */
export const BATCH_ASK_ENVELOPE_KEY = "__piDeckBatchAsk";

// allowOther 追加项文案；选中后触发 ctx.ui.input 收集自定义答案
const OTHER_LABEL = "✎ 自行输入...";

// ================= Schema =================

const OptionSchema = Type.Union([
	Type.String({ description: "Option label; value defaults to the label itself" }),
	Type.Object({
		label: Type.String({ description: "Display label for the option" }),
		value: Type.Optional(Type.String({ description: "Value returned when selected (defaults to label)" })),
		description: Type.Optional(Type.String({ description: "Optional description shown alongside the label" })),
	}),
]);

const QuestionSchema = Type.Object({
	id: Type.String({ description: "Unique identifier for this question" }),
	type: StringEnum(["select", "confirm", "input", "editor"], { description: "Type of question to ask" }),
	question: Type.String({ description: "The question or prompt to display" }),
	options: Type.Optional(Type.Array(OptionSchema, { description: "Options for select type questions" })),
	allowOther: Type.Optional(
		Type.Boolean({ description: "Allow custom text input for select (default: true)" }),
	),
	placeholder: Type.Optional(Type.String({ description: "Placeholder for input/editor type questions" })),
	prefill: Type.Optional(Type.String({ description: "Prefill for input/editor type questions" })),
});

const AskQuestionParams = Type.Object({
	questions: Type.Optional(
		Type.Array(QuestionSchema, {
			description:
				"Multiple questions to ask in sequence (batch mode). When provided, the single-question fields below are ignored.",
		}),
	),
	review: Type.Optional(
		Type.Boolean({
			description:
				"When true and in batch mode, shows a Submit/review tab of all answers for user confirmation before submitting. Default false.",
		}),
	),
	type: Type.Optional(
		StringEnum(["select", "confirm", "input", "editor"], {
			description: "Type of question (single-question mode; ignored when `questions` is provided)",
		}),
	),
	question: Type.Optional(Type.String({ description: "The question to show (single-question mode)" })),
	options: Type.Optional(Type.Array(OptionSchema, { description: "Options (single select mode)" })),
	allowOther: Type.Optional(
		Type.Boolean({ description: "Allow custom text input for select (single mode, default: true)" }),
	),
	placeholder: Type.Optional(Type.String({ description: "Placeholder (single input/editor mode)" })),
	prefill: Type.Optional(Type.String({ description: "Prefill (single input/editor mode)" })),
});

// ================= 工具函数 =================

function normalizeOptions(options: unknown): NormalizedOption[] {
	if (!Array.isArray(options)) return [];
	return options.map((opt) => {
		if (typeof opt === "string") return { label: opt, value: opt };
		const o = (opt ?? {}) as { label?: string; value?: string; description?: string };
		const label = String(o.label ?? "");
		return { label, value: o.value ?? label, description: o.description };
	});
}

function optionDisplayText(opt: NormalizedOption): string {
	return opt.description ? `${opt.label} — ${opt.description}` : opt.label;
}

function toQuestions(params: Record<string, unknown>): NormalizedQuestion[] {
	const rawQuestions = params.questions;
	if (Array.isArray(rawQuestions) && rawQuestions.length > 0) {
		return rawQuestions.map((q, i) => {
			const r = (q ?? {}) as Record<string, unknown>;
			const type = (r.type as NormalizedQuestion["type"]) ?? "input";
			return {
				id: String(r.id ?? `q${i + 1}`),
				type,
				question: String(r.question ?? ""),
				options: type === "select" ? normalizeOptions(r.options) : undefined,
				allowOther: type === "select" ? r.allowOther !== false : undefined,
				placeholder: r.placeholder as string | undefined,
				prefill: r.prefill as string | undefined,
			};
		});
	}
	const type = (params.type as NormalizedQuestion["type"]) ?? "input";
	return [
		{
			id: "default",
			type,
			question: String(params.question ?? ""),
			options: type === "select" ? normalizeOptions(params.options) : undefined,
			allowOther: type === "select" ? params.allowOther !== false : undefined,
			placeholder: params.placeholder as string | undefined,
			prefill: params.prefill as string | undefined,
		},
	];
}

function singleResult(q: NormalizedQuestion, a: Answer, cancelled: boolean) {
	const answered = !cancelled && a.value !== null && a.value !== undefined;
	return {
		content: [
			{
				type: "text" as const,
				text: cancelled
					? `用户取消了提问: ${q.question}`
					: `用户回答: ${typeof a.value === "boolean" ? (a.value ? "是" : "否") : String(a.value ?? "")}`,
			},
		],
		details: {
			question: q.question,
			type: q.type,
			answer: cancelled ? null : a.value,
			answerLabel: a.label,
			answered,
			options: q.options,
			...(cancelled ? { cancelled: true } : {}),
		},
	};
}

function batchResult(qs: NormalizedQuestion[], answers: Answer[], cancelled: boolean, extra?: string) {
	const lines = answers.map((a) => {
		const v = typeof a.value === "boolean" ? (a.value ? "是" : "否") : String(a.value ?? "");
		return `${a.id}: ${a.wasCustom ? "(自行输入) " : ""}${v}`;
	});
	let text: string;
	if (cancelled && answers.length === 0) {
		text = extra && extra.trim() ? `用户取消了问卷（但留下了未解析的输入: ${extra.trim()}）` : "用户取消了问卷";
	} else if (lines.length) {
		text = lines.join("\n");
	} else {
		text = "无答案";
	}
	return {
		content: [{ type: "text" as const, text }],
		details: { questions: qs, answers, cancelled },
	};
}

/**
 * 执行单个问题的提问。select 会按 allowOther 追加「自行输入」项；
 * 用户取消时返回 value:null，调用方据此中断/标记。
 */
async function askOne(q: NormalizedQuestion, ctx: AskCtx): Promise<Answer> {
	switch (q.type) {
		case "select": {
			const base = q.options ?? [];
			const opts: NormalizedOption[] =
				q.allowOther !== false
					? [...base, { label: OTHER_LABEL, value: "__other__", isOther: true }]
					: base;
			const labels = opts.map(optionDisplayText);
			while (true) {
				const selected = await ctx.ui.select(q.question, labels);
				if (selected == null || selected === "") {
					return { id: q.id, type: q.type, value: null };
				}
				const chosen =
					opts.find((o) => optionDisplayText(o) === selected) ??
					opts.find((o) => o.value === selected) ??
					opts.find((o) => o.label === selected) ??
					(selected === OTHER_LABEL || selected === "__other__"
						? opts.find((o) => o.isOther)
						: undefined);
				if (!chosen) {
					// 未知返回值：对 select 而言通常意味着客户端把自由文本直接回传了
					// （不支持 select 的兜底客户端）。不再当取消，直接按自定义答案处理，
					// 避免用户输入被静默丢弃。
					return { id: q.id, type: q.type, value: selected, label: selected, wasCustom: true };
				}
				if (chosen.isOther) {
					const custom = await ctx.ui.input(`${q.question}（自行输入）`, "");
					if (custom?.trim()) {
						return { id: q.id, type: q.type, value: custom.trim(), label: custom.trim(), wasCustom: true };
					}
					continue;
				}
				return { id: q.id, type: q.type, value: chosen.value, label: chosen.label, wasCustom: false };
			}
		}
		case "confirm": {
			const selected = await ctx.ui.select(q.question, ["是", "否"]);
			if (selected == null || selected === "") {
				return { id: q.id, type: q.type, value: null };
			}
			if (selected === "是") return { id: q.id, type: q.type, value: true, label: "是" };
			if (selected === "否") return { id: q.id, type: q.type, value: false, label: "否" };
			return { id: q.id, type: q.type, value: null };
		}
		case "editor": {
			const text = await ctx.ui.editor(q.question, q.prefill ?? "");
			return { id: q.id, type: q.type, value: text };
		}
		default: {
			const text = await ctx.ui.input(q.question, q.placeholder ?? "");
			return { id: q.id, type: q.type, value: text };
		}
	}
}

/**
 * select 答案归一化：把用户自由文本尽量匹配到选项。
 * 匹配优先级：完整显示文本 → value → label；否则作为自定义输入。
 */
function selectAnswer(q: NormalizedQuestion, raw: string): Answer {
	const text = raw.trim();
	for (const o of q.options ?? []) {
		if (text === optionDisplayText(o) || text === o.value || text === o.label) {
			return { id: q.id, type: q.type, value: o.value, label: o.label, wasCustom: false };
		}
	}
	return { id: q.id, type: q.type, value: text, label: text, wasCustom: true };
}

/** 单问题批量退化：把一段自由文本当作该问题的答案（修复误报取消） */
function singleQuestionFallback(q: NormalizedQuestion, raw: string): Answer {
	const text = raw.trim();
	if (!text) return { id: q.id, type: q.type, value: null };
	switch (q.type) {
		case "select":
			return selectAnswer(q, text);
		case "confirm": {
			const yes = /^(是|yes|y|true|1|确认|确定|同意)$/i.test(text);
			const no = /^(否|no|n|false|0|取消|不同意)$/i.test(text);
			if (yes) return { id: q.id, type: q.type, value: true, label: "是" };
			if (no) return { id: q.id, type: q.type, value: false, label: "否" };
			return { id: q.id, type: q.type, value: text, label: text, wasCustom: true };
		}
		default:
			return { id: q.id, type: q.type, value: text, label: text, wasCustom: true };
	}
}

/**
 * 批量：一次 envelope 交给客户端 Tab UI。
 * 回传 value 为 JSON：{ cancelled?: true, answers: Answer[] }。
 * 解析失败但回传了非空文本时：
 *   - 单问题批量 → 退化按答案处理（不再误报取消）
 *   - 多问题批量 → 保留原文透出，标记 cancelled
 */
async function askBatch(
	questions: NormalizedQuestion[],
	review: boolean,
	ctx: AskCtx,
): Promise<{ answers: Answer[]; cancelled: boolean; raw?: string }> {
	const envelope = JSON.stringify({
		[BATCH_ASK_ENVELOPE_KEY]: 1,
		review: review === true,
		questions,
	});
	const raw = await ctx.ui.input(envelope, "__piDeckBatchAsk__");

	// 客户端明确取消（空值）
	if (typeof raw !== "string" || !raw.trim()) {
		return { answers: [], cancelled: true, raw };
	}

	// 正常路径：客户端支持 envelope，回传 JSON
	try {
		const parsed = JSON.parse(raw) as { cancelled?: boolean; answers?: Answer[] };
		if (parsed.cancelled) return { answers: parsed.answers ?? [], cancelled: true, raw };
		const answers = Array.isArray(parsed.answers) ? parsed.answers : [];
		const complete =
			answers.length >= questions.length &&
			answers.every((a) => a && a.value !== null && a.value !== undefined);
		return { answers, cancelled: !complete, raw };
	} catch {
		// 客户端不支持 envelope：用户输入的是自由文本（如未打补丁的 pi-web）。
		// 单问题 → 直接当作答案；多问题 → 透出原文，仍标记 cancelled。
		if (questions.length === 1) {
			return {
				answers: [singleQuestionFallback(questions[0], raw)],
				cancelled: false,
				raw,
			};
		}
		return { answers: [], cancelled: true, raw };
	}
}

/**
 * select 必须有选项才能渲染选择卡片。模型偶尔会漏传/传空 options，
 * 此时直接报错会让 LLM 反复重试同一错误调用；降级为文本输入则保证
 * 对话框始终能弹出，用户可直接打字回答。返回被降级的问题 id 供提示。
 */
function downgradeOptionlessSelects(qs: NormalizedQuestion[]): {
	questions: NormalizedQuestion[];
	downgraded: string[];
} {
	const downgraded: string[] = [];
	const questions = qs.map((q) => {
		if (q.type === "select" && (!q.options || q.options.length === 0)) {
			downgraded.push(q.id);
			return { ...q, type: "input" as const, options: undefined, allowOther: undefined };
		}
		return q;
	});
	return { questions, downgraded };
}

/** 在结果文本末尾追加提示（如 select 缺 options 被降级） */
function appendNote(result: { content: { type: "text"; text: string }[] }, note: string) {
	if (!note) return result;
	return {
		...result,
		content: result.content.map((c) => (c.type === "text" ? { ...c, text: `${c.text}\n${note}` } : c)),
	};
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "ask_question",
		label: "Ask Question",
		description: [
			"Ask the user to provide input, make a selection, or confirm an action.",
			"The tool blocks until the user responds through the desktop UI.",
			"Single question: use type/question/options/placeholder/prefill.",
			"Multiple questions: use questions:[{id,type,question,options,allowOther,...}] to ask all at once in a tabbed batch UI.",
			"For batch mode, set review:true to require a Submit/review tab before final submit (prevents accidental submit).",
		].join(" "),
		promptSnippet: "Ask the user a question (or a batch of questions) and wait for responses",
		promptGuidelines: [
			"IMPORTANT RULE: Whenever you need ANY input from the user (a choice, confirmation, text, or multi-line content), you MUST use the ask_question tool. Do NOT write questions in plain text — that forces the user to type free-form replies and breaks the desktop UI interaction flow.",
			"Use type:select with options when the user should pick from predefined choices. Options may be strings or {label, value?, description?} objects; use description to explain long options.",
			"Use type:confirm when you need a yes/no decision before proceeding (e.g. destructive operations, irreversible changes).",
			"Use type:input for short free-text responses, and type:editor for multi-line content like code or long explanations.",
			"For multiple related questions, pass a questions array instead of calling the tool repeatedly — desktop shows a tabbed batch UI and returns all answers at once.",
			"Set allowOther:false on a select question to forbid custom input (default true).",
			"For batch questions, set review:true to force a Submit review tab so the user confirms all answers before submitting.",
		],
		parameters: AskQuestionParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const record = params as Record<string, unknown>;
			const isBatch = Array.isArray(record.questions) && (record.questions as unknown[]).length > 0;
			const { questions, downgraded } = downgradeOptionlessSelects(toQuestions(record));
			const downgradeNote = downgraded.length
				? `（提示：以下 select 未提供 options，已按文本输入处理，建议下次补上 options: ${downgraded.join(", ")}）`
				: "";

			// 非交互模式（headless）：不阻塞直接返回
			if (!ctx.hasUI) {
				const msg = "ask_question 无法执行：当前环境不支持交互式 UI。";
				return isBatch
					? appendNote(batchResult(questions, [], true), downgradeNote)
					: appendNote(
							{
								content: [{ type: "text" as const, text: msg }],
								details: {
									question: questions[0].question,
									type: questions[0].type,
									answer: null,
									answered: false,
								},
							},
							downgradeNote,
						);
			}

			// 批量：一次 envelope → 客户端 Tab UI（含可选 Submit 审阅）
			if (isBatch) {
				try {
					const { answers, cancelled, raw } = await askBatch(questions, record.review === true, ctx);
					return appendNote(batchResult(questions, answers, cancelled, raw), downgradeNote);
				} catch {
					return appendNote(batchResult(questions, [], true), downgradeNote);
				}
			}

			// 单问题：标准 select/confirm/input/editor 串行协议
			try {
				const answer = await askOne(questions[0], ctx);
				const cancelled = answer.value === null || answer.value === undefined;
				return appendNote(singleResult(questions[0], answer, cancelled), downgradeNote);
			} catch {
				return appendNote(
					singleResult(questions[0], { id: questions[0].id, type: questions[0].type, value: null }, true),
					downgradeNote,
				);
			}
		},
	});
}
