"""Images side by side, the same size, with a label above each (for comparing looks).

  montage.py <out.png> <image> [<image> ...] [--labels a b c] [--size 512]
"""
import argparse
import os

from PIL import Image, ImageDraw


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("images", nargs="+")
    ap.add_argument("--labels", nargs="*")
    ap.add_argument("--size", type=int, default=512, help="width and height of each tile, pixels")
    args = ap.parse_args()
    labels = args.labels or [os.path.splitext(os.path.basename(p))[0] for p in args.images]
    s, top, gap = args.size, 28, 8
    m = Image.new("RGB", (len(args.images) * (s + gap) - gap, s + top), (17, 17, 17))
    d = ImageDraw.Draw(m)
    for i, path in enumerate(args.images):
        m.paste(Image.open(path).convert("RGB").resize((s, s), Image.LANCZOS), (i * (s + gap), top))
        d.text((i * (s + gap) + 6, 8), labels[i] if i < len(labels) else "", fill=(230, 230, 230))
    m.save(args.out)
    print(f"wrote {args.out}: {len(args.images)} images of {s} px")


if __name__ == "__main__":
    main()