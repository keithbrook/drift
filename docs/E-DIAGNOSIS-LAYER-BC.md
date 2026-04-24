# E 진단 · Layer B/C 왜 dead 인가 · 설계 vs 코드 gap

> 2026-04-24 작성. Path α "DOSI 를 설계된 방향대로 구현" 의 전제 작업.
> 구현 아니라 **진단**. 코드 추적 + 기존 측정 결과 (2026-04-21 variant-divergence,
> 2026-04-24 scale curve) 기반. LLM 비용 0.

## 0. TL;DR

**Layer B (edge extension) 와 Layer C (spatial propagation) 가 dead 인 이유는
한 가지 버그가 아니라 세 가지 중첩된 gap**:

| # | Gap | 결과 |
|---|-----|------|
| G1 | **Edge-level Layer B 가 코드에 없음**. `buildCrossShardEdges` 가 만든 shard-shard edges 는 ingest 시점의 `clusterAdj` (Jaccard) · `streetAdj` 구축에만 쓰이고, resolveContext retrieval 시점엔 raw edges 를 traverse 하는 경로 0. | 설계된 "shard → edge → 인접 shard 활성화" 가 **구현되지 않음** |
| G2 | **Scene-level 대체 구현 (clusterAdj 기반 propagation) 은 `scenePropagation='off'` default 로 꺼져있음**. γ handoff (2119) · 직접 propagation (2054) 양쪽 다 `hops=0` 으로 no-op. | Layer B 축소판조차 **frozen OFF** |
| G3 | **Layer C (street/district) 는 rerank 축 weight 가 너무 작음**. street coherence: 최대 +0.15점. districtMode='off' 로 district 축 자체 차단. magneticContext 는 prompt hint 전용이라 ranking 에 영향 0. | Layer C 가 **ranking 에 변별력 없음** |

**결론**: 현재 DOSI retrieval 은 Layer A (BM25 + 약한 scene scope filter) 만 ranking 에
기여. Layer B/C 는 **(a) 구현되지 않았거나 (b) frozen off 거나 (c) weight 너무 작아
효과 관측 안 됨**. "spatial structure 가 scale-robust retrieval" 주장이 실증 안 되는 건
설계 실패가 아니라 **구현이 아직 설계를 따라가지 않은 상태**.

---

## 1. 설계 의도 재확인 (ARCHITECTURE.md · 기능명세)

ARCHITECTURE §1 인지 모델 4 계층:
- shard 직접 처리 (now 눈 앞의 것)
- scene 앵커링 (무슨 맥락인지 아는 것)
- scene 조회 (메모/다이어리 꺼내기)
- 공간 힌트 (옆에 두고 참고)
- 소문 (하위 layer 간접 신호)

각 shard 가 공간 분해/배치 되면서 scene · street · district 계층이 형성되고,
**검색 시 세 layer 가 병렬로 랭킹에 기여**해야 "flat BM25 보다 scale-robust" 를
달성하는 구조.

기대되는 retrieval 경로:
1. seed = BM25 match
2. extend = seed 에서 edge 로 닿는 shards 가산 (Layer B)
3. spread = seed 의 street/district 인접 공간으로 확장 (Layer C)
4. rerank = 세 경로의 후보를 통합 점수로 재정렬

## 2. 실제 코드 동작 (`src/engine.ts::resolveContext`)

### 2.1 Layer A — BM25 seed (작동)

```
①  seedCandidates = searchShardsOnly(query, topK*3)       // 2015-2027
```

BM25 (또는 쿼리 rewriter 있으면 multi-query) 로 후보 `topK*3` 개 확보.
`scoreByShardId` map 에 점수 저장. 이후 모든 경로의 시작.

### 2.2 Layer B 의 실제 모습

두 갈래로 **스캔**한 결과:

#### (a) 직접 propagation block · line 2054-2094

```ts
if (this.scenePropagation !== 'off' && this.clusterAdj.size > 0) {
  ...
  const hops = this.scenePropagation === '2hop' ? 2 : 1;
  const adjacentClusters = this._getAdjacentClusters(seedClusters, hops);
  ...
  candidateShards = [...seedCandidates, ...propagated];
}
```

