# Session 2026-04-24 · Track 1 — halo Top-K clip + scale curve

> Path α Track 1 실행. 배경: 2026-04-21 10k re-validation 에서 #41 default
> (cg=street) 의 halo 흡수가 scale 에 super-linear 로 폭증 (avg 2.1 → 37.0)
> 하며 QA 회귀. 이 세션은 (1) halo Top-K clip 구현 (2) scale curve (1k/3k/5k/10k)
> 측정으로 clip 효과 + Path α/β decision 자료 확보.

## 0. 결론 (TL;DR)

**A1 halo Top-K clip 은 citation bloat 를 성공적으로 억제** — 10k 에서 halo 41.0
→ 6.8 (−83%). **그러나 pure retrieval metrics (recall@k, MRR) 에 거의 0 영향**.
clip 의 가치는 LLM pipeline (QA) 에서만 나타남 — halo 흡수된 shard 가 citation
블록 bloat → LLM attention 분산 경로.

**추가로 드러난 문제들** (Path decision 에 중대):
1. **DOSI 변형 variant 들이 scale 전 구간에서 BM25 baseline 보다 recall 이 낮음**.
   sceneOn+anchor 은 1k 에서 −1.5pp, 10k 에서 −3.4pp. Layer B/C dead 상태에서
   DOSI 의 공간 구조는 net-negative retrieval 효과를 냄.
2. **Recall 70% bar 가 5k 에서 이미 깨짐**. baseline 5k=69.0%, 10k=65.9%.
3. **Variant divergence = 0 재확인** — 4 variants 가 모든 scale 에서 동일.

**권고**:
- A1 clip 은 commit. QA 회귀 (street path) 대응책으로 유효.
- Recall 바닥 문제는 halo 가 아니라 retrieval layer B/C + BM25 scale robustness.
  별도 세션 (E 진단 · Path β scope 정의) 필요.

---

## 1. A1 halo Top-K clip 구현

`src/engine.ts::materializeScenes` 의 halo 흡수 로직에 `DOSI_SCENE_HALO_TOPK` env
추가 (default 10, 0 = unlimited = pre-2026-04-24 동작).

```ts
const HALO_TOPK = parseInt(process.env.DOSI_SCENE_HALO_TOPK ?? '10', 10);
...
const filteredHalo: Array<[string, number]> = [];
for (const [n, cnt] of candidateLinks) {
  if (cnt >= MIN_CORE_LINK) filteredHalo.push([n, cnt]);
}
if (HALO_TOPK > 0 && filteredHalo.length > HALO_TOPK) {
  filteredHalo.sort((a, b) => b[1] - a[1]);
  filteredHalo.length = HALO_TOPK;
}
const haloSet = new Set<string>(filteredHalo.map(([n]) => n));
```

tie-break: MIN_CORE_LINK 필터 후 link-count 내림차순, 초과분 cut. 링크수 동점
시 iteration 순서 (stable).

---

## 2. Scale curve — retrieval 지표

`test-retrieval-scale.ts` 에 `3k` (195 sess ≈ 3542 nodes) · `5k` (325 sess ≈
5839 nodes) 추가. 8 run (4 scale × 2 halo config) 각 4 variant.

### 2.1 Materialization 통계 (halo size)

| Scale | Nodes | halo=0 scenes / avg halo | halo=10 scenes / avg halo | halo Δ |
|---|---|---|---|---|
| 1k  | 1,239  | 56 / **2.4**  | 62 / 1.8  | −25% |
| 3k  | 3,542  | 126 / **10.9** | 141 / 5.1 | −53% |
| 5k  | 5,839  | 160 / **22.9** | 184 / 6.1 | −73% |
| 10k | 11,407 | 261 / **41.0** | 312 / 6.8 | **−83%** |

→ 핸드오프 가설 "halo 가 super-linear 폭증" 재확인: 1k→10k 에서 노드 9.2x / halo
**17.1x**. clip 은 기대대로 상한에서 잘림. 1k 는 clip 필요 없음 (avg 2.4 < 10).

### 2.2 Retrieval recall + MRR

