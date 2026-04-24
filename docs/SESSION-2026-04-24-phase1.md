# Phase 1 · Fix 1 (scenePropagation unfreeze) + Fix 4 (street variant) 측정

> 2026-04-24 · `docs/E-DIAGNOSIS-LAYER-BC.md` §5 의 Phase 1 실행 결과.
> 목적: 저비용 fix 2 개로 현 코드 안의 **숨은 upside** 확인.
> LLM 비용 0. 측정 시간 ~20분.

## 0. 결론 (TL;DR)

**Phase 1 에서 기대했던 숨은 upside 없음.** Fix 1 · Fix 4 조합 r@5 Δ @10k = 0 ~ −0.7pp.

- **Fix 1 (scenePropagation=1hop unfreeze)**: 10k 에서 첫 측정 가능한 Δ 나옴 —
  baseline **−0.7pp** / anchor **−3.8pp**. 전부 negative. latency 2-3x 증가
  (9ms → 25ms). 2026-04-18 세션의 "off best" 결정 **재현**.
- **Fix 4 (handoffMode='street' variant)**: 전 scale 에서 baseline 과 거의 동일.
  halo clip (86a9a60) 덕에 이전의 street regression 없음. 다만 positive 도 없음.

**함의**: E 진단의 kill criterion ("Fix 1/2/4 합산 r@5 Δ @10k < +3pp → Fix 3 강행")
기준으로 **Fix 3 (shard-level edge traversal) 강행 조건 확정**.

---

## 1. 측정 구성

- 코드 변경: `src/test-retrieval-scale.ts::VARIANTS` 에 `{ label: 'street',
  includeSceneShards: true, handoffMode: 'street' }` 추가 (2 LOC).
- 실험: 4 scale (1k/3k/5k/10k) × 2 scenePropagation (off · 1hop) × 5 variant = 40 측정.
- env: `DOSI_SCENE_PROPAGATION=off|1hop`, 나머지는 default (halo_topk=10 · cg=scene).
- 데이터: LongMemEval s_cleaned · keyword domain inference.

## 2. 결과

### 2.1 정리 표 (중복 제거, 각 scale × sp 별 5 variant)

| Scale | sp | variant | r@1 | r@5 | r@10 | MRR |
|---|---|---|---|---|---|---|
| **1k** | off | baseline | 64.6% | 80.0% | 84.6% | 0.722 |
|  |  | sceneOn | 64.6% | 80.0% | 84.6% | 0.722 |
|  |  | sceneOn+anchor | 64.6% | 78.5% | 83.1% | 0.715 |
|  |  | anchor | 64.6% | 78.5% | 83.1% | 0.715 |
|  |  | **street** | 64.6% | 80.0% | 83.1% | 0.721 |
|  | 1hop | baseline | 64.6% | 80.0% | 84.6% | 0.720 |
|  |  | street | 63.1% | 80.0% | 83.1% | 0.713 |
| **3k** | off | baseline | 49.5% | 77.1% | 82.6% | 0.616 |
|  |  | **street** | 49.5% | 78.0% | 82.6% | 0.617 |
|  | 1hop | baseline | 48.6% | 77.1% | 82.6% | 0.611 |
|  |  | street | 49.5% | 77.1% | 82.6% | 0.618 |
| **5k** | off | baseline | 42.5% | 69.0% | 75.9% | 0.538 |
|  |  | anchor | 43.7% | 63.8% | 71.8% | 0.530 |
|  |  | **street** | 42.0% | 69.0% | **77.0%** | 0.537 |
|  | 1hop | baseline | 43.1% | 69.5% | 75.9% | 0.540 |
|  |  | anchor | 44.3% | 64.4% | 71.3% | 0.530 |
|  |  | street | 43.1% | 69.0% | 75.3% | 0.539 |
| **10k** | off | baseline | 40.9% | 66.3% | 74.0% | 0.522 |
|  |  | anchor | 40.9% | 66.3% | 74.0% | 0.522 |
|  |  | **street** | 40.9% | 66.3% | 74.0% | 0.522 |
|  | 1hop | baseline | 40.9% | 65.6% | 74.0% | 0.521 |
|  |  | anchor | 42.7% | **62.5%** | 70.0% | 0.516 |
|  |  | street | 40.9% | 65.6% | **74.3%** | 0.521 |

### 2.2 Δ 테이블 (sp=1hop 대비 sp=off)

| Scale | baseline r@5 Δ | anchor r@5 Δ | street r@5 Δ | 최악 | 비고 |
|---|---|---|---|---|---|
| 1k  | 0 | 0 | 0 | 0 | latency +0 |
| 3k  | 0 | 0 | 0 | 0 | latency +0 |
| 5k  | +0.5pp | +0.6pp | 0 | +0.6pp | noise 내 |
| 10k | **−0.7pp** | **−3.8pp** | −0.7pp | **−3.8pp** | **latency 9→25ms (2.7x)** |

### 2.3 street variant Δ (baseline 대비, 같은 sp)

| Scale | sp=off Δ | sp=1hop Δ |
|---|---|---|
| 1k  | 0 (r@5) · −1.5pp (r@10) | 0 (r@5) · −1.5pp (r@10) |
| 3k  | +0.9pp (r@5) · 0 (r@10) | 0 (r@5) · 0 (r@10) |
| 5k  | 0 (r@5) · **+1.1pp (r@10)** | −0.5pp (r@5) · −0.6pp (r@10) |
| 10k | 0 (r@5) · 0 (r@10) | 0 (r@5) · +0.3pp (r@10) |

