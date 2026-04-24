# Phase 3 · Fix 3 shard-level edge traversal (Layer B 정식 구현)

> 2026-04-24 · `docs/E-DIAGNOSIS-LAYER-BC.md` §5 의 Fix 3 최종 구현 + 측정.
> 목적: 설계 의도의 "edge extension" 을 shard-level 로 구현해서 candidate pool
> 확장으로 r@5 bar 돌파 가능성 탐색. LLM 비용 0.

## 0. 결론 (TL;DR · 중요)

**Fix 3 구현 성공했으나 가설 기각**. edge-extension 이 mechanically 동작 (candidate
pool 에 shards 추가) 하지만 **retrieval 품질 개선 없음**. aggressive weight 에서는
**regression** 발생.

핵심 깨달음: **현 edge 구조 (`buildCrossShardEdges` · shared-token 기반) 는 BM25
신호의 부분집합**. edge-reachable 하지만 BM25 top-30 에 없는 shard 는 "token 은
겹치지만 query 와 무관한" 것. 이런 shard 를 candidate 에 밀어넣으면 실제 BM25 정답을
밀어내는 **noise 효과**.

→ Layer B 가 dead 인 근본 이유는 **코드가 없어서** 가 아니라 **edge 구조가 이미
BM25 에 흡수돼 있어서** 새 정보 없음. 설계를 코드로 옮긴다고 해결 안 됨.

---

## 1. 구현 (engine.ts ~80 LOC)

### 1.1 Env knobs

```ts
DOSI_EDGE_EXTENSION          : 'off' | '1hop'          (default 'off')
DOSI_EDGE_EXTENSION_TOPK     : per-seed top-K (default 10)
DOSI_EDGE_EXTENSION_WEIGHT   : propScore = minSeedScore × weight (default 0.3)
DOSI_EDGE_EXTENSION_MIN_W    : edge weight 최소 임계 (default 1.0)
```

### 1.2 로직 (scene propagation block 다음)

```
1. seedShardIds = candidateShards 의 shardId 집합
2. edges 순회 · src/dst shard 로 변환 (nodeToShard map) · cross-shard 만
3. per-seed reached shards 집계 (weight 합산)
4. per-seed top-K 필터
5. globally dedup + weight sum
6. 각 reached shard 를 propScore = minSeedScore × weight 로 candidate 에 추가
```

Time complexity: O(|edges| + |reached|·log). 10k 에서 ~85k edges → sub-ms.

## 2. 측정 결과

### 2.1 1k scale

모든 weight 조합에서 **baseline 과 동일**:
- 1k baseline r@5=80.0% r@10=84.6%
- 1k edge-ext 1hop w=0.3: 80.0% / 84.6% (0 변화)

`[dosi-debug]` 출력 보면 per-query 1-3 개 shard 가 추가되긴 함. 하지만 BM25 hit@5=80%
인 상황에서 gold 는 이미 seed 에 있고, 추가된 shard 는 tail 로 밀림 → 영향 0.

### 2.2 10k scale · weight 스윕

| 설정 | baseline r@5 | baseline r@10 | street r@5 | street r@10 | sceneOn+anchor r@5 |
|---|---|---|---|---|---|
| off (default) | 65.9% | 74.0% | 65.9% | 74.0% | 62.5% |
| 1hop w=0.3 | 65.9% | 74.0% | 65.9% | **74.3%** | 62.5% |
| 1hop w=0.7 | 65.9% | 74.0% | 65.9% | 74.0% | 62.5% |
| **1hop w=2.0** | **65.0%** | **73.4%** | 65.6% | 73.7% | **61.3%** |

Δ vs off:

| 설정 | baseline Δ r@5 | baseline Δ r@10 | anchor Δ r@5 |
|---|---|---|---|
| w=0.3 | 0 | 0 | 0 |
| w=0.7 | 0 | 0 | 0 |
| **w=2.0** | **−0.9pp** | **−0.6pp** | **−1.2pp** |

### 2.3 Latency

- off: p95 ~23ms
- 1hop w=0.3: p95 ~26ms (+3ms)
- 1hop w=0.7: p95 ~29ms (+6ms)
- 1hop w=2.0: p95 ~28ms

edge 순회 자체 비용은 작음 (~3ms).

## 3. 해석 — 왜 실패했나

### 3.1 메카닉 vs 실효

- edge-extension 이 **작동함**: per-query 몇 개 shard 가 추가됨.
- 하지만 추가된 shard 가 **올바른 방향 (gold 회복)** 이 아님.
- w=0.3/0.7: 추가 shard 가 top-K 에 도달 못 해 Δ=0.
- w=2.0: 추가 shard 가 top-K 침투 → **real gold 를 밀어냄** → regression.

### 3.2 Edge 구조의 근본 한계

`buildCrossShardEdges` 의 edge 정의:
- cross-shard edges = "한 단어가 두 shard 의 노드에 등장 (shared-token)"
- weight = shared token 개수 기반

즉 **edge-reachable ≈ vocabulary-overlapping**. 이건:
- BM25 가 이미 스코어링하는 신호와 **거의 같음**
- edge-reachable 하지만 BM25 top-30 에 없는 shard = "token 은 겹치지만 query 와
  pattern 맞지 않는" shard (예: 같은 단어 다른 의미, stopword-ish 겹침)
- 이런 shard 를 추가해봤자 noise

### 3.3 Layer B dead 의 재해석

E-진단 §2.2 에서 "edge-level Layer B 가 코드에 없음" 이라고 진단했으나, Fix 3 에서
코드를 만들어 측정해보니 **edge 구조 자체가 이미 BM25 에 흡수돼 있어서 새 정보
없음** 이 진짜 원인. 설계를 코드로 옮긴다고 해결 안 되는 문제.

