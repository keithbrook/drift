# PHASE-2 · Scene Retrieval 모델 재설계

> 작성: 2026-04-20 (P0 94.4% r@50 달성 · variant-divergence=1.00 원인 추적 직후)
> 경로: `~/Desktop/agent-os/mcp-server/benchmark/PHASE-2-SCENE-REDESIGN.md`
> 상태: design draft · 구현 착수 전
> 연관 task: #18 (P2 · scene retrieval 모델 재설계)

---

## 0. TL;DR

현재 코드에서 scene = `shardIds[]` 중심의 그룹이다. 그러나 DOSI 의 개념상 scene 은
"노드 · 엣지 · 주소체계" 를 묶는 공간 단위여야 한다. 이 정의 불일치가
retrieval 에서 scene 레이어를 사실상 no-op 로 만들었고, P1 variant-divergence=1.00
(activatedScenes 16 개가 전체 노드의 68% 를 품어버림) 의 배경 원인이다.

Phase 2 는 scene 을 **(N nodes, E edges, A address)** 로 재정의하고, 형성은
community detection (Louvain) 으로, retrieval 은 centroid + 자기장 boundary pull
경로로 바꾼다. 기존 shard-centric 경로는 v1 으로 보존하고 `DOSI_SCENE_MODEL=union`
으로 두 경로를 합집합 rerank.

---

## 1. Background (왜 P2 가 필요한가)

### 1.1 P0 · P1 요약

- **P0** (completed) · `0.3-stopword + phraseCap + structuralLift` 로 10k / 1000Q
  r@50 = 94.4% · 18 query 만 miss. 답지 지표는 깨끗함.
- **P1-A** (variant divergence) · 4 variant 조합 (handoffMode × includeSceneShards)
  pair Jaccard 모두 1.00. 즉 scene 관련 knob 을 켜고 꺼도 retrieval 결과가 동일.
- **P1-A 병행 진단** (`diag-scene-distribution`) · 10k / 641 shard / 11,407 node 에서
  scenes = 50. scenes/shards = 0.078, top-1 scene 97 shards (15%), top-5 가 전체
  shard 의 50% 점유, street 보유 scene = 0/50, 97-shard scene 의 내용물은
  졸업 · 대학원 · 박사 · 고등학교가 한 덩어리로 묶여 있음.

### 1.2 원인 가설 두 층

**(a) 표면 원인** — `findOrCreateScene` 의 BM25 overlap threshold = 0.3 이
stopword filter 없이 동작해 "I'm / looking / for / ..." 같은 query boilerplate 가
overlap 을 부풀려 무관 토픽이 같은 scene 으로 접합. → P1' (구현 완료, 측정 대기).

**(b) 심층 원인** — 그런데 이 표면 원인을 고쳐도 variant-divergence 가 열릴지는
불확실. 왜냐하면 **scene 레이어 자체가 retrieval 경로에서 no-op 에 가깝다**:
- `scene.shardIds` 는 사용 (handoff anchor · includeSceneShards 의 shard 풀).
- `scene.spatialNodeIds` 는 ingest 때 push 만 되고 retrieval 에서 **한 번도 read
  되지 않음** (dead field).
- `scene.street` 은 gapContext (prompt decoration) 에만 쓰임, 자기장 pull 에는
  미관여.
- 자기장 / streetAdj 는 `shardToStreet` 기반으로 shard level 에서 동작, scene
  우회.

즉 scene 은 "shard 를 묶은 태그" 이상이 아니고, retrieval 은 scene 을 거치지
않고 shard graph 위에서만 움직인다. Variant knobs (includeSceneShards,
handoffMode) 는 이미 hit 된 scene 의 shard 를 넣느냐 빼느냐를 토글하는데,
seedScene 자체가 거의 모든 shard 를 다 품은 거대 scene 이라 넣든 빼든 결과
집합이 같아진다. 이게 Jaccard=1.00 의 본질.

### 1.3 용어 audit 결과

