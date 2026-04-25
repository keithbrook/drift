/**
 * DOSI 공유 타입 (2026-04-18 재정의).
 *
 * 주소체계:
 *   시 (domain)       = 상위 topic 범주 — health·tech·travel ... (외부 분류, inferDomain)
 *   구 (DistrictUnit) = 시 안의 character-planned 단위 — 능동 배정, intentional 성격
 *   거리 (Street)     = LPA community (cross-domain 가능) — retrieval signal
 *
 * 폐기:
 *   · 동 (Dong)   — MUNGI 검증: retrieval 기여 없음 (2026-04-18)
 *   · 번지 (Bunji) — 시각화 전용, 추론 미사용 (2026-04-18)
 */

export type Domain = string;

// ── 주소체계 ────────────────────────────────────

/**
 * 계층형 공간 주소 — 시 · 구 (2026-04-18 용어 재정의).
 *   시  (domain)     = 상위 topic 범주 (외부 분류, chunker·inferDomain). health·tech·travel ...
 *   구  (districtId) = 시 안의 character-planned 단위 (DistrictUnit id).
 *                       능동 배정 · 의도된 성격 (지구단위계획 개념).
 *
 * 기존 필드 (2026-04-18 정리):
 *   · district (= domain 혼용) → domain 으로 단일화
 *   · dong → 폐기 (retrieval 기여 없음 확인됨)
 *   · bunji → 폐기 (04-18 정리됨)
 */
export interface SpatialAddress {
  /** 시 — 시 범주 (Domain = 외부 분류). */
  domain: Domain;
  /** 구 (primary) — 이 노드가 입주한 DistrictUnit id. 미배정이면 undefined.
   *  entity/slot 모드에서는 districtIds[0] 와 동일 (호환성 유지). */
  districtId?: string;
  /** 구 복수 (2026-04-25 · §4.0c/d structural).
   *  entity 모드: shard 가 언급한 모든 entity 의 district ids
   *  slot 모드: shard 의 (domain, slot) 쌍에 해당하는 district ids
   *  similarity 모드: 0~1 개. off 모드: 항상 비어있음. */
  districtIds?: string[];
}

/** LPA 스트리트 소속 정보. */
export interface StreetMembership {
  /** 대로(avenue) = 1차 길 id. */
  street: string;
  /** 서브스트리트 = 대로 내부 재분할 id. */
  substreet: string;
  /** 길 내 번호. */
  position: number;
  /** 길 내 이웃 노드 id 상위 3. */
  neighbors: string[];
}

/**
 * DistrictUnit — 구(Gu) 지구단위계획 단위 (2026-04-18 도입).
 *
 * 배경: Phase 1 Semantic Accumulation (AddressProfile, post-hoc narrative 누적)
 *   은 raw digest 가 LLM noise 로 작용해 성능 하락 (-6.6%p). 원인:
 *   · 주소(좌표) 는 있었으나 character 가 없었다 — "126번지" 수준.
 *   · 후처리 narrative 는 "어떤 맥락인지" 가 아닌 "무슨 단어가 섞였나" 만 남김.
 *
 * 해결: 능동적 "지구단위계획" 으로 전환 — 주소에 먼저 intentional character 가
 *   생기고, 새 shard 가 도착하면 character 와 맞는 구에 입주하거나 새 구를 개설.
 *
 * 배정 모드 (env `DOSI_DISTRICT_MODE`):
 *   'off'         = 구 미사용 (Phase 1 baseline, AB 기준선)
 *   'similarity'  = 저장 시점 유사도 기반 — 가장 가까운 구에 편입, threshold 없음
 *   'urban_plan'  = 지구단위계획 — admissionThreshold · characterStability 적용
 *   'entity'      = (2026-04-25 · §4.0c 변종 A) district = entity, multi-domain tag
 *                   각 entity (DOMAIN_KEYWORDS 항목) 마다 district 사전 등록.
 *                   shard 가 entity 를 언급하면 해당 district 들에 multi-membership.
 *                   domain 은 district 의 co-occurrence 로 emerge.
 *   'slot'        = (2026-04-25 · §4.0c 변종 B) district = (domain, slot) 쌍.
 *                   slot ∈ {place, time, activity, object, person} 5종.
 *                   각 entity 가 slot 에 분류 → (domain, slot) 단위로 district 형성.
 *                   top-down: domain 의 slot 인벤토리 → entity → slot.
 *
 * 수명:
 *   · create : 첫 shard 또는 모든 구가 거부 시 신규 개설.
 *   · grow   : admission 된 shard 가 character/keywords 를 drift.
 *   · reject : urban_plan 에서 threshold 미달 시 rejectedAttempts++ (Planner 가 새 구 개설 신호로 활용).
 *   · (Phase II Planner → split/merge/archive/rewrite 수행)
 *
 * 프롬프트 노출: `DistrictUnit.character` (한 문장 symbolic digest). raw narrative 는 금지.
 */