- **scenePropagation='off'** default → entire block skipped.
- scene-level 확장이지 shard-level edge traversal 아님.

#### (b) γ handoff block · line 2119-2180

```ts
if ((handoffMode === 'beta' || handoffMode === 'gamma') && this.clusterAdj.size > 0) {
  ...
  const hops = this.scenePropagation === '2hop' ? 2
            : this.scenePropagation === '1hop' ? 1 : 0;
  const adjacentClusters = hops > 0
    ? this._getAdjacentClusters(seedClusters, hops)
    : new Set<string>();                                   // ← hops=0 이면 ∅
  const activeClusters = new Set<string>([...seedClusters, ...adjacentClusters]);
  ...
  // γ: activeScopeShardIds 로 BM25 재랭킹 결과 필터
}
```

- `scenePropagation='off'` → hops=0 → adjacentClusters=∅
- activeClusters = seedClusters **only** (no propagation)
- γ 의 실질 효과: "BM25 top 을 seed 의 anchor cluster 안으로 필터". **propagation 아님**. 대부분 seed 가 이미 자기 cluster 안에 있어 필터 효과 거의 0.

#### (c) shard-shard edge traversal? **없음**

`buildCrossShardEdges()` (line 4048) 가 생성한 shard-shard edges 는 `store.getEdges()`
로 꺼낼 수 있지만, resolveContext 내부에서 seed 에서 시작해 edges 를 따라 k-hop BFS 로
이웃 shard 를 가산하는 경로 **0개**. edges 는 `rebuildSpatial` 중 `clusterAdj` (token
Jaccard) · `streetAdj` 계산에만 사용.

→ **설계된 Layer B "edge extension" 은 구현되지 않았고, scene-level 로 추상화된
구현조차 frozen OFF 상태.**

### 2.3 Layer C 의 실제 모습

street/district 신호가 resolveContext 어디에서 쓰이는지 추적:

#### (a) `effectiveStreetCount` · line 2253-2261

```ts
const effectiveStreetCount = new Map<string, number>();
for (const [st, cnt] of streetCount.entries()) {
  effectiveStreetCount.set(st, (effectiveStreetCount.get(st) ?? 0) + cnt);
  const neighbors = this.streetAdj.get(st);
  if (neighbors) {
    for (const nst of neighbors) {
      effectiveStreetCount.set(nst, ... + cnt * 0.5);      // 인접 street propagation
    }
  }
}
```

인접 street 에 0.5 배율로 활성화 전파. 이 값이 **rerank 축 1 (공간 coherence)** 에 공급.

#### (b) Rerank 축 1 · line 2287-2295

```ts
if (this.rerankCoherenceOn && hasSpatial) {
  const st = this.shardToStreet.get(hit.shardId);
  if (st) {
    const density = effectiveStreetCount.get(st) ?? 0;
    if (density >= 2) bonus += Math.min(density / candidateShards.length, 0.3) * 0.5;
  }
}
```

- 최대 bonus = **0.15 점** (0.3 × 0.5).
- BM25 점수 scale (수 ~ 수십) 대비 0.15 는 **rank 뒤집기 거의 불가**.
- `density >= 2` 조건이므로 sparse street 은 바로 cutoff.

#### (c) districtUnits · line 2553-2566

```ts
for (const hit of candidateShards) {
  const unitId = this.shardToDistrictUnit.get(hit.shardId);
  if (unitId) districtUnitCount.set(unitId, ... + 1);
}
```

- `districtMode='off'` default → `districtUnits` Map 이 비어있음 → `unitId` 는 undefined → `districtUnitCount` 항상 비어있음.
- 결과: `activeDistrictUnits = []` · district 축 신호 **0**.

#### (d) `magneticContext` · line 2570-2585

```ts
if (activeStreets.length > 0) {
  const adjStreets = this.streetAdj.get(activeStreets[0].streetId);
  if (adjStreets) {
    for (const adjSt of ... .slice(0, 3)) {
      magneticContext.push({...});
    }
  }
}
```

