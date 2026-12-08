// 从 assets/icon.svg 生成 PWA 各尺寸图标。
// 用法: npm run icons  或  node scripts/make-icons.mjs [源svg] [输出目录]
import { mkdir } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const [src = "assets/icon.svg", outDir = "public/icons"] = process.argv.slice(2);
await mkdir(outDir, { recursive: true });

for (const [size, name] of [
	[1024, "icon-1024.png"],
	[512, "icon-512.png"],
	[192, "icon-192.png"],
	[180, "icon-180.png"],
	[32, "favicon-32.png"],
]) {
	await sharp(src).resize(size, size).png().toFile(path.join(outDir, name));
	console.log(`OK ${name}`);
}