Layer B 가 진짜로 기여하려면:
- **Semantic edges** (embedding cosine / LLM-judged relatedness) — token overlap 과
  독립적 신호
- **Cross-domain edges** (다른 domain 이지만 같은 entity 공유)
- **Temporal edges** (같은 session 안 인접)
- 이런 **BM25 와 직교** 한 신호가 있어야 pool 확장의 upside 가 생김.

현 DOSI 의 `buildCrossShardEdges` 는 **shared-token 계열** 하나만. 즉 edge 축이
빈곤. 이게 bottleneck.

## 4. Fix 3 의 실제 가치 (negative 지만)

### 4.1 설계 의도의 구현 완료

- 설계에서 말하던 "Layer B = edge extension" 이 현재 코드에 **존재하는 형태** (env
  off default) 로 탑재됨. 향후 semantic edges 가 도입되면 이 블록이 활성화되어 기여
  가능.
- 현재는 default off 로 유지 (실효 0 + aggressive 시 regression).

### 4.2 **Layer B 방향 재설계 지점 확보**

- 단순히 "Layer B 구현 안 됨" 에서 "Layer B 의 edge 축이 BM25 와 중복이라 실효 없음"
  으로 문제 진단이 **한 단계 더 깊어짐**.
- 해결 방향: edge 축 자체를 BM25 와 직교하게 재설계 (임베딩 · LLM · temporal).

## 5. Phase 1+2+3 합산 · kill criterion 재검토

| Fix | r@5 Δ @10k | 상세 |
|---|---|---|
| Fix 1 (scenePropagation unfreeze) | −0.7 ~ −3.8pp | propagation 이 distractor 유입 |
| Fix 2 (rerank weight scaling 5x) | −0.6 ~ +0.4pp | rerank 는 pool 내 순서만 |
| Fix 3 (edge extension, 이 세션) | 0 ~ −0.9pp | edge 구조가 BM25 와 중복 |
| Fix 4 (street variant) | 0 | halo clip 후 neutral |
| **합산** | **≤ 0pp · worst −5pp** | r@5 bar 복구 경로 없음 |

**Phase 1+2+3 다 소진 후 r@5 @10k 개선 0**. 현 DOSI 구조로는 설계 의도 ("공간 구조가
scale-robust") 실증 불가능. 새 개선 경로:

1. **Edge 축 재설계** — embedding-based / LLM-based edges. 1-2주 작업. 근본.
2. **BM25 자체 튜닝** — IDF smoothing, stopword, query rewriter 강화. 반~1일. DOSI 와
   는 별개.
3. **LongMemEval 말고 semantic-cross-session 기반 bench 로 전환** — DOSI 의 design
   intent 에 맞는 query set 확보. 시간 큼.
4. **DOMO lite 선언** — 현 DOSI 를 "BM25 + scene grouping prompt" 로 고정, INSITE
   출시에 집중. 성능 개선보다 product-market fit 우선.

## 6. 다음 권고 (research advisor 관점)

지금까지 실험이 보여준 사실:
- **공간 구조 (street · scene) 가 LongMemEval 에서 retrieval 에 기여 0**. Fix 1+2+3+4
  전부 합쳐도 r@5 Δ ≤ 0.
- DOSI 의 "scale-robust spatial memory" 주장은 현 코드 + 현 bench 에서 **empirical
  증명 불가능**.

연구 축에서 선택지:
- **A (근본)**: edge 구조 재설계 (embedding/LLM edges). 1-2주 engineering. 성공률 불확실.
- **B (우회)**: 다른 bench (cross-domain · cross-session semantic query) 에서 DOSI
  유리성 증명. bench 구축 시간 큼.
- **C (실용)**: DOSI 의 증명된 value (scene prompt layout · halo clip · citation
  organization) 만 유지하고 제품 출시 우선. Path β / DOMO lite 방향.

제 추천 (research advisor + commercial SaaS 맥락):
- 단기 (1-2주): C 로 집중. INSITE + DOMO lite 출시 확정짓고 user traction 확보.
- 중기 (3-6주): A 와 B 를 병렬 실험. A 가 성공하면 full DOMO · 실패하면 C 유지.
- 어느 쪽이든 **Layer B dead 의 근본 원인 (edge 축 빈곤)** 문서화는 완료. 다음 설계
  iteration 의 입력.

## 7. 건드린 파일 / 결과물

- `src/engine.ts` · 4 개 env 선언 + resolveContext 에 edge-extension block ~80 LOC.
- `docs/SESSION-2026-04-24-phase3.md` (이 문서).
- Results: `benchmark/results/scale/scale-{1k,10k}-keyword-*-2026-04-24T09-*.json`.
- Logs: `/tmp/fix3/logs/{1k,10k}-ext-{off,1hop-w*}.log`.

## 8. 재현 커맨드

```bash
export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/mitm-proxy-ca.pem
export NODE_OPTIONS='--import ./_proxy-setup.mjs'
source .env.local
export DOSI_DOMAIN_INFERENCE=keyword

# baseline (off)
npx tsx src/test-retrieval-scale.ts --scale 10k --mode keyword \
  --persist /tmp/fix3/10k-ext-off --topk 10 --all-variants

# 1hop weight sweep
for W in 0.3 0.7 2.0; do
  DOSI_EDGE_EXTENSION=1hop DOSI_EDGE_EXTENSION_WEIGHT=$W \
    npx tsx src/test-retrieval-scale.ts --scale 10k --mode keyword \
      --persist /tmp/fix3/10k-ext-w$(echo $W | tr -d .) --topk 10 --all-variants
done
```
