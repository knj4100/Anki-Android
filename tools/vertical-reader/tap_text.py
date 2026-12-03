#!/usr/bin/env python3
"""uiautomator の UI ダンプから、テキストが一致するノードの中心座標を出力する。

使い方: tap_text.py <ui.xml> <候補文字列1> [候補文字列2 ...]
候補の順に探し、完全一致を部分一致より優先する。見つかれば "x y" を標準出力に出して
終了コード 0、見つからなければ終了コード 1。
"""
import re
import sys
import xml.etree.ElementTree as ET


def main() -> int:
    path, candidates = sys.argv[1], sys.argv[2:]
    try:
        root = ET.parse(path).getroot()
    except Exception:
        return 1
    nodes = []
    for node in root.iter("node"):
        label = node.get("text") or node.get("content-desc") or ""
        bounds = node.get("bounds") or ""
        m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", bounds)
        if label and m:
            x = (int(m.group(1)) + int(m.group(3))) // 2
            y = (int(m.group(2)) + int(m.group(4))) // 2
            nodes.append((label, x, y))
    for exact in (True, False):
        for cand in candidates:
            for label, x, y in nodes:
                if (label == cand) if exact else (cand in label):
                    print(f"{x} {y}")
                    return 0
    return 1


if __name__ == "__main__":
    sys.exit(main())
