// 通用 UI 原语 —— 形态对照 Paradev packages/ui:
// button.tsx / badge.tsx / card.tsx / StatusIndicator.tsx / ai-elements loader。
import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from "react";

export function cn(
	...parts: Array<string | false | null | undefined>
): string {
	return parts.filter(Boolean).join(" ");
}

/* ── 按钮 ─────────────────────────────────────────────────── */
type Variant = "primary" | "secondary" | "outline" | "ghost" | "destructive";
type Size = "md" | "sm" | "icon" | "icon-sm" | "icon-xs";

const VARIANT_CLASS: Record<Variant, string> = {
	primary: "btn-primary",
	secondary: "btn-secondary",
	outline: "btn-outline",
	ghost: "btn-ghost",
	destructive: "btn-destructive",
};

const SIZE_CLASS: Record<Size, string> = {
	md: "btn-md",
	sm: "btn-sm",
	icon: "btn-icon",
	"icon-sm": "btn-icon-sm",
	"icon-xs": "btn-icon-xs",
};

export function Button({
	variant = "primary",
	size = "md",
	className,
	type = "button",
	...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
	variant?: Variant;
	size?: Size;
}) {
	return (
		<button
			type={type}
			className={cn("btn", VARIANT_CLASS[variant], SIZE_CLASS[size], className)}
			{...props}
		/>
	);
}

/* ── 徽章 ─────────────────────────────────────────────────── */
type BadgeVariant =
	| "secondary"
	| "outline"
	| "success"
	| "warning"
	| "working"
	| "destructive";

const BADGE_CLASS: Record<BadgeVariant, string> = {
	secondary: "badge-secondary",
	outline: "badge-outline",
	success: "badge-success",
	warning: "badge-warning",
	working: "badge-working",
	destructive: "badge-destructive",
};

export function Badge({
	variant = "secondary",
	className,
	...props
}: HTMLAttributes<HTMLSpanElement> & { variant?: BadgeVariant }) {
	return (
		<span className={cn("badge", BADGE_CLASS[variant], className)} {...props} />
	);
}

/* ── 状态点(Paradev StatusIndicator:可选 ping 脉冲外圈) ── */
export function StatusDot({
	color,
	ping = false,
	className,
}: {
	color: string;
	ping?: boolean;
	className?: string;
}) {
	return (
		<span
			className={cn("status-dot", className)}
			style={{ color }}
			aria-hidden="true"
		>
			{ping && (
				<span
					className="ping"
					style={{ backgroundColor: "currentColor" }}
				/>
			)}
			<span className="dot" />
		</span>
	);
}

/* ── 盲文 spinner(Paradev braille-spin 动画) ────────────── */
export function BrailleSpinner({ className }: { className?: string }) {
	return <span className={cn("braille", className)} aria-hidden="true" />;
}

/* ── shimmer 流式文本(Paradev ShimmerLabel) ─────────────── */
export function ShimmerLabel({ text }: { text: string }) {
	return (
		<span className="shimmer" role="status">
			{text}
		</span>
	);
}

/* ── 卡片(Paradev ui/card) ──────────────────────────────── */
export function Card({
	className,
	children,
	...props
}: HTMLAttributes<HTMLDivElement>) {
	return (
		<div className={cn("card", className)} {...props}>
			{children}
		</div>
	);
}

export function CardTitle({
	className,
	children,
}: {
	className?: string;
	children: ReactNode;
}) {
	return <div className={cn("card-title", className)}>{children}</div>;
}

export function CardDesc({
	className,
	children,
}: {
	className?: string;
	children: ReactNode;
}) {
	return <div className={cn("card-desc", className)}>{children}</div>;
}
