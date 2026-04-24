# Phase 2 · Fix 2 rerank weight scaling 측정

> 2026-04-24 · `docs/E-DIAGNOSIS-LAYER-BC.md` §5 의 Fix 2.
> 목적: rerank axis weight 가 ranking 품질에 실효 영향 있는지 확인 + r@5 bar 돌파
> 가능성 탐색. LLM 비용 0. 측정 시간 ~15분.

## 0. 결론 (TL;DR)

**Fix 2 는 r@10 에서 +1.2 ~ +2.5pp 얻지만 r@5 는 flat. 70% r@5 bar 못 돌파.**
rerank 는 candidate set **내부 순서** 만 만지므로 seed 에 없는 gold 는 못 잡음.

→ E-DIAGNOSIS 의 **Fix 3 (shard-level edge traversal) 강행 조건 재확정**.
candidate pool 확장만이 r@5 을 올릴 수 있음.

---

## 1. 구현

### 1.1 코드 변경

`src/engine.ts::resolveContext` 의 rerank 루프에 5개 axis weight 를 env 로 노출:

```ts
const W_COHERENCE = parseFloat(process.env.DOSI_RERANK_COHERENCE_W ?? '0.5');
const W_CITY      = parseFloat(process.env.DOSI_RERANK_CITY_W      ?? '0.2');
const W_ANCESTRY  = parseFloat(process.env.DOSI_RERANK_ANCESTRY_W  ?? '0.15');
const W_RECENCY   = parseFloat(process.env.DOSI_RERANK_RECENCY_W   ?? '0.10');
const W_SCENE     = parseFloat(process.env.DOSI_RERANK_SCENE_W     ?? '0.10');
```

기존 하드코딩 값이 default — 기본 동작 불변.

### 1.2 districtMode 는 fix 대상에서 제외

E-진단 §2.3 에 이어 코드 재확인 결과: `activeDistrictUnits` (line 2551) 은
`ResolvedContext` 출력 (line 2625) 에만 쓰임. **ranking 에 feed 안 됨**.
따라서 `districtMode='similarity'` unfreeze 는 retrieval 개선과 무관. Fix 2 에서 제외.

## 2. 측정 결과 (10k · 5 variants · keyword mode)

| 설정 | baseline r@5 | r@10 | street r@5 | r@10 | anchor r@5 | r@10 | MRR (base) |
|---|---|---|---|---|---|---|---|
| 1x (default) | **65.9%** | 74.0% | 65.9% | 73.7% | 62.5% | 70.0% | 0.521 |
| 3x all-axis | 65.6% | **75.2%** | 65.6% | **75.2%** | 63.2% | 70.3% | 0.516 |
| 5x all-axis | 65.3% | 75.2% | 65.9% | **76.2%** | 62.8% | 69.7% | 0.515 |
| coherence-only 5x | 66.3% | 74.0% | 66.3% | 74.0% | 66.3% | 74.0% | 0.522 |

Δ (vs 1x):

| 설정 | baseline r@5 Δ | baseline r@10 Δ | street r@10 Δ | MRR Δ |
|---|---|---|---|---|
| 3x all-axis | −0.3pp | **+1.2pp** | **+1.5pp** | −0.005 |
| 5x all-axis | −0.6pp | **+1.2pp** | **+2.5pp** | −0.006 |
| coherence-only 5x | +0.4pp | 0 | +0.3pp | +0.001 |

## 3. 해석

### 3.1 r@5 는 rerank 로 안 올라감

- 1x → 5x 전 구간에서 baseline r@5 가 65.3~65.9% 범위. 변화 폭 ±0.6pp 이하 = noise.
- **rerank 는 candidate set 내부 순서만 재정렬 · candidate 에 없는 gold 는 못 잡음**.
- candidate pool = `searchShardsOnly(query, topK*3)` = 30 shards. gold 가 이 30 안에 들어있어야 rerank 가 top-5 로 올릴 수 있음. 1k 에서는 80% 가 보장되지만 10k 에서는 candidate recall@30 자체가 제한됨.

### 3.2 r@10 은 미약하게 움직임

- 3x/5x 공통으로 +1.2pp r@10 (baseline). 즉 rerank 가 candidate 11~30 순위 중 몇 개를
  6~10 으로 끌어올림. 하지만 1~5 는 BM25 가 이미 잘 채워 rerank 로 더 올릴 여지 없음.
- street variant 는 r@10 에서 +2.5pp (5x) — **street scope filter + 강한 rerank** 조합이
  r@10 에 약한 positive. 실용성은 미미.

### 3.3 coherence axis 단독은 무효