| Scale | halo | variant | r@1 | r@5 | r@10 | MRR |
|---|---|---|---|---|---|---|
| 1k  | 0  | baseline         | 64.6% | 80.0% | 84.6% | 0.722 |
| 1k  | 0  | sceneOn          | 64.6% | 80.0% | 84.6% | 0.722 |
| 1k  | 0  | sceneOn+anchor   | 64.6% | 78.5% | 83.1% | 0.715 |
| 1k  | 0  | anchor           | 64.6% | 78.5% | 83.1% | 0.715 |
| 1k  | 10 | baseline         | 64.6% | 80.0% | 84.6% | 0.722 |
| 1k  | 10 | sceneOn+anchor   | 64.6% | 78.5% | 83.1% | 0.714 |
| 3k  | 0  | baseline         | 48.6% | 77.1% | 81.7% | 0.611 |
| 3k  | 0  | sceneOn+anchor   | 51.4% | 74.3% | 78.0% | 0.615 |
| 3k  | 10 | baseline         | 49.5% | **78.0%** | 81.7% | 0.614 |
| 3k  | 10 | sceneOn+anchor   | 52.3% | **75.2%** | 78.0% | 0.619 |
| 5k  | 0  | baseline         | 43.1% | 69.0% | 75.9% | 0.540 |
| 5k  | 0  | sceneOn+anchor   | 44.3% | 63.8% | 71.3% | 0.530 |
| 5k  | 10 | baseline         | 42.5% | 69.0% | 75.9% | 0.537 |
| 5k  | 10 | sceneOn+anchor   | 44.3% | 63.8% | 71.3% | 0.530 |
| 10k | 0  | baseline         | 40.9% | 65.9% | 74.0% | 0.521 |
| 10k | 0  | sceneOn+anchor   | 42.7% | 62.5% | 70.0% | 0.517 |
| 10k | 10 | baseline         | 40.9% | **65.9%** | 74.0% | 0.520 |
| 10k | 10 | sceneOn+anchor   | 42.7% | **62.5%** | 70.0% | 0.517 |

### 2.3 halo clip 의 retrieval Δ (k=0 vs k=10)

| Scale | baseline r@5 Δ | sceneOn+anchor r@5 Δ | baseline MRR Δ |
|---|---|---|---|
| 1k  | 0     | 0     | 0     |
| 3k  | +0.9pp | +0.9pp | +0.003 |
| 5k  | 0     | 0     | −0.003 |
| 10k | 0     | 0     | −0.001 |

→ **유의 신호 없음**. 3k 에서 +0.9pp 도 SE 내 noise. halo clip 은 순수 retrieval
에서 측정 가능한 기여 없음. 당연함 — halo 는 scene citation 블록 크기만 결정하지
BM25/embedding 점수는 건드리지 않음. retrieval-alpha.ts 의 shard→session dedup
path 가 scene 구조와 독립적.

### 2.4 Variants 비교 (모든 scale 공통)

- baseline == sceneOn (r@5 동일)
- sceneOn+anchor == anchor (r@5 동일)
- handoffMode='anchor' 가 'all' 대비 1k −1.5 / 3k −2.8 / 5k −5.2 / **10k −3.4**pp.

**Variant divergence = 0 재확인**. Layer B (edge extension) · Layer C (spatial
propagation) 가 handoff/scene toggle 에 반응 안 함. 2026-04-21 세션 진단 그대로.

### 2.5 Scale degradation curve (baseline r@5)

```
 80% ──●───────────────────                    (1k)
 75% ──┤   ●───────────────                    (3k)
 70% ──┤   │   ●───────────                    (5k) ← bar 아래로 진입
 65% ──┤   │   │   ●───────                    (10k)
       1k  3k  5k  10k
```

1k→10k 에서 r@5 −14.1pp, MRR −0.200. **bar 70% 가 5k 부근에서 깨짐**.
halo clip 으로는 복구 불가.

---

## 3. 해석 — Path decision 기여도

### 3.1 A1 은 QA 회귀 대응책으로는 유효

- halo clip 은 scene citation 블록 크기를 직접 줄임 (shards avg 25.1 → 13.1 at 10k).
- LLM attention budget 관점에서 citation 길이가 짧아지면 Missing 개선 기대 가능.
- 단, 이 가설은 QA ablation 재측정 ($1.32 / 4분) 로 확인해야 직접 증거. 이번
  Track 1 에선 retrieval-only 측정이라 **간접**.