- 인접 street 의 member 를 prompt **힌트** 로 노출.
- **ranking 계산에 feed 안 됨**. 순전히 citation/prompt assembly 용.

→ **Layer C 는 "rerank 축 1 의 미미한 bonus (최대 0.15)" 한 포인트만 실질 기여.
magneticContext / districtUnits 는 prompt layer 만 만지고 ranking 영향 0.**

### 2.4 Variant divergence = 0 의 기계적 설명

| Variant | Retrieval 실체 |
|---|---|
| baseline (handoff='all', scene off) | seedCandidates (pure BM25) + rerank 5축 |
| sceneOn (handoff='all', scene on) | scene shards 포함 확장 but ranking 동일 (scene shards 도 BM25 점수로 들어옴) |
| sceneOn+anchor (handoff='anchor') | candidateShards → scene 대표 shard 로 교체. scene 수 적으면 anchor 로 축소 |
| anchor (handoff='anchor') | sceneOn+anchor 와 동일 (includeSceneShards 는 anchor 경로에 영향 없음) |

**네 variant 모두 scenePropagation='off' 공유** → Layer B 대체 구현도 전부 skip.
따라서 최종 ranking = BM25 seed + 약한 rerank bonus (동일 across variants).
Jaccard = 1.00 결과가 **코드 구조 상 불가피**.

## 3. `diag-variant-divergence` 측정 재확인

`src/diag-variant-divergence.ts` 의 Layer B 정의:
> "retrieved 노드 중 activatedScene 범위 밖이면서, activatedScene 노드에서 1-hop
> edge 로 도달 가능한 노드 수"

이 측정은 **retrieved results 가 edge 구조를 이용했는지 간접 관측**. avg=0 은
(a) retrieval 이 edge 를 아예 안 씀 **or** (b) edge-reachable shard 들이 BM25
우연 픽에 없었음 **둘 다** 의미 가능.

§2.2 의 코드 분석은 (a) 를 강하게 지지: **retrieval 에서 edge traversal 코드 0개**.
측정 자체 bug 아니라 **구조적으로 0 이 나올 수밖에 없는 상태**.

## 4. Scale degradation (Track 1 결과) 재해석

Track 1 에서 관찰한 baseline r@5 붕괴 (80 → 66) 은:
- BM25 본연의 scale degradation (noise/distractor ↑)
- **DOSI 가 이를 보완할 경로가 없음** — Layer B/C 가 dead 니까.

즉 "DOSI 가 BM25 보다 scale-robust" 주장을 뒷받침할 실증이 나오려면 **먼저 Layer B/C
가 ranking 에 기여하도록 구현** 되어야. 현재는 그 비교 자체가 불가능 (DOSI ≈ BM25).

## 5. Fix 경로 · 4 갈래

설계 의도 복원 순서로 제안. 비용/기대 gain 추정:

### Fix 1 · scenePropagation unfreeze 실험 (저위험 저수익)

- 변경: `DOSI_SCENE_PROPAGATION=1hop` env 로 돌려서 측정. 코드 변경 0.
- 기대 r@5 Δ: **−3 ~ +3pp** (2026-04-18 실험에서 'off' 가 best 로 선택된 근거 있음).
- 비용: scale curve 재측정 $0 + QA 선택적 $1.3.
- 가치: Layer B 의 scene-level 버전이 "진짜로 무효한지" 확정. 현 frozen 근거 재검증.
- **소요**: 0.5일.

### Fix 2 · Layer C rerank weight 상향 + districtMode on (중위험 중수익)

- 변경: `DOSI_RERANK_COHERENCE` weight 0.5 → 1.0~2.0, `DOSI_DISTRICT_MODE=similarity`.
- 기대 r@5 Δ: **+1 ~ +5pp**. Layer C 가 처음으로 ranking 에 변별력 있는 신호 줌.
- 비용: 코드 변경 ~20 LOC (weight constants → env param) + 측정.
- 가치: 쉬운 knob tuning. 첫 증거 확보.
- **소요**: 0.5일.

### Fix 3 · Shard-level edge traversal 구현 (Layer B 정식 구현) (고위험 고수익)

