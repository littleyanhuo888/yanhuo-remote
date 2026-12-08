// lucide 线性图标(24x24,stroke=currentColor)——与 Paradev 桌面端图标体系同款。
// 自带内联 SVG,避免引入新依赖。
import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ children, size = 16, ...props }: IconProps) {
	return (
		<svg
			xmlns="http://www.w3.org/2000/svg"
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={2}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			{...props}
		>
			{children}
		</svg>
	);
}

export const PanelLeftIcon = (props: IconProps) => (
	<Svg {...props}>
		<rect width="18" height="18" x="3" y="3" rx="2" />
		<path d="M9 3v18" />
	</Svg>
);

export const SquarePenIcon = (props: IconProps) => (
	<Svg {...props}>
		<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
		<path d="M18.4 2.6a1.1 1.1 0 0 1 2.7 2.7l-9 9.0a2 2 0 0 1-.9.5l-2.9.8a.5.5 0 0 1-.6-.6l.8-2.9a2 2 0 0 1 .5-.9z" />
	</Svg>
);

export const MessageSquareIcon = (props: IconProps) => (
	<Svg {...props}>
		<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
	</Svg>
);

export const CoinsIcon = (props: IconProps) => (
	<Svg {...props}>
		<circle cx="8" cy="8" r="6" />
		<path d="M18.09 10.37A6 6 0 1 1 10.34 18" />
		<path d="M7 6h1v4" />
		<path d="m16.71 13.88.7.71-2.82 2.82" />
	</Svg>
);

export const Settings2Icon = (props: IconProps) => (
	<Svg {...props}>
		<path d="M20 7h-9" />
		<path d="M14 17H5" />
		<circle cx="17" cy="17" r="3" />
		<circle cx="7" cy="7" r="3" />
	</Svg>
);

export const LogOutIcon = (props: IconProps) => (
	<Svg {...props}>
		<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
		<polyline points="16 17 21 12 16 7" />
		<line x1="21" x2="9" y1="12" y2="12" />
	</Svg>
);

export const ArrowUpIcon = (props: IconProps) => (
	<Svg {...props}>
		<path d="m5 12 7-7 7 7" />
		<path d="M12 19V5" />
	</Svg>
);

export const CircleAlertIcon = (props: IconProps) => (
	<Svg {...props}>
		<circle cx="12" cy="12" r="10" />
		<line x1="12" x2="12" y1="8" y2="12" />
		<line x1="12" x2="12.01" y1="16" y2="16" />
	</Svg>
);

export const PlugIcon = (props: IconProps) => (
	<Svg {...props}>
		<path d="M12 22v-5" />
		<path d="M9 8V2" />
		<path d="M15 8V2" />
		<path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" />
	</Svg>
);

export const ChevronDownIcon = (props: IconProps) => (
	<Svg {...props}>
		<path d="m6 9 6 6 6-6" />
	</Svg>
);