### 3.2 DOSI 의 공간 구조는 현재 retrieval 에 net-negative

- 모든 scale 에서 sceneOn+anchor < baseline 재현. 즉 scene 기반 확장 + anchor
  handoff 가 BM25 만으로 잡은 답을 희석함.
- Layer B/C 가 dead 라 구조가 기여 없이 비용만 있음.
- CROSS-SESSION-NOTE §A 의 "BM25 자체가 이미 hit@5 90%" 문장이 1k 에서는
  맞고 (80.0%), 10k 까지 scale 하면 66% 로 떨어지는데 DOSI 가 이를 보완 못함.

### 3.3 Path decision 에 주는 함의

**Path α (DOSI-full)** 을 유지하려면:
- Layer B/C 부활이 **필수** (E 진단 → 구현). 현재 상태로는 DOSI 의 "spatial
  structure 가 scale-robust" 주장이 반증.
- Recall 70% bar 를 5k 에서 복원해야 10k 도달 가능.
- BM25 side tuning (IDF, stopword, cross-session edge) 도 후보.

**Path β (DOMO lite)** 선택 시:
- DOSI 의 spatial machinery (Layer B/C, street, halo) 를 전부 옵션으로 내리고
  "scene 그룹핑 prompt layout + BM25 + scene citation (halo clipped)" 만 유지.
- Λ1 halo clip 은 β 경로에서도 유용 (citation 사이즈 bounded).
- MOIM 이 scene/shard 조립을 담당하고 DOSI 는 shard 저장 + 검색 + 레이아웃만.

**의사결정 criterion 재정의**: 기존 kill criterion 은 "Layer B/C fix 2일 · 기대
+3pp recall" 였으나, 오늘 데이터로 보면 **bar 70% 복원에 필요한 retrieval gain
≥ 4pp at 10k**. B/C 단독으로 그만큼 나올 수 있는지 E 진단이 결정.

---

## 4. 재현 커맨드

```bash
export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/mitm-proxy-ca.pem
export NODE_OPTIONS='--import ./_proxy-setup.mjs'
source .env.local
export DOSI_DOMAIN_INFERENCE=keyword

# halo=10 (새 default) · 4 scale
for S in 1k 3k 5k 10k; do
  DOSI_SCENE_HALO_TOPK=10 \
    npx tsx src/test-retrieval-scale.ts --scale $S --mode keyword \
      --persist /tmp/track1/${S}-k10 --topk 10 --all-variants \
      > /tmp/track1/logs/${S}-k10.log 2>&1
done

# halo=0 (ablation, pre-clip 비교)
for S in 1k 3k 5k 10k; do
  DOSI_SCENE_HALO_TOPK=0 \
    npx tsx src/test-retrieval-scale.ts --scale $S --mode keyword \
      --persist /tmp/track1/${S}-k0 --topk 10 --all-variants \
      > /tmp/track1/logs/${S}-k0.log 2>&1
done
```

---

## 5. 건드린 파일 / 결과물

- `src/engine.ts` · materializeScenes 에 halo Top-K clip + env.
- `src/test-retrieval-scale.ts` · `3k`/`5k` scale 추가 (Args 타입 + SCALE_TO_SESSIONS).
- `docs/SESSION-2026-04-24-track1.md` (이 문서).
- Results: `benchmark/results/scale/scale-{1k,3k,5k,10k}-keyword-{baseline,sceneOn,sceneOn+anchor,anchor}-2026-04-24T*.json`.
- Logs: `/tmp/track1/logs/*.log`.

---

## 6. 다음 작업 (순서)

1. **A1 commit** (이 세션) + NEXT-SESSION doc 갱신.
2. **Path β handoff prompt 작성** (이 세션 · 별도 세션용 프롬프트).
3. 다음 세션 — **E 진단** (Layer B/C 왜 dead 인가 코드 추적) 또는 **BM25 scale
   tuning** (stopword, IDF smoothing, cross-session edge weight). 결과에 따라
   Path α/β 확정.
4. 별도 세션 — **QA ablation 재측정** (halo clip 효과를 LLM pipeline 에서 확증).
   cg=scene + cg=street × halo=0/10. 60Q × $1.32 × 4 조합 = ~$5.3.