export interface DistrictUnit {
  /** 구 id. */
  id: string;
  /** 소속 시 (Domain). */
  domain: Domain;
  /** 지구의 성격 — 자연어 symbolic digest (한 문장). 렌더러가 프롬프트에 노출. */
  character: string;
  /** 지배 keywords top-N (character drift 추적용). */
  keywords: string[];
  /** 의미 중심 (embedding centroid). 미지원 환경에선 undefined, 키워드 overlap 사용. */
  semanticCentroid?: number[];
  /** 입주한 shard id 목록. */
  shardIds: string[];
  /** 누적 입주 수 (shardIds.length 캐시). */
  totalShards: number;
  /** 개설 시각. */
  createdAt: number;
  /** 최근 입주 시각. */
  lastActiveAt: number;
  /** character 안정도 [0..1]. 입주마다 평균화, drift 감소에 따라 증가. Planner 활용. */
  characterStability: number;
  /** urban_plan 모드에서 거부된 입주 시도 누적. */
  rejectedAttempts: number;
  /** urban_plan 모드 입주 기준값 [0..1]. 낮을수록 포용적. similarity 모드는 무시. */
  admissionThreshold: number;

  // ── 2026-04-25 · §4.0c/d structural — entity / slot 모드 전용 필드 ──
  /** 어떤 mode 로 만들어진 unit 인지. similarity / entity / slot. */
  kind?: 'similarity' | 'urban_plan' | 'entity' | 'slot';
  /** entity 모드 — 이 district 의 entity key (예: 'gangnam', 'mom', 'marathon').
   *  district id 는 'dist-{counter}' 인 반면 entityKey 는 사람이 읽는 식별자. */
  entityKey?: string;
  /** entity 모드 — 이 entity 가 등장한 domain 들 (multi-domain co-occurrence).
   *  cross-domain entity 검출에 사용 (예: 강남역 = travel + work + personal). */
  domainTags?: string[];
  /** slot 모드 — 이 district 의 slot 종류. */
  slot?: 'place' | 'time' | 'activity' | 'object' | 'person';
}

// ── 그래프 노드 ─────────────────────────────────

export interface GraphNode {
  id: string;
  label: string;
  domain: Domain;
  x: number; // 정규화 [0..1]
  y: number;
  narrative?: string;
  createdAt?: number;
  lastReferencedAt?: number;
  /** 공간 주소 — 시(domain) · 구(DistrictUnit). */
  address?: SpatialAddress;
  /** LPA 스트리트 소속. */
  street?: StreetMembership;
  /** 이 노드가 텍스트 분해(청킹)로 생성된 경우: 원본 shard id. */
  sourceShardId?: string;
  /** 원본 shard 내 청크 순서. */
  chunkIndex?: number;
}

export interface GraphEdge {
  source: string;
  target: string;
  /** 엣지 가중 (기본 1.0, 공동활성 시 누적). */
  weight?: number;
}

// ── ShardCluster (v1 legacy) · Scene (v2) ─────────────────
//
// 네이밍 정리 (2026-04-20, docs/SCENE-NAMING.md 참조):
//   ShardCluster (구 Scene interface)
//     · shard 내용 fingerprint 로 모인 cluster. 공간 개념 없음.
//     · findOrCreateShardCluster 로 ingest 시 생성, store 에 영속.
//     · @deprecated · 향후 v2 Scene 으로 수렴 예정.
//   Scene (canonical, v2 spatial region)
//     · node community + induced edges + address 삼위일체의 공간 영역.
//     · 구현체: engine.ts 의 Scene interface (구 MaterializedScene).
//     · rebuildSpatial 에서 LPA 로 재구축 · in-memory only.
//
// SceneCitation 은 prompt-layer 의 "scene 단위 인용 그룹" — source 가
// ShardCluster 이든 Scene 이든 수용.

/**
 * ShardCluster — shard 내용 fingerprint clustering (v1 legacy).
 *
 * @deprecated SceneV2 완성 시 제거 예정. 현재는 retrieval γ handoff 와
 * citation default grouping 에서 사용.
 *
 * 인지 모델: 메모/다이어리 확인 — 명시적으로 꺼내서 맥락 확인.
 * (docs 의 "Scene = N+E+A" 정의와는 별개 — 이건 shard-level clustering)
 *
 * 저장: scenes.json (legacy 파일명 유지 · persist 호환).
 */
