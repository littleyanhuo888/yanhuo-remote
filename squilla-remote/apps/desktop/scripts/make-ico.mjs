// 生成 Windows 图标:apps/web/public/icons/icon-512.png → build/icon.ico。
//
// 运行方式(必须在 Electron 下跑,普通 node 没有 nativeImage):
//   npx electron scripts/make-ico.mjs     (或 npm run icon)
//
// 产物:
//   build/icon.ico  单张 256x256 PNG 压缩条目的 ICO(Vista+ 原生支持,
//                   小尺寸由系统缩放),供 electron-builder 打包用;
//   build/icon.png  原图副本,供 BrowserWindow 运行时图标与兜底。
//
// 零第三方依赖:ICO 容器手工拼字节(6 字节 ICONDIR + 16 字节目录项 + PNG)。
import { app, nativeImage } from "electron";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(scriptDir, "..");
const SRC = path.join(root, "..", "web", "public", "icons", "icon-512.png");
const OUT_DIR = path.join(root, "build");
const OUT_ICO = path.join(OUT_DIR, "icon.ico");
const OUT_PNG = path.join(OUT_DIR, "icon.png");

// 把单张 PNG 包进 ICO 容器。size >= 256 时宽高字段写 0(即 256)。
function pngToIco(png, size) {
	const dir = Buffer.alloc(6);
	dir.writeUInt16LE(0, 0); // reserved
	dir.writeUInt16LE(1, 2); // type: 1 = icon
	dir.writeUInt16LE(1, 4); // 图片数量

	const entry = Buffer.alloc(16);
	entry.writeUInt8(size >= 256 ? 0 : size, 0); // width
	entry.writeUInt8(size >= 256 ? 0 : size, 1); // height
	entry.writeUInt8(0, 2); // colorCount
	entry.writeUInt8(0, 3); // reserved
	entry.writeUInt16LE(1, 4); // planes
	entry.writeUInt16LE(32, 6); // bitCount
	entry.writeUInt32LE(png.length, 8); // bytesInRes
	entry.writeUInt32LE(6 + 16, 12); // imageOffset

	return Buffer.concat([dir, entry, png]);
}

async function run() {
	if (!fs.existsSync(SRC)) {
		throw new Error(`源图标不存在:${SRC}(先运行 apps/web 的 npm run icons 或确认仓库完整)`);
	}
	fs.mkdirSync(OUT_DIR, { recursive: true });

	// 运行时图标:原图直接复制。
	fs.copyFileSync(SRC, OUT_PNG);
	console.log(`[icon] ${OUT_PNG} <- ${SRC}`);

	// 打包图标:缩到 256(ICO 尺寸上限)再包容器。
	const img = nativeImage.createFromPath(SRC);
	if (img.isEmpty()) throw new Error(`nativeImage 无法解码:${SRC}`);
	const png256 = img.resize({ width: 256, height: 256, quality: "good" }).toPNG();
	const ico = pngToIco(png256, 256);
	fs.writeFileSync(OUT_ICO, ico);
	console.log(`[icon] ${OUT_ICO} (${ico.length} bytes, 256x256 PNG entry)`);

	// 自检:重新读回,确认 ICO 头与 PNG 魔数都对。
	const back = fs.readFileSync(OUT_ICO);
	const ok =
		back.readUInt16LE(2) === 1 &&
		back.readUInt16LE(4) === 1 &&
		back.subarray(22, 26).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
	if (!ok) throw new Error("ICO 自检失败:容器头或 PNG 魔数不正确");
	console.log("[icon] OK");
}

app.whenReady().then(
	() => {
		run()
			.then(() => app.exit(0))
			.catch((err) => {
				console.error(`[icon] FAILED: ${err?.stack ?? err}`);
				app.exit(1);
			});
	},
	(err) => {
		console.error(`[icon] app not ready: ${err}`);
		process.exit(1);
	},
);
