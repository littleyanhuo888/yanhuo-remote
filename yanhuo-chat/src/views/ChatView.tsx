import { useCallback, useEffect, useRef, useState } from "react";
import {
	ICON,
	api,
	type ModelRow,
	type SessionRow,
} from "../api";
import {
	ArrowUpIcon,
	ChevronDownIcon,
	CircleAlertIcon,
} from "../components/icons";
import { BrailleSpinner, Card, CardDesc, CardTitle } from "../components/ui";

interface Message {
	role: "user" | "assistant";
	content: string;
	reasoning?: string;
}

function ModelPicker({
	models,
	model,
	setModel,
}: {
	models: ModelRow[];
	model: string;
	setModel: (id: string) => void;
}) {
	const [open, setOpen] = useState(false);
	const current = models.find((item) => item.id === model);
	const label = current?.model ?? (model ? model.replace(/^[^:]*::/, "") : "默认模型");
	const groups = (() => {
		const map = new Map<string, ModelRow[]>();
		for (const item of models) {
			const list = map.get(item.provider) ?? [];
			list.push(item);
			map.set(item.provider, list);
		}
		return [...map.values()];
	})();

	return (
		<div className="model-bar">
			<button
				type="button"
				className="model-chip"
				onClick={() => setOpen((value) => !value)}
				aria-expanded={open}
			>
				<span className="model-chip-label">{label}</span>
				<ChevronDownIcon size={12} />
			</button>
			{open && (
				<div className="model-pop">
					{groups.map((list) => (
						<div key={list[0]?.provider} className="model-group">
							<div className="model-group-label">{list[0]?.providerLabel}</div>
							{list.map((item) => (
								<button
									key={item.id}
									type="button"
									className={`model-item ${item.id === model ? "selected" : ""}`}
									onClick={() => {
										setModel(item.id);
										setOpen(false);
									}}
								>
									<span>{item.model}</span>
									{item.id === model && <span>✓</span>}
								</button>
							))}
						</div>
					))}
				</div>
			)}
		</div>
	);
}