사용자 정의 ("scene = node + edge + 주소체계") ↔ 코드 정의 ("scene =
shardIds + summary + optional street/district") 가 어긋난다. Experimental
수치는 여전히 유효하지만 결론은 "shard-centric scene 정의 하에서" 로
스코프해야 한다. Commits 되돌릴 필요 없음 (문서 TERMINOLOGY-AUDIT.md 로
1-pager 남김).

---

## 2. Scene 재정의

Scene S 는 셋으로 정의된다:

```
S = (N_S, E_S, A_S)

N_S  ⊆ V          (노드 집합 — 공간에 박힌 원소)
E_S  ⊆ E(N_S)     (해당 노드들이 유도하는 엣지 서브그래프)
A_S  = (street_S, district_S, centroid_S, streetDist_S)
```

**N_S** (primary): scene 은 **node community**. Louvain 으로 한 번에 전체
node-edge 그래프에서 partition 하면 모든 node 가 정확히 하나의 scene 에 귀속.
이걸 primary key 로 삼고, shard 소속은 `nodeId.sourceShardId` 를 통해
derived view 로 계산한다 (기존 코드가 `shardIds` 에 의존하므로 backward
compat 용 뷰 유지).

**E_S** (induced): N_S 안의 노드들을 잇는 엣지. 추가로 중요한 개념은
**boundaryEdges(S)** = S 의 노드와 외부 노드를 잇는 엣지. 자기장은 이
boundary 로 pull 된다 (= 사용자가 강조한 "자기장 발휘될 엣지").

**A_S** (address):
- `centroid_S ∈ R^d` — N_S 에 속한 노드 embedding 의 평균 (또는 medoid).
- `street_S` — N_S 안 노드들의 street 라벨 argmax (가장 빈도 높은 LPA street).
- `streetDist_S` — street 라벨의 분포 (top-3 + ratio). 한 scene 이 다중
  street 을 품으면 streetDist 로 다중성을 유지한다.
- `district_S` — dominant district (optional · retrieval 영향 0 이었음, 유지만).

---

## 3. Data Model

```ts
interface SceneV2 {
  id: string;
  // primary
  nodeIds: string[];               // N_S — Louvain partition
  edgeIds?: string[];              // E_S — induced (optional, 캐시)
  boundaryEdgeIds?: string[];      // 자기장 매개체 (optional, 캐시)
  // address
  centroid: number[];              // R^d
  street?: string;                 // argmax
  streetDist?: Array<[string, number]>; // top-3
  district?: string;
  // derived view (backward compat)
  shardIds: string[];              // = Set(nodeId.sourceShardId for nodeId in N_S)
  summary: string;                 // node-label digest (BM25-friendly)
  // meta
  createdAt: number;
  updatedAt: number;
}
```

- `shardIds` 는 primary 가 아니다. 재계산 가능한 derived view. 기존 코드
  (`includeSceneShards`, handoff anchor) 는 이 뷰를 읽기만 하므로 인터페이스는
  유지.
- `summary` 는 기존대로 BM25 검색 가능하지만, 생성 소스는 "N_S 의 노드 label
  bag-of-words → 상위 k 토큰" 으로 바꾼다 (현재는 shard.content 기반).

---

## 4. Scene Formation

### 4.1 Louvain on node-edge graph

- 입력: `graph.json` 전체 (N = nodes, E = edges, edge weight = 현재의 cooc·
  sem·temporal 합성치).
- 알고리즘: Louvain (resolution γ ∈ [0.8, 1.5] 튜닝 대상, 초기 1.0).
- 출력: partition `{nodeId → sceneId}`. 평균 scene 크기 ≈ N / 200 을
  목표 (10k 시나리오: 57~60 nodes/scene · 200~300 scenes).
- Resolution 이 1 덩이로 수렴하면 (과거 LPA street 실패 재발), γ 를 1.5 로
  올리거나 edge weight 에서 filler-token 공유로 생긴 pseudo-bridge 제거
  (`sceneAdjDfRatio=0.5` 교훈 재적용).

### 4.2 Incremental update

- 새 shard 삽입 → 새 node 들은 자신과 연결된 neighbor 들의 modal sceneId 로
  임시 배정.
- 누적 `Δnode / |N|` > 5% 가 되면 full Louvain 재실행 (배치 작업).
- 장점: ingest path 지연 없음. 단점: 초기 phase 에는 scene 이 partial.

### 4.3 Boundary edge 마킹

- 각 edge `(u, v)` 에 대해 `sceneId(u) ≠ sceneId(v)` 이면 boundary.
- `boundaryEdgeIds` 는 cache 로 scene 에 저장. 자기장 pull 은 이 리스트를
  seed 로 사용.

---

## 5. Retrieval Path v2

현 v1 경로: `query → BGE/BM25 shard → activatedScenes(추가 shard 유입) →
rerank`. v2 는 scene 이 primary seed.

### 5.1 v2 pipeline

```
query
  → queryEmbedding (BGE 동일)
  → top-M scene centroids (cosine)           [M=5~8]
  → 자기장 pull:
       seed nodes = union(N_S for S in top-M)
       propagate 1 step via boundaryEdges with decay 0.5
       (optional 2 step, decay 0.25)
  → pulledNodes
  → shardPool = {nodeId.sourceShardId for nodeId in pulledNodes}
  → BM25 rerank on shardPool (query 기반)
  → top-K shards
```

핵심은 **scene centroid 로 지역을 먼저 고르고, 자기장 (boundary) 을 타고
인접 지역으로 번진 다음, 그 지역 안에서만 rerank** 한다는 것. 현재 v1 은
shard 전체 풀에서 BGE/BM25 하고 scene 을 사후에 덧붙이는 구조라 scene 이
선택 역할을 못 했다.

### 5.2 자기장 (boundary pull)

```
pulled(v) = max_{edge (u, v) ∈ boundaryEdges} score(u) · decay
score_scene(S) = cosine(queryEmbedding, centroid_S)
score_node(v) = score_scene(sceneOf(v))
```

- decay 0.5 at 1 hop, 0.25 at 2 hop, cap 2 hop.
- 결과는 **가중치 있는 node 집합**. BM25 rerank 시 이 가중치를 shard score
  에 곱해 boost.

### 5.3 v1 · v2 · union

- `DOSI_SCENE_MODEL=v1` (default, 현재 코드, shard-centric) — 안전 기본값.
- `DOSI_SCENE_MODEL=v2` (실험) — 위 파이프라인.
- `DOSI_SCENE_MODEL=union` — v1 top-K1 ∪ v2 top-K2, 합친 뒤 BGE 로 최종
  rerank. 초기 K1:K2 = 70:30.

union 이 가장 현실적인 착지점. v1 의 BM25 강건성을 유지하면서 v2 의
지역적 응집을 보너스로 얻는다.

---

## 6. 측정 계획

세 레이어에서 동시 확인:

1. **Scene 분포** (`diag-scene-distribution.ts`, 기존 스크립트 재사용)
   - scenes/shards 비 ≈ 0.03 (10k 기준 ~200~300 scenes)
   - top-1 shard share ≤ 15%, top-5 share ≤ 40%
   - street 보유 scene ≥ 60%
   - 거대 scene 의 내용 이질성 육안 확인
2. **Variant divergence** (`diag-variant-divergence.ts`)
   - 4 variant: v1 · v2 · union · v1+sceneOn
   - pair Jaccard < 1.00 (최소 1 페어라도 열리는지)
3. **10k retrieval** (`diagnose-retrieval-quality.ts`, 1000Q)
   - r@50 기준 v1 (94.4%) · v2 (?) · union (≥ 94.4%) 비교.
   - P0 에서 miss 였던 18 query 중 몇 개가 v2 / union 으로 풀리는지.
4. **Sanity — dead field 제거 확인**
   - `scene.spatialNodeIds` 가 retrieval 에서 **실제로 read** 되는지
     grep 으로 확인 (v2 에선 `nodeIds` 가 primary 이므로 read 되어야 정상).

Pass 기준: **union 경로에서 r@50 동률 이상 + variant Jaccard 적어도 한
페어가 < 0.95**. 이 둘을 동시에 달성하면 "scene 이 retrieval 에서 관측
가능하게 된 상태" 로 본다.

---

## 7. 구현 순서 · 세션 분할

예상 4~5 영업일. 세션 context 한계상 단계별로 split.

| Step | 내용 | 산출 | 세션 |
|------|------|------|------|
| S1 | `SceneV2` 타입 · storage 확장 · Louvain 라이브러리 선택 (graphology 등) | types.ts + package.json | 1 |
| S2 | Scene formation Louvain 경로 · `rebuildScenesV2()` 함수 | engine.ts | 1~2 |
| S3 | Boundary edge 계산 · centroid 계산 | engine.ts | 2 |
| S4 | Retrieval v2 pipeline · env switch `DOSI_SCENE_MODEL` | engine.ts | 2~3 |
| S5 | Union rerank logic | engine.ts | 3 |
| S6 | 10k re-ingest · scene-distribution 측정 | bash | 3~4 |
| S7 | variant-divergence v1/v2/union · r@50 측정 | bash | 4 |
| S8 | miss 18 분석 · 문서화 · TERMINOLOGY-AUDIT.md 마무리 | md | 4~5 |

중간 commit 지점:
- S2 끝 — "P2-S2 · SceneV2 Louvain formation (default off)"
- S4 끝 — "P2-S4 · retrieval v2 path behind DOSI_SCENE_MODEL=v2"
- S7 끝 — "P2-S7 · union retrieval passes r@50 ≥ 94.4%"

---

## 8. 리스크 · 미확정 사항

### 8.1 Risk

- **Node embedding 의 공간적 의미** · 현재 node 는 chunk embedding 이다.
  centroid 가 "의미 좌표" 인지 "텍스트 평균" 인지 경계가 애매. centroid 간
  cosine 이 실제 topic separability 를 반영 못 하면 v2 pipeline 이 v1 에
  못 미칠 수 있음. → S6 에서 centroid inter-cluster cosine 분포를 먼저
  봐야 함.
- **Louvain 이 한 덩이로 수렴할 가능성** · LPA street 이 과거 conversational
  data 에서 겪었던 문제와 같은 양상. resolution γ tuning 과 edge weight
  정화 (filler-token bridge 제거) 가 필수 안전장치.
- **Union BGE dilution** · union 으로 K1+K2 후보를 합친 뒤 BGE rerank 하면
  의도와 달리 v2 의 지역 신호가 BGE 에 의해 희석될 수 있음. → union 모드
  에선 rerank 전에 v2 boost 를 남긴 weighted score 로 초기 정렬해야 함.
- **Incremental 비용** · 10k scale 에선 full Louvain 이 초 단위로 끝나지만,
  100k scale 에선 배치 interval 조정 필요.

### 8.2 Open questions

- Node embedding 이 의미 좌표가 맞는가 (centroid 의 cosine 이 topic
  separability 를 얼마나 반영하는가)?
- Louvain resolution γ 의 초기값 (1.0 vs 1.3)?
- Scene size 상한 (hard cap vs soft penalty)?
- `derived shardIds` 뷰가 기존 `handoffMode='gamma'` 경로와 호환되는가?
  (호환 안 되면 γ 경로도 v2 용으로 미세 조정 필요)
- `scene.spatialNodeIds` (v1 dead field) 를 v2 에서 `nodeIds` 로 rename 할지,
  새 필드로 병렬 유지할지 — 마이그레이션 스토리.

---

## 9. 다음 세션 핸드오프

```
Phase 2 · Scene Retrieval 모델 재설계 세션.
경로: ~/Desktop/agent-os/mcp-server/

먼저 읽어:
  1. benchmark/PHASE-2-SCENE-REDESIGN.md (이 문서)
  2. benchmark/TERMINOLOGY-AUDIT.md (있으면 · 1-pager, scene 정의 정리)
  3. src/engine.ts findOrCreateScene (P1' stopword fix 반영 상태)
  4. src/diag-scene-distribution.ts (분포 측정 툴)

현재 상태:
  · P0 r@50 = 94.4% · 10k / 1000Q, miss 18
  · P1-A (variant divergence) 결과: pair Jaccard = 1.00, scenes=50 · top-1=97 shards
  · P1' (scene merge stopword fix) 구현됨 · DOSI_SCENE_MERGE_STOP=off 로 legacy 복원 가능
  · P1'-A2 (10k re-ingest 후 분포 재측정) 진행 중 · 결과 반영 전제

이번 세션:
  1. S1 · SceneV2 타입 추가 + graphology 또는 동등 Louvain 라이브러리 도입
  2. S2 · rebuildScenesV2() 구현 (default off, env DOSI_SCENE_MODEL=v2 일 때만)
  3. 10k 데이터로 scene 분포 확인 (§6 pass 기준)
  4. 통과하면 S3~S4 로 retrieval v2 pipeline 착수

건들지 말 것:
  · v1 경로 전체 (shard-centric) — default 로 유지
  · P0 에서 검증된 knobs (stopword / phraseCap / structuralLift)
  · handoffMode='gamma' default

리스크 먼저:
  · centroid cosine 이 실제 topic separability 를 반영하는지 S6 전에 샘플 50개로 확인
  · Louvain γ=1.0 에서 1 덩이 수렴 발생 시 즉시 1.3 으로 올리고 edge weight filler-bridge 제거
```

---

## 10. 참고

- 관련 진단 스크립트
  - `src/diag-scene-distribution.ts` (2026-04-20) — scene 크기 분포 Gini · top-K
  - `src/diag-variant-divergence.ts` — variant 간 pair Jaccard
  - `benchmark/ablation/diagnose-retrieval-quality.ts` — r@k · MRR
- 관련 engine hot spots
  - L1499~1511 `_extractSceneTokens` — v1 sceneAdj, shard-centric
  - L1743~1783 scenePropagation — v1 off default
  - L1808~1878 handoff β/γ — scope by activeScenes' shardIds (v1)
  - L1900~1910 `streetAdj` pull — shard level, scene 우회 (v2 에서 대체 예정)
  - L3147 `findOrCreateScene` — P1' stopword fix 적용
  - L3500~3503 `scene.spatialNodeIds.push` — **dead write, v2 에서 primary 로 승격**

- 관련 문서
  - `NEXT-SESSION-PROMPT.md` §0 (Git 커밋 규칙 · 검증 완료 건들지 말 것)
  - `CROSS-SESSION-NOTE.md` (MOIM 경계 · 측정 규칙)
  - `ARCHITECTURE.md` §14.5 (DOSI 정체성), §15 (자기장)
  - `HANDOFF.md` §8 Part B (2026-04-18 세션 발견)
