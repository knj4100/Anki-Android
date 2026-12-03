#!/usr/bin/env python3
"""PoC の sample_cards.json から、動作確認用の小さな .apkg を生成する。

使い方: make_sample_apkg.py <sample_cards.json> <output.apkg>
先頭3枚の段落カード（表=英語、裏=日本語原文＋ポイント）を "Vertical Sample" デッキに入れる。
"""
import json
import sys

import genanki

MODEL_ID = 1607392411
DECK_ID = 1607392412

model = genanki.Model(
    MODEL_ID,
    "Vertical Sample Basic",
    fields=[
        {"name": "Front"},
        {"name": "Back"},
    ],
    templates=[
        {
            "name": "Card 1",
            "qfmt": "{{Front}}",
            "afmt": '{{FrontSide}}<hr id="answer">{{Back}}',
        },
    ],
    css=".card { font-family: sans-serif; font-size: 20px; text-align: left; }",
)

deck = genanki.Deck(DECK_ID, "Vertical Sample")


def main() -> None:
    src, out = sys.argv[1], sys.argv[2]
    with open(src, encoding="utf-8") as f:
        cards = json.load(f)
    for card in cards[:3]:
        deck.add_note(genanki.Note(model=model, fields=[card["front"], card["back"]]))
    genanki.Package(deck).write_to_file(out)
    print(f"wrote {out} with {min(3, len(cards))} notes")


if __name__ == "__main__":
    main()
