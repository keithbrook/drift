#!/usr/bin/env python3
"""
Stage 1 (C) · γ 역전 per-Q 분석 (2026-04-19).

BGE 환경에서 all vs gamma 수치 비교 → 어느 Q 에서 γ 가 손해보는지 확인.
"""
import json
import sys
from pathlib import Path


def analyze(path: str):
    with open(path) as f:
        d = json.load(f)
    assert len(d) == 2, f"expected 2 records (all, gamma), got {len(d)}"
    rec_all, rec_gamma = d[0], d[1]

    pq_all = {q["qid"]: q for q in rec_all["perQuestion"]}
    pq_gamma = {q["qid"]: q for q in rec_gamma["perQuestion"]}

    print(f"=== Data: {Path(path).name} ===")
    print(f"Total Q: {len(pq_all)}")

    # hit@1 변경된 Q 들
    print("\n=== hit@1 변경 Q 들 (γ 역전 진단) ===")
    worse, better = [], []
    for qid, a in pq_all.items():
        g = pq_gamma[qid]
        if a["hit1"] != g["hit1"]:
            if a["hit1"] > g["hit1"]:
                worse.append((qid, a, g))
            else:
                better.append((qid, a, g))

    print(f"γ 가 hit@1 손해: {len(worse)} Q · γ 가 hit@1 이득: {len(better)} Q")
    print(f"순 Δ: {(len(better) - len(worse)) * 100 / len(pq_all):+.1f}pp")

    for tag, arr in [("▼ γ 손해", worse), ("▲ γ 이득", better)]:
        if not arr:
            continue
        print(f"\n{tag}:")
        for qid, a, g in arr:
            print(f"  [{a['qtype'][:25]}] {qid}")
            print(f"    expected:       {a['expected']}")
            print(f"    all.retrieved:  {a['retrieved'][:5]}")
            print(f"    γ.retrieved:    {g['retrieved'][:5]}")
            ar = a["retrieved"]
            gr = g["retrieved"]
            # 정답 rank 비교
            ar_rank = next(
                (i for i, r in enumerate(ar) if r in a["expected"]), -1
            )
            gr_rank = next(
                (i for i, r in enumerate(gr) if r in g["expected"]), -1
            )
            print(
                f"    ranks: all #{ar_rank + 1 if ar_rank >= 0 else 'X'} · γ #{gr_rank + 1 if gr_rank >= 0 else 'X'}"
            )
            print()

    # 카테고리별
    print("\n=== 카테고리별 all vs γ ===")
    cats = [
        "temporal-reasoning",
        "multi-session",
        "knowledge-update",
        "single-session-preference",
        "single-session-assistant",
        "single-session-user",
    ]
    by_a = rec_all["aggregate"]["byCat"]
    by_g = rec_gamma["aggregate"]["byCat"]
    print(
        f"  {'category':<30s}  {'all.h1':>8s}  {'γ.h1':>8s}  {'Δh1':>8s}  {'all.MRR':>8s}  {'γ.MRR':>8s}"
    )
    for cat in cats:
        a = by_a.get(cat, {})
        g = by_g.get(cat, {})
        d_h1 = (g.get("hit1", 0) - a.get("hit1", 0)) * 100
        print(
            f"  {cat:<30s}  {a.get('hit1', 0):>7.1%}  {g.get('hit1', 0):>7.1%}  {d_h1:+7.1f}pp  "
            f"{a.get('mrr', 0):>8.3f}  {g.get('mrr', 0):>8.3f}"
        )


if __name__ == "__main__":
    paths = sys.argv[1:] or [
        "benchmark/results/diagnose/retrieval-quality-2026-04-19T03-54-13-543Z.json",  # MiniLM
        "benchmark/results/diagnose/retrieval-quality-2026-04-19T04-05-42-387Z.json",  # BGE-base
        "benchmark/results/diagnose/retrieval-quality-2026-04-19T04-16-00-398Z.json",  # BGE-large
    ]
    for p in paths:
        print("\n" + "=" * 90)
        analyze(p)