export function ChatView({
	sessionId,
	sessions,
	models,
	model,
	setModel,
	onOpenSession,
	onSessionsChanged,
	error,
}: {
	sessionId: string | null;
	sessions: SessionRow[];
	models: ModelRow[];
	model: string;
	setModel: (id: string) => void;
	onOpenSession: (id: string | null) => void;
	onSessionsChanged: () => void;
	error: string | null;
}) {
	const [messages, setMessages] = useState<Message[]>([]);
	const [input, setInput] = useState("");
	const [streaming, setStreaming] = useState(false);
	const [chatError, setChatError] = useState<string | null>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const localFirstStreamRef = useRef<string | null>(null);

	// 切会话:载入历史,并切回该会话用过的模型
	useEffect(() => {
		setChatError(null);
		setInput("");
		if (!sessionId) {
			setMessages([]);
			return;
		}
		if (localFirstStreamRef.current === sessionId) {
			return;
		}
		let alive = true;
		api
			.messages(sessionId)
			.then((data) => {
				if (alive) setMessages(data.messages);
			})
			.catch((err) => {
				if (alive) setChatError((err as Error).message);
			});
		return () => {
			alive = false;
		};
	}, [sessionId]);

	useEffect(() => {
		scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
	}, [messages]);

	const send = useCallback(async () => {
		const text = input.trim();
		if (!text || streaming) return;
		setInput("");
		setStreaming(true);
		setChatError(null);

		let sid = sessionId;
		try {
			if (!sid) {
				const created = await api.createSession(model);
				sid = created.id;
				localFirstStreamRef.current = sid;
				onOpenSession(sid);
				onSessionsChanged();
			}
		} catch (err) {
			setChatError((err as Error).message);
			setStreaming(false);
			return;
		}

		const history: Message[] = [
			...messages,
			{ role: "user", content: text },
		];
		setMessages([...history, { role: "assistant", content: "" }]);

		let assistant = "";
		let reasoning = "";
		try {
			const response = await fetch(api.chatUrl, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ sessionId: sid, model, messages: history }),
			});
			if (!response.body) throw new Error("没有收到流式响应");
			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				const parts = buffer.split("\n\n");
				buffer = parts.pop() ?? "";
				for (const part of parts) {
					const eventLine = part
						.split("\n")
						.find((line) => line.startsWith("event:"));
					const dataLine = part
						.split("\n")
						.find((line) => line.startsWith("data:"));
					if (!eventLine || !dataLine) continue;
					const event = eventLine.slice(6).trim();
					let data: { text?: string; message?: string };
					try {
						data = JSON.parse(dataLine.slice(5).trim());
					} catch {
						continue;
					}
					if (event === "delta" && data.text) {
						assistant += data.text;
						setMessages((prev) => {
							const next = [...prev];
							next[next.length - 1] = {
								role: "assistant",
								content: assistant,
								reasoning,
							};
							return next;
						});
					} else if (event === "reasoning" && data.text) {
						reasoning += data.text;
						setMessages((prev) => {
							const next = [...prev];
							const last = next[next.length - 1];
							if (last?.role !== "assistant") return prev;
							next[next.length - 1] = { ...last, reasoning };
							return next;
						});
					} else if (event === "error") {
						setChatError(data.message ?? "请求失败");
					}
				}
			}
		} catch (err) {
			setChatError((err as Error).message);
		} finally {
			setStreaming(false);
			if (sid && localFirstStreamRef.current === sid) localFirstStreamRef.current = null;
			onSessionsChanged();
			inputRef.current?.focus();
		}
	}, [
		input,
		streaming,
		sessionId,
		model,
		messages,
		onOpenSession,
		onSessionsChanged,
	]);

	const showError = chatError ?? error;

	return (
		<div className="chat-view">
			<div className="pane" ref={scrollRef}>
				<div className="view">
					{messages.length === 0 && (
						<div className="welcome">
							<img className="welcome-icon" src={ICON} alt="" />
							<h2>手机端就绪</h2>
							<p>
								消息会实时流到电脑上的烟火Remote,会话自动同步到左侧。
								发送第一句话开始吧。
							</p>
						</div>
					)}

					{messages.length > 0 && (
						<div className="chat-stream">
							{messages.map((message, index) => (
								<div key={index} className={`msg ${message.role}`}>
									{message.role === "assistant" ? (
										<div className="msg-assistant">
											{message.reasoning && (
												<details className="reasoning" open={!message.content}>
													<summary>思考过程</summary>
													<div className="reasoning-body">{message.reasoning}</div>
												</details>
											)}
											{message.content ? (
												message.content
											) : streaming && index === messages.length - 1 ? (
												<span className="msg-waiting">
													<BrailleSpinner />
													正在生成
												</span>
											) : null}
										</div>
									) : (
										<div className="msg-bubble">{message.content}</div>
									)}
								</div>
							))}
						</div>
					)}

					{showError && (
						<Card>
							<CardTitle>
								<CircleAlertIcon size={14} /> 出错了
							</CardTitle>
							<CardDesc>{showError}</CardDesc>
						</Card>
					)}
				</div>
			</div>

			<div className="composer-wrap">
				<ModelPicker models={models} model={model} setModel={setModel} />
				<div className="composer">
					<textarea
						ref={inputRef}
						value={input}
						onChange={(event) => setInput(event.target.value)}
						placeholder="发消息给电脑上的烟火Remote…"
						rows={1}
						disabled={streaming}
						onKeyDown={(event) => {
							if (event.key === "Enter" && !event.shiftKey) {
								event.preventDefault();
								void send();
							}
						}}
					/>
					<button
						type="button"
						className="composer-send"
						onClick={() => void send()}
						disabled={!input.trim() || streaming}
						aria-label="发送"
					>
						<ArrowUpIcon size={16} />
					</button>
				</div>
			</div>
		</div>
	);
}