→ street variant 은 **baseline 과 통계적으로 구분 안 되는 수준**. halo clip 덕에
regression 도 없고, halo 제공 shard 도 retrieval 기여 없음.

## 3. 해석

### 3.1 Fix 1 (scenePropagation=1hop) — 왜 안 먹히나

- 1k/3k/5k: sp on/off 결과 거의 완전 동일 → propagation block (engine.ts:2054) 이
  거의 no-op. 이유 추정:
  (a) `clusterAdj.size` 가 small-scale 에서 sparse (cutoff 0.10 너무 빡빡).
  (b) propagated shards 의 score 가 `minSeedScore * 0.1~0.3` 수준 — 상위 topK 에
      들어가기 전에 잘려나감.
- 10k 에서만 1hop 이 활성화되면서 **recall 감소 + latency 3x** 관측. 즉 propagated
  후보가 들어오긴 하는데 **real answer 를 밀어내는 distractor** 역할. "spatial
  propagation adds useful context" 가설 **기각** (이 구현 형태에서는).
- latency 증가는 `_getAdjacentClusters` + propagated shard BFS 비용.

**결론**: 2026-04-18 의 "scenePropagation=off best" 결정 **10k 에서 재현**. 현
구현 (scene-level Jaccard adjacency) 로는 propagation 의 positive 측면을 실측할 수
없음. Fix 1 는 unfreeze 시도 기각.

### 3.2 Fix 4 (handoffMode='street') — 왜 neutral 인가

- 'street' 는 scope filter (seed 의 street scope 내 BM25 재랭킹). seed 가 이미
  자기 street 안에 있으면 filter 효과 0.
- halo clip (k=10) 이후 street 의 citation 크기는 작아졌지만, **retrieval candidate
  구성**에서는 여전히 halo shard 들을 scope 에 포함. 즉 halo clip 은 prompt 에만
  영향, scope 에는 영향 없음.
- scope filter 자체가 seedCandidates 를 줄이기만 하므로 recall 상한 = BM25 recall.

**결론**: street 는 baseline 과 실질 동등. halo clip + street 조합은 **citation
렌더링 용도**로는 유효 (QA pipeline 에서 확인 필요) · pure retrieval 지표는 baseline
과 동일.

### 3.3 Layer B 진단 재확인

Phase 1 의 실측 데이터가 E 진단 §2-§3 의 코드 추적 결론을 **강화**:

- scene-level propagation (현 구현) 은 10k 에서 active 하지만 **negative**.
- 즉 "현 코드 안에서 숨은 upside 가 있을 것" 이라는 Phase 1 가설이 증거 없음.
- 설계 의도의 Layer B (shard-level edge traversal) 는 **Phase 3 Fix 3 으로 정식
  구현해야** 실증 가능.

### 3.4 10k 에서 70% bar 까지 gap

현 시점 baseline r@5 @10k = 66.3%. bar 70% 까지 **+3.7pp** 부족.
Fix 1 은 negative, Fix 4 는 neutral, Fix 2 (rerank weight tuning) 의 천장은
내부 knob 튜닝이라 **realistic 상한 +2~3pp**. 합쳐도 bar 간신히 닿을지 불확실.

**Fix 3 (shard-level edge traversal) 이 bar 돌파의 핵심 후보**.

## 4. 다음 단계 (권고)

### Option 1 · Fix 2 먼저 (보수적)

- Layer C rerank weight 상향 + districtMode='similarity' 실험. 반일.
- 기대 +1~3pp. 10k bar 에 못 닿을 가능성.
- 장점: 저비용 · 새 코드 없음.

### Option 2 · Fix 3 직행 (설계 의도)

- Shard-level edge traversal 구현. resolveContext 에 새 블록.
- 기대 +2~10pp (큰 불확실성). scale-robust claim 실증 경로.
- 1-2일 구현 + 측정.

### Option 3 · Fix 2 + Fix 3 병렬

- Fix 2 (반일) 로 내부 knob 천장 먼저 확인. 그 후 Fix 3.
- Fix 2 결과가 이미 +3pp 이상이면 Fix 3 착수 전 재평가.

### 제 추천 · Option 3 중 Fix 2 우선

논거: Fix 2 는 코드 이미 있고 env 조정만. 반일 안 됨. 결과 보고 Fix 3 scope 조정
가능. Fix 2 가 예상보다 강하면 Fix 3 의 "expected gain" 추정치가 낮아지고, 약하면
Fix 3 필요성이 더 명확해짐. 어느 쪽이든 Fix 3 설계 입력으로 작용.

---

## 5. 재현 커맨드

```bash
export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/mitm-proxy-ca.pem
export NODE_OPTIONS='--import ./_proxy-setup.mjs'
source .env.local
export DOSI_DOMAIN_INFERENCE=keyword

for SP in off 1hop; do
  for S in 1k 3k 5k 10k; do
    DOSI_SCENE_PROPAGATION=$SP \
      npx tsx src/test-retrieval-scale.ts --scale $S --mode keyword \
        --persist /tmp/phase1/${S}-sp-${SP} --topk 10 --all-variants \
        > /tmp/phase1/logs/${S}-sp-${SP}.log 2>&1
  done
done
```

## 6. 건드린 파일 / 결과물

- `src/test-retrieval-scale.ts` · VARIANTS 에 'street' 추가.
- `docs/SESSION-2026-04-24-phase1.md` (이 문서).
- Results: `benchmark/results/scale/scale-*-2026-04-24T{07:30+}*.json` (40 개).
- Logs: `/tmp/phase1/logs/{1k,3k,5k,10k}-sp-{off,1hop}.log`.
