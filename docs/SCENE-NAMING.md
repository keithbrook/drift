# Scene Naming 정리 (2026-04-20)

## 배경

코드베이스에 `Scene` 이라는 이름이 **두 가지 서로 다른 개념** 에 혼용되고 있었다.

1. **v1 — shard-level cluster** (구 `Scene` interface, `types.ts`)
   - shard 내용 fingerprint (BM25 topic overlap) 로 모이는 cluster.
   - 공간 개념 없음. `findOrCreate…` 로 ingest 시점에 생성.
   - `scenes.json` 에 영속.
2. **v2 — spatial region** (구 `MaterializedScene` interface, `engine.ts`)
   - node community + induced edges + address 의 삼위일체 공간 영역.
   - LPA street + halo 로 rebuild 시점에 materialize. in-memory only.
   - canonical 정의: [`benchmark/PHASE-2-SCENE-REDESIGN.md` §2](../benchmark/PHASE-2-SCENE-REDESIGN.md)
     `Scene S = (N_S, E_S, A_S)` — nodes, induced edges, address.
     `shardIds` 는 derived view (primary 가 아님).

이 혼용은 세션 간 지식 decay 의 주범이었고, "scene 을 비슷한 맥락의 shard
모임" 으로 오해하게 만들었다.

## 정책 — v1 은 이름을 바꾸고, v2 가 canonical `Scene` 을 차지

| 옛 이름 (v1) | 새 이름 (v1) | 비고 |
|--------------|--------------|------|
| `Scene` interface | `ShardCluster` | `@deprecated` marker. v2 완성 시 제거. |
| `Shard.anchorSceneIds` | `Shard.anchorClusterIds` | JSON 에선 `anchorSceneIds` 유지 (persist compat). |
| `parentSceneId` | `parentClusterId` | 동일 — JSON 은 `parentSceneId`. |
| `store.getScenes()` | `store.getShardClusters()` | 옛 이름은 deprecated shim 으로 유지. |
| `store.getScene(id)` | `store.getShardCluster(id)` | ↑ |
| `store.addScene(c)` | `store.addShardCluster(c)` | ↑ |
| `store.linkShardToScene(s,sc)` | `store.linkShardToCluster(s,sc)` | ↑ |
| `store.getScenesForShard(s)` | `store.getClustersForShard(s)` | ↑ |
| `store.getShardsForScene(sc)` | `store.getShardsForCluster(sc)` | ↑ |
| `sceneAdj*` (engine field) | `clusterAdj*` | content Jaccard 기반 v1 cluster 인접 그래프. |
| `seedScenes` / `activatedScenes` | `seedClusters` / `activatedClusters` | `searchShards()` 반환 필드 포함. |
| `findOrCreateScene` | `findOrCreateShardCluster` | ingest 시 v1 cluster 매칭. |

| 옛 이름 (v2) | 새 이름 (v2) | 비고 |
|--------------|--------------|------|
| `MaterializedScene` interface | `Scene` | canonical — v2 spatial region. |
| `streetScenes` (engine field) | `scenesByStreet` | key=streetLabel 명시. |
| `getAllStreetScenes()` | `getAllScenes()` | |
| `getStreetScene(label)` | `getSceneByStreet(label)` | lookup key 강조. |
| `shardToStreetScenes` | `shardToScenes` | 역인덱스. |
| `materializeStreetScenes()` | `materializeScenes()` | rebuild 진입점. |

## JSON persist 호환 — 파일/필드명은 legacy 유지

디스크 포맷은 절대 깨지 않는다. `storage.ts` 가 load/save 경계에서 translate.

- 파일명: `scenes.json` (legacy) — `ShardCluster` 저장소.
- JSON 필드:
  - `Shard.anchorSceneIds` (on-disk) ↔ `Shard.anchorClusterIds` (runtime TS)
  - `ShardCluster.parentSceneId` (on-disk) ↔ `ShardCluster.parentClusterId` (runtime TS)

Translate 구현: `shardFromJson`/`shardToJson`/`clusterFromJson`/`clusterToJson`
in `src/storage.ts`.

## MCP 외부 API 호환

MCP tool payload 에 나가는 key 는 외부 API 이므로 그대로 유지:

- `cite_memory` 응답의 `payload.shard.anchorSceneIds` → 내부적으로
  `shard.anchorClusterIds` 에서 읽어 매핑. (`src/index.ts`)

환경 변수는 대문자로 이미 분리되어 있어 영향 없음: `DOSI_SCENE_ADJ_CUTOFF`,
`DOSI_SCENE_ADJ_DF_RATIO`, `DOSI_CITATION_GROUP` 등 유지.

## 렌더러 경계는 중립 유지

`SceneCitation` (prompt-layer 인용 그룹) 은 **source 가 v1 cluster 든 v2 Scene
이든 수용** 하는 공용 구조체. 이름은 `SceneCitation` 그대로 둔다 — 이는
"LLM 에 노출되는 scene-level 인용 단위" 라는 개념이지 v1/v2 구분이 아니다.

렌더러 입력 struct `ScenePromptInternal` 도 동일 — 인용을 어떤 단위로
그룹화하든 동일한 렌더링 경로.

## 향후 마이그레이션 경로

1. **~2026-04-19**: v1 `ShardCluster` 와 v2 `Scene` 병존. retrieval 기본
   경로는 v1 (handoff=γ). v2 는 handoff='street' 및
   `DOSI_CITATION_GROUP=street` 로 opt-in.
2. **2026-04-20 #41 default 승격**: `DOSI_CITATION_GROUP=street` 와
   `DOSI_PROMPT_LAYOUT=scene-grouped` 가 production default. 60Q QA 에서
   P0 대비 Bin +8.4pp / Halluc −15pp / Missing −22pp.  v1 cluster 는
   street citation 내부 **semantic 서브그룹 축** 으로 존속 (#40 P2-S6-F).
   `DOSI_CITATION_GROUP=scene` 또는 `DOSI_PROMPT_LAYOUT=flat` 으로 V1
   경로 복귀 가능.
3. **장기**: v1 `ShardCluster` 는 ingest-time consolidation signal +
   rendering sub-group 축으로만 유지. `findOrCreateShardCluster` →
   `findOrCreateSceneSeed` 같은 도입점으로 rename 고려.

## 참고 파일

- `src/types.ts` — `ShardCluster`, `Shard` 정의 + 주석 블록.
- `src/storage.ts` — JSON translate layer + deprecated shim.
- `src/engine.ts` — `Scene` (v2 canonical) interface + `materializeScenes`,
  `scenesByStreet`, `getAllScenes`, `getSceneByStreet`.
- `benchmark/PHASE-2-SCENE-REDESIGN.md` — v2 canonical 정의 (N,E,A).
