import { useEffect } from "react";
import { Shell } from "./components/Shell";

export default function App() {
	// 首次带 ?token 打开时,cookie 已由服务端落下;把 token 从地址栏抹掉
	useEffect(() => {
		const params = new URLSearchParams(location.search);
		if (!params.has("token")) return;
		params.delete("token");
		const rest = params.toString();
		window.history.replaceState(
			null,
			"",
			location.pathname + (rest ? `?${rest}` : ""),
		);
	}, []);

	return <Shell />;
}
