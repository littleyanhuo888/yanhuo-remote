#!/usr/bin/env python3
"""从 ../../web/public/icons/icon-512.png 再生成 Android legacy launcher icons。

仓库中已经提交生成结果；只有上游图标变更时才需要运行本脚本。
依赖：Python 3 + Pillow（python -m pip install Pillow）。
"""

from pathlib import Path

from PIL import Image, ImageDraw

MOBILE_ROOT = Path(__file__).resolve().parents[1]
PROJECT_ROOT = MOBILE_ROOT.parent
SOURCE_ICON = PROJECT_ROOT / "web" / "public" / "icons" / "icon-512.png"
RES_ROOT = MOBILE_ROOT / "android" / "app" / "src" / "main" / "res"

# Android legacy launcher icon 物理像素尺寸。
LEGACY_SIZES = {
    "mdpi": 48,
    "hdpi": 72,
    "xhdpi": 96,
    "xxhdpi": 144,
    "xxxhdpi": 192,
}


def circularize(image: Image.Image) -> Image.Image:
    """按圆形遮罩裁剪 RGBA 图，保留 antialias 边缘。"""
    scale = 4
    mask_size = image.width * scale
    mask = Image.new("L", (mask_size, mask_size), 0)
    draw = ImageDraw.Draw(mask)
    draw.ellipse((0, 0, mask_size - 1, mask_size - 1), fill=255)
    mask = mask.resize((image.width, image.height), Image.Resampling.LANCZOS)

    result = image.copy()
    alpha = result.getchannel("A")
    alpha = Image.composite(alpha, Image.new("L", alpha.size, 0), mask)
    result.putalpha(alpha)
    return result


def main() -> None:
    if not SOURCE_ICON.is_file():
        raise SystemExit(f"缺少图标输入：{SOURCE_ICON}")

    source = Image.open(SOURCE_ICON).convert("RGBA")
    for density, size in LEGACY_SIZES.items():
        out_dir = RES_ROOT / f"mipmap-{density}"
        out_dir.mkdir(parents=True, exist_ok=True)
        resized = source.resize((size, size), Image.Resampling.LANCZOS)
        resized.save(out_dir / "ic_launcher.png", optimize=True)
        circularize(resized).save(out_dir / "ic_launcher_round.png", optimize=True)
        print(f"generated {out_dir / 'ic_launcher.png'} and ic_launcher_round.png ({size}x{size})")


if __name__ == "__main__":
    main()