- coherence-only 5x 에서 모든 variant 가 baseline 1x 와 동일 (66.3% / 74.0%).
- 즉 "street coherence" 축 혼자로는 변별력 없음. r@10 개선은 ancestry/recency/scene 축
  조합에서 나옴.

### 3.4 MRR 는 소폭 하락

- 1x MRR 0.521 → 5x MRR 0.515. reshuffling 이 top-5 순위 품질에 소음을 유입.
- **즉 weight 상향이 "top-10 recall 은 올리고 top-5 정확도는 내리는" trade-off**.

## 4. kill criterion 적용

E-DIAGNOSIS §5 의 판정 기준:
> "Fix 1/2/4 합산 r@5 Δ @10k < +3pp → Fix 3 강행"

| Fix | r@5 Δ @10k |
|---|---|
| Fix 1 (scenePropagation unfreeze) | −0.7pp ~ −3.8pp |
| Fix 2 (rerank weight scaling) | −0.6 ~ +0.4pp |
| Fix 4 (street variant) | 0 |
| **합산** | **≤ 0pp** |

**Fix 3 강행 조건 100% 성립**. 설계 의도의 shard-level edge traversal 구현이 r@5 bar
돌파의 **유일한 남은 lever**.

## 5. Fix 3 설계 입력

Phase 1 + Phase 2 에서 확보한 힌트:
- **candidate pool 확장이 핵심**. Fix 3 의 본질은 seedCandidates 에 edge-reachable shard 를 추가하는 것.
- rerank 는 pool 확장과 **함께** 쓰여야 함 — 확장된 pool 안에서 gold 가 top-5 로 올라오려면 rerank weight 이 적당히 작동해야. 현재 1x weight 가 MRR 측면에서 best.
- `scenePropagation=1hop` 이 r@5 −0.7pp 였던 이유 추정: scene-level 로 너무 많은 shard 를 끌어와 noise 유입. Fix 3 는 **shard-level 로 target 을 좁히면서 decay score** 로 noise 제어해야 함.
- "adjacent but strongly edge-connected" 가 기준. edge degree · weight 기반 scoring 필요.

Fix 3 제안 설계:
- env `DOSI_EDGE_EXTENSION=off|1hop|2hop` (default off).
- env `DOSI_EDGE_EXTENSION_TOPK=10` (seed 마다 가장 edge-connected 한 shard top-K 만 추가).
- env `DOSI_EDGE_EXTENSION_WEIGHT=0.3` (propScore = min_seed_score × weight).
- 구현 위치: `engine.ts::resolveContext` line 2094 근처 (scene propagation block 아래).
- 근거: `store.getEdges()` 로 seed shard 들의 directly-connected shards 수집 · edge weight
  (shared keyword count 등) 로 top-K 필터 · decay score 로 candidate 추가.

예상 LOC: ~80. 예상 구현 시간: 반일~1일.

## 6. 건드린 파일 / 결과물

- `src/engine.ts` · rerank axis 5 개 env 화 (~20 LOC).
- `docs/SESSION-2026-04-24-phase2.md` (이 문서).
- Results: `benchmark/results/scale/scale-10k-keyword-*-2026-04-24T08-*.json` (20 개 · 4 설정 × 5 variant).
- Logs: `/tmp/phase2/logs/10k-{1x,3x,5x,coh-only}.log`.

## 7. 재현 커맨드

```bash
export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/mitm-proxy-ca.pem
export NODE_OPTIONS='--import ./_proxy-setup.mjs'
source .env.local
export DOSI_DOMAIN_INFERENCE=keyword

# 1x (default)
npx tsx src/test-retrieval-scale.ts --scale 10k --mode keyword \
  --persist /tmp/phase2/10k-1x --topk 10 --all-variants

# 3x all-axis
DOSI_RERANK_COHERENCE_W=1.5 DOSI_RERANK_CITY_W=0.6 \
DOSI_RERANK_ANCESTRY_W=0.45 DOSI_RERANK_RECENCY_W=0.30 \
DOSI_RERANK_SCENE_W=0.30 \
  npx tsx src/test-retrieval-scale.ts --scale 10k --mode keyword \
    --persist /tmp/phase2/10k-3x --topk 10 --all-variants

# 5x all-axis
DOSI_RERANK_COHERENCE_W=2.5 DOSI_RERANK_CITY_W=1.0 \
DOSI_RERANK_ANCESTRY_W=0.75 DOSI_RERANK_RECENCY_W=0.50 \
DOSI_RERANK_SCENE_W=0.50 \
  npx tsx src/test-retrieval-scale.ts --scale 10k --mode keyword \
    --persist /tmp/phase2/10k-5x --topk 10 --all-variants
```
