#!/usr/bin/env python3
"""
2026-04-25 · §4.0b 'product' mode 검증.

scene-only baseline (peak 67.5%) vs product (domain × scene 교집합) 의 per-type r@5 비교.
어제 실험 4 의 per-query JSONL dump 두 파일을 받아서 type 별 Δ 출력.

사용법:
  python3 scripts/compare-product-vs-scene.py /tmp/sc.jsonl /tmp/prod.jsonl
"""
import json
import sys
from collections import defaultdict


def load(path):
    rows = []
    with open(path) as f:
        for line in f:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def aggregate(rows, variant_filter=None):
    """type → variant → {n, hit1, hit5, hit10}."""
    agg = defaultdict(lambda: defaultdict(lambda: {"n": 0, "hit1": 0, "hit5": 0, "hit10": 0}))
    for r in rows:
        v = r["variant"]
        if variant_filter and v != variant_filter:
            continue
        t = r["type"]
        agg[t][v]["n"] += 1
        agg[t][v]["hit1"] += int(r["hit1"])
        agg[t][v]["hit5"] += int(r["hit5"])
        agg[t][v]["hit10"] += int(r["hit10"])
    return agg


def fmt_pct(num, den):
    return 100.0 * num / den if den else 0.0


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        sys.exit(1)
    scene_path, prod_path = sys.argv[1], sys.argv[2]
    sc_rows = load(scene_path)
    pr_rows = load(prod_path)

    # variant 자동 감지: 'baseline' (the bench's --all-variants includes multiple)
    # 일단 모든 variant 합쳐 측정 + 'baseline' 단독도 출력.
    variants = sorted({r["variant"] for r in sc_rows} | {r["variant"] for r in pr_rows})
    print(f"Variants in dump: {variants}")
    print()

    for v_label, v_filter in [("ALL VARIANTS COMBINED", None)] + [(f"variant={v}", v) for v in variants]:
        sc = aggregate(sc_rows, v_filter)
        pr = aggregate(pr_rows, v_filter)
        types = sorted(set(sc.keys()) | set(pr.keys()))
        if not types:
            continue
        print(f"=== {v_label} ===")
        print(f"{'type':<28} {'N':>5}  {'r@5(scene)':>12}  {'r@5(prod)':>12}  {'Δr@5':>8}  {'Δr@1':>8}")
        # 전체 합
        sc_total = {"n": 0, "hit1": 0, "hit5": 0}
        pr_total = {"n": 0, "hit1": 0, "hit5": 0}
        for t in types:
            sc_v = sc.get(t, {}).get(v_filter or v_filter, None)
            # for combined, take any (sc[t] is dict by variant); flatten:
            sc_buckets = sc.get(t, {})
            pr_buckets = pr.get(t, {})
            sc_n = sum(b["n"] for b in sc_buckets.values())
            sc_h1 = sum(b["hit1"] for b in sc_buckets.values())
            sc_h5 = sum(b["hit5"] for b in sc_buckets.values())
            pr_n = sum(b["n"] for b in pr_buckets.values())
            pr_h1 = sum(b["hit1"] for b in pr_buckets.values())
            pr_h5 = sum(b["hit5"] for b in pr_buckets.values())
            n = max(sc_n, pr_n)
            r5_sc = fmt_pct(sc_h5, sc_n)
            r5_pr = fmt_pct(pr_h5, pr_n)
            r1_sc = fmt_pct(sc_h1, sc_n)
            r1_pr = fmt_pct(pr_h1, pr_n)
            print(f"{t:<28} {n:>5}  {r5_sc:>11.1f}%  {r5_pr:>11.1f}%  {(r5_pr-r5_sc):>+7.1f}pp  {(r1_pr-r1_sc):>+7.1f}pp")
            sc_total["n"] += sc_n; sc_total["hit1"] += sc_h1; sc_total["hit5"] += sc_h5
            pr_total["n"] += pr_n; pr_total["hit1"] += pr_h1; pr_total["hit5"] += pr_h5
        # 합계
        r5_sc_t = fmt_pct(sc_total["hit5"], sc_total["n"])
        r5_pr_t = fmt_pct(pr_total["hit5"], pr_total["n"])
        r1_sc_t = fmt_pct(sc_total["hit1"], sc_total["n"])
        r1_pr_t = fmt_pct(pr_total["hit1"], pr_total["n"])
        n_t = max(sc_total["n"], pr_total["n"])
        print(f"{'TOTAL':<28} {n_t:>5}  {r5_sc_t:>11.1f}%  {r5_pr_t:>11.1f}%  {(r5_pr_t-r5_sc_t):>+7.1f}pp  {(r1_pr_t-r1_sc_t):>+7.1f}pp")
        print()

    # 성공/기각 판정 (combined ALL · variant=baseline 우선, 없으면 ALL)
    print("=== JUDGEMENT (combined) ===")
    sc_all = aggregate(sc_rows)
    pr_all = aggregate(pr_rows)
    sc_total_n = sum(sum(b["n"] for b in v.values()) for v in sc_all.values())
    sc_total_h5 = sum(sum(b["hit5"] for b in v.values()) for v in sc_all.values())
    pr_total_n = sum(sum(b["n"] for b in v.values()) for v in pr_all.values())
    pr_total_h5 = sum(sum(b["hit5"] for b in v.values()) for v in pr_all.values())
    r5_sc = fmt_pct(sc_total_h5, sc_total_n)
    r5_pr = fmt_pct(pr_total_h5, pr_total_n)
    delta = r5_pr - r5_sc
    sse = sc_all.get('single-session-user', {})
    pse = pr_all.get('single-session-user', {})
    sse_n = sum(b["n"] for b in sse.values()); sse_h5 = sum(b["hit5"] for b in sse.values())
    pse_n = sum(b["n"] for b in pse.values()); pse_h5 = sum(b["hit5"] for b in pse.values())
    sse_r5 = fmt_pct(sse_h5, sse_n); pse_r5 = fmt_pct(pse_h5, pse_n)
    print(f"  baseline r@5: scene={r5_sc:.1f}% · product={r5_pr:.1f}% · Δ={delta:+.1f}pp")
    print(f"  single-session-user r@5: scene={sse_r5:.1f}% · product={pse_r5:.1f}%")
    print()
    if delta >= 0 and pse_r5 > sse_r5 + 0.5:
        print("  ✅ SUCCESS · §4.0b entity-precision 가설 실증")
    elif delta >= -0.3:
        print("  〜 NEUTRAL · product 가 scene 와 사실상 동치 (양 축 매치 케이스 적음)")
    else:
        print("  ❌ REJECT · domain noise 가 false negative 유발 (general 22% 영향)")


if __name__ == "__main__":
    main()