export interface ShardCluster {
  id: string;
  /** cluster 요약 (자연어 — 이 shard 집합의 공통 주제) */
  summary: string;
  /** 소속 거리 (공간 정체성) — 노드 street 투영 */
  street?: string;
  /** 소속 구/시 (상위 공간) */
  district?: string;
  /** 이 cluster 에 속하는 shard id 목록 (primary) */
  shardIds: string[];
  /** 상위 cluster id (cluster → 더 넓은 cluster) */
  parentClusterId?: string;
  /** 공간 배치에 사용된 node id 목록 (하부 인프라, 추론에 안 쓰임) */
  spatialNodeIds: string[];
  createdAt: number;
  updatedAt: number;
}

// ── Shard ────────────────────────────────────────

export interface Shard {
  id: string;
  content: string;
  /** @deprecated 레거시 — 노드 앵커링. 새 코드는 anchorClusterIds 사용. */
  anchorNodeIds: string[];
  /** 이 shard 가 속하는 ShardCluster id 목록 (v1 legacy anchor).
   *  JSON 직렬화 시에는 'anchorSceneIds' 로 저장됨 (persist 호환, storage translate). */
  anchorClusterIds: string[];
  /** shard 생성 시의 쿼리/명령 */
  query: string;
  /** 부모 shard id 목록 (시간순 DAG) */
  parentShardIds: string[];
  createdAt: number;
  /** 이 shard 가 consolidation 되었는지 (digest 가 cluster 에 안착) */
  consolidated?: boolean;
}

// ── 그래프 + 컨텍스트 ───────────────────────────

export interface MemoryGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  domains: Record<string, { label: string; color: string }>;
}

export interface ResolvedContext {
  /** 매칭된 노드 (score 순) — 레거시 호환 */
  matchedNodes: Array<GraphNode & { score: number }>;
  /** 고해상도 shard (full content) — 추론의 직접 표면 */
  relevantShards: Shard[];
  /** 저해상도 shard (summary only) — 맥락 보조 */
  lowResShards?: Array<{ shard: Shard; summary: string }>;
  /** 생성된 scene prompt (기본 β mode로 렌더됨) */
  scenePrompt: string;
  /** domain mix 분석 */
  domainMix: Record<string, number>;
  /** centroid 좌표 */
  centroid: [number, number] | null;
  /** 공간 힌트 — 병렬 공간 분해에서 도출된 맥락 정보 */
  spatialHints?: SpatialHint;
  /** 사용된 토큰 추정 */
  estimatedTokens?: number;
  /** (G1) 렌더러 입력용 내부 구조체. harness·ablation 실험이 α/β mode를 토글할 때 사용.
   *  MCP 응답에는 싣지 않음 (내부 ID가 포함됨). */
  scenePromptInternal?: unknown; // 실제 타입은 src/prompt-renderer.ts ScenePromptInternal
  /** Phase III · Citation 시스템 (2026-04-18 v1.0).
   *  scene scope filter 가 검증된 위에 "어느 scene 의 어느 shard 에서 답이 왔는가" 추적.
   *  prompt 에 [scene#N:shard#M] 마커 삽입 + cite_memory MCP tool 로 deep-dive.
   *  R-I3 경계: 마커 (N/M) 만 LLM 에 노출, 내부 UUID 는 MCP JSON payload 통해서만 caller 에게 전달. */
  citations?: SceneCitation[];
}

/**
 * Phase III · Citation — Scene + Shard 인용 단위 (2026-04-18 v1.0).
 *
 * Granularity: scene + shard 둘 다.
 *   - sceneMarker (N) = 인용 순서 1..K. scene 단위 주소.
 *   - shardMarker (M) = scene 내부 순서 1..L. shard 단위 원문 인용.
 *   - 표기: [scene#N:shard#M]  (예: [scene#2:shard#1])
 *
 * R-I 경계:
 *   - 렌더러는 marker (N:M) 만 prompt 에 출력. UUID 는 MCP JSON payload 에만.
 *   - LLM 답변에서 "[scene#2:shard#1] 에 따르면…" 형태 인용 가능.
 *   - cite_memory MCP tool 은 (sceneId, shardId) 명시 호출 (마커→ID 변환은 caller 책임).
 *
 * Reason:
 *   - 'seed'        : seedCandidates top-10 의 anchor scene
 *   - 'query_match' : γ scope rerank 로 들어온 추가 scene
 *   - 'adjacent'    : propagation (현재 default off) 로 들어온 scene
 */