- 변경: resolveContext 에 새 코드 블록. seed shards 에서 `store.getEdges()` 로 k-hop BFS · 도달 shard 를 `propScore` 로 candidates 에 추가 (decay).
- 환경변수: `DOSI_EDGE_EXTENSION=off|1hop|2hop`, `DOSI_EDGE_WEIGHT=0.3`.
- 기대 r@5 Δ: **+2 ~ +10pp** (큰 불확실성). 10k scale 에서 특히 기대 — BM25 가 놓친 seed 와 graph-연결된 shards 를 줍는 효과.
- 비용: 새 코드 ~100 LOC + tune + 측정. 1-2일.
- 가치: **설계 의도의 Layer B 가 처음으로 실제 구현됨**. scale-robust 주장 실증 경로 1번.
- **소요**: 1-2일.

### Fix 4 · handoffMode='street' 를 variant 에 포함 (저위험 저수익)

- 변경: `test-retrieval-scale.ts` VARIANTS 에 `{ label: 'street', handoffMode: 'street', includeSceneShards: true }` 추가. 코드 이미 있음 (engine.ts line 2194).
- 기대 r@5 Δ: **−2 ~ +3pp**. halo clip 적용된 street scope filter 의 진짜 성능 측정.
- 비용: 2 LOC + scale curve 재측정.
- 가치: 이미 구현된 path 가 측정만 안 됐던 상태 해소.
- **소요**: 0.25일.

### 조합 추천

**Phase 1 (1일)**: Fix 1 + Fix 4 병행. 저비용 · 현 코드 안의 숨은 upside 확인.
**Phase 2 (1일)**: Fix 2. weight tuning 으로 Layer C 가 실제 variable 이 되는지.
**Phase 3 (2일)**: Fix 3. 설계 의도의 Layer B 정식 구현. Phase 1/2 결과가 얼마 이하면
이걸 반드시 해야 한다는 근거 확정 후 착수.

Total 4일 (순차) 또는 2일 (Phase 1/2 병렬 + Phase 3 순차).

## 6. 다음 단계 제안

1. 본 문서 commit.
2. Fix 1 (scenePropagation unfreeze) + Fix 4 (handoff=street variant 추가) 병행 실행 → scale curve 1k/3k/5k/10k 재측정.
3. Fix 2 (rerank weight) 을 Fix 1/4 결과 보고 착수 여부 결정.
4. Fix 3 (shard-level edge traversal) 는 Phase 1/2 gain 이 불충분할 때 착수. 결정 기준: "Fix 1/2/4 합산 r@5 Δ @10k < +3pp 면 Fix 3 강행".

## 7. 본 진단의 한계

- **측정 없이 코드 추적만** — "이 경로는 비활성 이므로 0" 을 가정. 실제 실행하면 다른 동작 가능 (희박하지만 0 은 아님).
- scenePropagation 과거 실험 결과 (2026-04-18 · off best) 의 환경이 지금과 다를 수 있음 (노드 수, halo clip 적용 전, 등). 재측정 필요.
- `clusterAdj` sparsity 직접 확인 안 됨 — `getSceneAdjStats()` 로 edges/components 확인 가능하나 이번 진단에선 스킵.
- Fix 3 의 "shard-level edge traversal" 은 설계 의도이지만 edge density/degree 분포에 따라 실효성 달라질 수 있음. 구현 전에 `store.getEdges()` 의 평균 degree · 연결 구조 분포 관찰 필요.

---

## 참조

- `src/engine.ts::resolveContext` (line 1986~)
- `src/engine.ts::materializeScenes` (line 1729~)
- `src/engine.ts::buildCrossShardEdges` (line 4048~)
- `src/diag-variant-divergence.ts` · `benchmark/results/diagnose/variant-divergence-10k.json`
- `docs/SESSION-2026-04-21-10k-revalidation.md` §2
- `docs/SESSION-2026-04-24-track1.md` §2.4 (variants 동일 · §3.2 DOSI net-negative)
- `ARCHITECTURE.md` §0 · §1 (설계 의도)
- `CROSS-SESSION-NOTE.md` §A, §B (검증 완료 항목 · 실패 확정 항목)