export interface SceneCitation {
  /** 인용 순서 번호 (scene#N). 1부터. */
  sceneMarker: number;
  /** scene 내부 식별자. cite_memory tool 의 입력. */
  sceneId: string;
  /** scene 자연어 요약 (렌더러 출력 가능). */
  sceneSummary: string;
  /** 소속 시 (domain). 자연어, 출력 가능. */
  domain?: string;
  /** 소속 구 (DistrictUnit id, 2026-04-18 B1 격하 — citation 라벨 전용).
   *  retrieval path 에서는 영향 0, 여기서만 노출. "{domain}-gu-N" 형태로 인간친화. */
  districtId?: string;
  /** scene 이 scope 에 들어온 이유. */
  reason: 'seed' | 'query_match' | 'adjacent';
  /** 이 scene 으로 주소화된 shard 들 (rerank 점수 순). */
  shards: Array<{
    /** shard 순서 번호 (scene#N:shard#M). 1부터. */
    shardMarker: number;
    /** shard 내부 식별자. cite_memory tool 의 입력. */
    shardId: string;
    /** 100자 preview — MCP JSON payload 용. 전체 content 는 cite_memory 로 조회. */
    preview: string;
    createdAt: number;
    /** rerank score (디버깅·정렬용). */
    score: number;
    /** 2026-04-20 P2-S6-F · v1 ShardCluster id (shard.anchorClusterIds[0]).
     *  cg=street 렌더링에서 street 블록 내 semantic 서브그룹 헤더 생성용.
     *  cg=scene 에선 citation.sceneId 와 동일 → 렌더링 영향 無. 없으면 orphan. */
    clusterId?: string;
  }>;
}

/** 공간 분해 결과 — 추론에 맥락 힌트로 제공.
 *
 * 🛡 R-I3/R-I9/R-I10 경계:
 *   - `streetId` 등 내부 식별자는 struct 안에 존재하지만 **렌더러·MCP 출력 금지**.
 *   - 출력 경계로 나갈 때는 `memberNodeLabels`만 사용 (사전 해석 완료).
 *   - 이른 serialization 방지: 자연어 summary는 렌더러가 즉석 생성 (구 `summary` 필드 폐기).
 */
export interface SpatialHint {
  /** 활성화된 거리들 (밀집도 순) */
  activeStreets: Array<{
    /** 내부 ID — 렌더러/MCP 출력 금지. 디버깅·로깅·back-reference 용도로만 보존. */
    streetId: string;
    /** 이 street를 대표하는 노드 라벨 (composite centrality 상위). 렌더러가 출력에 사용. */
    memberNodeLabels: string[];
    shardCount: number;
    density: number;
  }>;
  /** 활성화된 시(domain) — 자연어, 출력 가능. */
  activeDomains: Array<{
    /** 시 = domain 이름. */
    domain: string;
    shardCount: number;
  }>;
  /** 활성화된 구(DistrictUnit) — 지구단위 계획의 핵심 프롬프트 소스 (2026-04-18). */
  activeDistrictUnits: Array<{
    /** 구 id. 렌더러 출력 허용 (domain/id pair 로 인간친화 라벨 가능). */
    districtId: string;
    /** 소속 시 (domain). */
    domain: string;
    /** 이 구의 성격 — 프롬프트 노출 대상 (한 문장 symbolic digest). */
    character: string;
    shardCount: number;
    /** 안정도 [0..1] — Planner·가중치 용. */
    characterStability: number;
  }>;
  /** 인접 거리에서 끌어온 추가 맥락 (자기장) */
  magneticContext: Array<{
    /** 내부 ID — 렌더러/MCP 출력 금지. */
    streetId: string;
    /** 인접 거리의 대표 노드 라벨. 렌더러가 출력에 사용. */
    memberNodeLabels: string[];
    relatedShardIds: string[];
  }>;
  /** 분산도 — 후보 shard들이 한 곳에 밀집인지 여러 영역에 분산인지 */
  interDistance?: number;
  /** 분산도 해석 — 'focused' | 'moderate' | 'cross-context' */
  dispersion?: 'focused' | 'moderate' | 'cross-context';
  /** gap scene — 후보 사이 빈 공간의 잠재 연결 맥락 */
  gapContext?: Array<{ sceneId: string; summary: string; relevance: number }>;
  /** 빈출 감지 — 최근 자주 활성화되는 scene */
  anomalies?: Array<{ sceneId: string; summary: string; frequency: number }>;
  // summary 필드 폐기 (2026-04-18 G1 · PromptRenderer) — 렌더러가 즉석 생성.
}
