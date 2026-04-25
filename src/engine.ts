/**
 * DOSI 공간 기억 엔진 — 경험을 도시처럼 배치하고 유영하며 맥락을 해상한다.
 *
 * 파이프라인 (v0.4 주소체계):
 *   저장: 텍스트 → 청킹(먼지 분해) → embedding 좌표 배치 → 주소 산출 → 스트리트 발견
 *   검색: 쿼리 → BM25+Embedding 매칭 → 스트리트 감쇠 확산 → domain_mix → scene prompt
 *
 * 브라우저 종속 없음. 순수 계산.
 */

import type {
  GraphNode,
  GraphEdge,
  Shard,
  ShardCluster,
  ResolvedContext,
  SceneCitation,
  StreetMembership,
  Domain,
  SpatialAddress,
} from './types.js';
import { JsonStore } from './storage.js';
import { EmbeddingIndex, embed, cosineSimilarity } from './embedding.js';
import { chunkSync, chunkWithEmbedding, inferDomain, inferDomainDistribution, extractEntityKeywords, classifyKeywordToSlot } from './chunker.js';
import { assignAllAddresses, addressDecay } from './address.js';
import { discoverStreets, streetDecay, buildAdjSet } from './street.js';
import { placeByEmbedding, placeBySpatialContext, clusterToDong } from './placement.js';
import { renderScenePrompt } from './prompt-renderer.js';
import { getQueryRewriter, type QueryRewriter } from './query-rewriter.js';
import { DomainRegistry } from './domain-registry.js';
import { inferSpatialContext, type SpatialContext } from './domain-inferer.js';

// ── BM25 ─────────────────────────────────────────

const K1 = 1.5;
const B = 0.75;

interface DocStats {
  nodeId: string;
  termFreq: Map<string, number>;
  docLen: number;
}

/** 한국어 + 영문 토큰화. 공백 분리 + 한글 bigram. */
function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const wordTokens = lower
    .split(/[\s.,!?;:()\[\]{}'"\-_／·]+/)
    .filter((t) => t.length > 0);
  const tokens: string[] = [];
  for (const w of wordTokens) {
    tokens.push(w);
    if (/[\uac00-\ud7af]/.test(w) && w.length >= 2) {
      for (let i = 0; i < w.length - 1; i++) {
        const bg = w.slice(i, i + 2);
        if (/[\uac00-\ud7af]/.test(bg)) tokens.push(bg);
      }
    }
  }
  return tokens;
}

class BM25Index {
  private docs: DocStats[] = [];
  private docFreq = new Map<string, number>();
  private avgDocLen = 0;
  private nodeCount = 0;

  build(nodes: GraphNode[]): void {
    this.docs = [];
    this.docFreq.clear();
    let totalLen = 0;
    for (const node of nodes) {
      const text = `${node.label} ${node.narrative ?? ''}`;
      const tokens = tokenize(text);
      const tf = new Map<string, number>();
      for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
      this.docs.push({ nodeId: node.id, termFreq: tf, docLen: tokens.length });
      totalLen += tokens.length;
      for (const term of tf.keys()) {
        this.docFreq.set(term, (this.docFreq.get(term) ?? 0) + 1);
      }
    }
    this.nodeCount = this.docs.length;
    this.avgDocLen = this.nodeCount > 0 ? totalLen / this.nodeCount : 0;
  }

  search(
    query: string,
    topK = 20,
    minScore = 0.05
  ): Array<{ nodeId: string; score: number }> {
    const queryTokens = tokenize(query);
    if (queryTokens.length === 0 || this.nodeCount === 0) return [];
    const N = this.nodeCount;
    const results: Array<{ nodeId: string; score: number }> = [];
    for (const doc of this.docs) {
      let score = 0;
      for (const qt of queryTokens) {
        const tf = doc.termFreq.get(qt) ?? 0;
        if (tf === 0) continue;
        const df = this.docFreq.get(qt) ?? 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        const num = tf * (K1 + 1);
        const denom =
          tf + K1 * (1 - B + (B * doc.docLen) / (this.avgDocLen || 1));
        score += idf * (num / denom);
      }
      if (score > 0) results.push({ nodeId: doc.nodeId, score });
    }
    if (results.length === 0) return [];
    const maxScore = Math.max(...results.map((r) => r.score), 1e-6);
    const normalized = results.map((r) => ({
      nodeId: r.nodeId,
      score: r.score / maxScore,
    }));
    normalized.sort((a, b) => b.score - a.score);
    return normalized.filter((r) => r.score >= minScore).slice(0, topK);
  }
}

// ── 공간 연산 ────────────────────────────────────

type Pt = [number, number];

function euclidean(a: Pt, b: Pt): number {
  return Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2);
}

function computeDomainCenters(
  nodes: GraphNode[]
): Record<string, Pt> {
  const groups: Record<string, Pt[]> = {};
  for (const n of nodes) {
    if (!groups[n.domain]) groups[n.domain] = [];
    groups[n.domain].push([n.x, n.y]);
  }
  const centers: Record<string, Pt> = {};
  for (const [d, pts] of Object.entries(groups)) {
    centers[d] = [
      pts.reduce((s, p) => s + p[0], 0) / pts.length,
      pts.reduce((s, p) => s + p[1], 0) / pts.length,
    ];
  }
  return centers;
}

/** centroid 기준 domain mix — 역거리 기반 */
function computeDomainMix(
  centroid: Pt,
  domainCenters: Record<string, Pt>
): Record<string, number> {
  const inv: Record<string, number> = {};
  for (const [d, c] of Object.entries(domainCenters)) {
    const dist = euclidean(centroid, c);
    inv[d] = 1 / (dist + 1e-6);
  }
  const total = Object.values(inv).reduce((s, v) => s + v, 0);
  const mix: Record<string, number> = {};
  for (const [d, v] of Object.entries(inv)) {
    const r = v / total;
    if (r > 0.03) mix[d] = +r.toFixed(3);
  }
  return mix;
}

/**
 * 주소체계 기반 확산 — 스트리트 감쇠 + 주소 감쇠 하이브리드.
 *
 * 스트리트 정보가 있으면 streetDecay 사용 (같은 길 0.85, 1-hop 0.35...).
 * 없으면 주소 감쇠 (같은 동 0.80, 같은 구 0.50...) fallback.
 * 둘 다 없으면 유클리드 거리 기반 (레거시 호환).
 */
function addressSpread(
  anchors: Array<{ nodeId: string; score: number }>,
  allNodes: GraphNode[],
  edges: GraphEdge[],
  streets: Map<string, StreetMembership> | null,
  decayFactor = 0.7
): Array<{ nodeId: string; score: number }> {
  const scoreMap = new Map<string, number>();
  for (const a of anchors) scoreMap.set(a.nodeId, a.score);

  const adj = buildAdjSet(edges);
  const anchorSet = new Set(anchors.map((a) => a.nodeId));

  for (const anchor of anchors) {
    for (const n of allNodes) {
      if (anchorSet.has(n.id)) continue;

      let decay: number;

      if (streets && streets.has(anchor.nodeId) && streets.has(n.id)) {
        // 스트리트 감쇠 (Q56-a2 이식)
        decay = streetDecay(anchor.nodeId, n.id, streets, adj);
      } else if (n.address && allNodes.find((a) => a.id === anchor.nodeId)?.address) {
        // 주소 감쇠 fallback
        const anchorAddr = allNodes.find((a) => a.id === anchor.nodeId)!.address!;
        decay = addressDecay(anchorAddr, n.address);
      } else {
        // 레거시: 유클리드 거리
        const anchorNode = allNodes.find((a) => a.id === anchor.nodeId);
        if (!anchorNode) continue;
        const dist = euclidean([anchorNode.x, anchorNode.y], [n.x, n.y]);
        decay = dist < 0.15 ? 0.4 * (1 - dist / 0.15) : 0;
      }

      if (decay > 0.05) {
        const spreadScore = anchor.score * decayFactor * decay;
        const existing = scoreMap.get(n.id) ?? 0;
        scoreMap.set(n.id, Math.max(existing, spreadScore));
      }
    }
  }

  return [...scoreMap.entries()]
    .map(([nodeId, score]) => ({ nodeId, score }))
    .sort((a, b) => b.score - a.score);
}

/** 레거시 호환 — spatialSpread 이름 유지 (기존 코드에서 호출할 수 있으므로) */
const spatialSpread = addressSpread;

// ── Shard 매칭 ───────────────────────────────────

/**
 * 관련 shard 찾기 — 앵커 노드 겹침 + recency 기반.
 */
function findRelevantShards(
  matchedNodeIds: Set<string>,
  shards: Shard[],
  limit = 10
): Shard[] {
  const scored = shards.map((s) => {
    const overlap = s.anchorNodeIds.filter((id) => matchedNodeIds.has(id)).length;
    const recency = 1 / (1 + (Date.now() - s.createdAt) / (7 * 24 * 60 * 60 * 1000)); // 1주 half-life
    return { shard: s, score: overlap * 2 + recency };
  });
  return scored
    .filter((s) => s.score > 0.01)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.shard);
}

// ── Scene Prompt ─────────────────────────────────

function buildScenePrompt(
  matchedNodes: Array<GraphNode & { score: number }>,
  domainMix: Record<string, number>,
  centroid: Pt | null,
  relevantShards: Shard[],
  domains: Record<string, { label: string; color: string }>
): string {
  const lines: string[] = [];

  lines.push('## 공간 기억 맥락 (Spatial Memory Context)');
  lines.push('');

  // domain mix
  if (Object.keys(domainMix).length > 0) {
    const mixStr = Object.entries(domainMix)
      .sort((a, b) => b[1] - a[1])
      .map(([d, r]) => {
        const label = domains[d]?.label ?? d;
        return `${label}(${(r * 100).toFixed(0)}%)`;
      })
      .join(' · ');
    lines.push(`**영역**: ${mixStr}`);
  }

  if (centroid) {
    lines.push(
      `**중심 좌표**: (${centroid[0].toFixed(2)}, ${centroid[1].toFixed(2)})`
    );
  }
  lines.push('');

  // matched nodes
  if (matchedNodes.length > 0) {
    lines.push('### 관련 노드');
    const top = matchedNodes.slice(0, 15);
    for (const n of top) {
      const scoreStr = (n.score * 100).toFixed(0);
      const narr = n.narrative ? ` — ${n.narrative}` : '';
      lines.push(
        `- **${n.label}** [${n.domain}] (관련도 ${scoreStr}%)${narr}`
      );
    }
    lines.push('');
  }

  // 이웃 관계 요약
  if (matchedNodes.length >= 2) {
    const domainGroups: Record<string, string[]> = {};
    for (const n of matchedNodes.slice(0, 10)) {
      if (!domainGroups[n.domain]) domainGroups[n.domain] = [];
      domainGroups[n.domain].push(n.label);
    }
    lines.push('### 공간 구조');
    for (const [d, labels] of Object.entries(domainGroups)) {
      lines.push(`- ${domains[d]?.label ?? d}: ${labels.join(', ')}`);
    }
    lines.push('');
  }

  // relevant shards
  if (relevantShards.length > 0) {
    lines.push('### 과거 기억 (관련 Shard)');
    for (const s of relevantShards.slice(0, 5)) {
      const age = formatAge(s.createdAt);
      const preview =
        s.content.length > 200
          ? s.content.slice(0, 200) + '…'
          : s.content;
      lines.push(`- [${age}] ${preview}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

// 모듈 공통 stopword 세트 (영어 주요 + 한국어 조사 일부).
const MODULE_STOPWORDS = new Set([
  'the','a','an','of','to','in','on','at','is','are','was','were','be','been','being',
  'i','my','me','we','our','you','your','he','she','it','they','them','this','that','these','those',
  'and','or','but','for','with','as','by','from','up','down','out','if','so','no','not','nor',
  'have','has','had','do','does','did','will','would','can','could','should','shall','may','might','must',
  'about','after','before','between','into','through','during','over','under','above','below','across',
  'just','then','than','too','very','really','also','even','only','still','well','good','great',
  '및','또는','그리고','하지만','그런데','그래서','그러나','즉','그','이','저','것','수','때','중',
]);

/**
 * chunk text 에서 display·index 용 핵심 구 추출.
 * "[user] I'm thinking of getting my car detailed soon. Do you know..." →
 * "thinking getting car detailed know..." (content words only, 60자 cap)
 * 2026-04-18 도입 (Phase 1 cleanup) — 이전엔 chunk.text.slice(0, 60) 그대로.
 */
function extractNodeLabel(text: string, maxChars = 60): string {
  const cleaned = text
    .replace(/\[(user|assistant|system)\]/gi, ' ') // 턴 태그 제거
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')              // 구두점 제거
    .trim();
  if (!cleaned) return text.slice(0, maxChars);
  const words = cleaned.split(/\s+/).filter(Boolean);
  const content = words.filter((w) => w.length >= 3 && !MODULE_STOPWORDS.has(w.toLowerCase()));
  const pick = content.length >= 3 ? content : words;
  const joined = pick.join(' ');
  return joined.length > maxChars ? joined.slice(0, maxChars) : joined;
}

function formatAge(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return '방금';
  if (mins < 60) return `${mins}분 전`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}시간 전`;
  const days = Math.floor(hours / 24);
  return `${days}일 전`;
}

// ── 엔진 클래스 ──────────────────────────────────

/**
 * Street 으로부터 materialize 된 scene (P2-S4 · 2026-04-20).
 *
 * "scene = street view + 자기장 view + node view" 의 세 관점을 한 단위로 묶는다.
 *   - coreNodes : LPA street label 이 같은 노드 (street 본체)
 *   - haloNodes : core 와 ≥MIN_CORE_LINK 개 edge 가 있는 1-hop 이웃 (자기장 reach)
 *   - shardIds  : core ∪ halo 가 걸친 shard 집합 (retrieval 시 후보)
 *
 * 기존 Scene (shard-grouping) 과는 별도로 유지 — node-region 관점의 새 layer.
 * P2-S5 retrieval A/B 에서 scene 엔드포인트로 사용 후보.
 */
export interface Scene {
  streetLabel: string;
  coreNodes: Set<string>;
  haloNodes: Set<string>;
  shardIds: Set<string>;
}

export class SpatialMemoryEngine {
  private store: JsonStore;
  private bm25 = new BM25Index();
  private shardBm25 = new BM25Index();
  private embeddingIndex = new EmbeddingIndex();
  private shardEmbeddingIndex = new EmbeddingIndex();
  private embeddingReady = false;
  private shardEmbeddingReady = false;

  /** shard embedding 청크 → 원본 shard id 역매핑 */
  private shardChunkToShard = new Map<string, string>();

  /** 스트리트 캐시 — rebuildSpatial() 시 갱신. */
  private streets: Map<string, StreetMembership> | null = null;

  /** 동(dong) centroid 벡터 — rebuildSpatial() 시 구축. 쿼리→동 매칭용. */
  private dongCentroids = new Map<string, Float32Array>();

  /** 동(dong) → 소속 노드 id 목록 */
  private dongMembers = new Map<string, string[]>();

  /** 노드 id → dong 역매핑 (2026-04-18 · SpatialAddress 에서 dong 제거 후 ADDRESS-FIRST scope 유지용) */
  private nodeToDong = new Map<string, string>();

  /** 구(district) centroid 벡터 — shard embedding 평균. 쿼리→구 매칭용. */
  private domainCentroids = new Map<string, Float32Array>();

  /** 구(district) → 소속 shard id 목록 */
  private domainShards = new Map<string, string[]>();

  /** shard → district 매핑 (anchor 노드의 domain 기반) */
  private shardToDomain = new Map<string, string>();

  /** shard → street 직접 매핑 — 노드 경유 없이 shard의 거리명 */
  private shardToStreet = new Map<string, string>();

  /** street → shard id 목록 직접 매핑 */
  private streetToShards = new Map<string, string[]>();

  /** street 인접 관계 — 노드 엣지로부터 구축, street 레벨 캐시 */
  private streetAdj = new Map<string, Set<string>>();

  /**
   * Street 기반 materialize 된 scene (P2-S4 · 2026-04-20).
   * key  = LPA street label (substreet 이 아닌 street)
   * val  = Scene { coreNodes, haloNodes, shardIds }
   * rebuildSpatial() 에서 streets 갱신 후 자동 채움.
   */
  private scenesByStreet = new Map<string, Scene>();

  /**
   * Shard → street scene labels 역인덱스 (P2-S6-A · 2026-04-20).
   * materializeScenes 에서 scenesByStreet 갱신 후 함께 채움.
   * retrieve 단계 rerank 축 5 (street-scene co-membership) 에서 O(1) 조회.
   */
  private shardToScenes = new Map<string, string[]>();

  /**
   * DistrictRegistry (2026-04-18 · Phase I).
   *
   *   districtUnits        : 구(DistrictUnit) id → Unit. 저장 시점 능동 배정으로 성장.
   *   shardToDistrictUnit  : shard id → 구 id. 재할당 없음 (Phase II Planner 에서만 변경).
   *   districtMode         : 배정 전략 — 'off' (미사용), 'similarity' (유사도), 'urban_plan' (지구단위계획).
   *                          env `DOSI_DISTRICT_MODE` 로 런타임 설정. 기본 'off' (Phase 1 baseline).
   *
   * Semantic Accumulation v1 (AddressProfile · post-hoc narrative) 은 raw digest 가
   * LLM noise 로 작용해 제거됨 (2026-04-18). 대신 DistrictUnit.character 를 프롬프트 노출.
   */
  private districtUnits = new Map<string, import('./types.js').DistrictUnit>();
  /** 2026-04-25 · §4.0c/d structural — shard → 입주한 모든 district ids (multi-membership).
   *  similarity/off 모드에서는 0~1 entry. entity/slot 모드에서는 다수.
   *  primary district (단수 호환) = districtIds.values().next().value (insertion order 첫번째). */
  private shardToDistrictUnits = new Map<string, Set<string>>();
  /**
   * districtMode 기본값 규칙 (Plan D · 2026-04-19):
   *   · DOSI_DISTRICT_MODE 가 명시되어 있으면 그 값 우선.
   *   · 명시 안 됐고 DOSI_DOMAIN_INFERENCE='llm'|'hybrid' 면 'similarity' 로 승격.
   *     (LLM 이 district 정보까지 주는 모드 → 그걸 쓸 수 있게 district 레이어 활성.)
   *   · 둘 다 미지정 → 'off' (이전과 동일).
   *
   * 2026-04-25 · 'entity' / 'slot' 모드 추가 (§4.0c structural).
   */
  private districtMode: 'off' | 'similarity' | 'urban_plan' | 'entity' | 'slot' = (() => {
    const explicit = process.env.DOSI_DISTRICT_MODE as 'off' | 'similarity' | 'urban_plan' | 'entity' | 'slot' | undefined;
    if (explicit) return explicit;
    const domainMode = process.env.DOSI_DOMAIN_INFERENCE ?? 'keyword';
    if (domainMode === 'llm' || domainMode === 'hybrid') return 'similarity';
    return 'off';
  })();

  /** 단수 호환 accessor — primary district = 첫번째 입주 district. similarity 모드 등에서 사용. */
  private getPrimaryDistrict(shardId: string): string | undefined {
    const set = this.shardToDistrictUnits.get(shardId);
    if (!set || set.size === 0) return undefined;
    return set.values().next().value;
  }

  /** shard 를 district 에 등록 (multi-membership). entity/slot 모드에서 다중 호출 가능. */
  private addShardToDistrict(shardId: string, unitId: string): void {
    let set = this.shardToDistrictUnits.get(shardId);
    if (!set) {
      set = new Set();
      this.shardToDistrictUnits.set(shardId, set);
    }
    set.add(unitId);
  }
  /** DistrictUnit id 생성 카운터. */
  private _districtCounter = 0;

  /**
   * Scene 네트워크 (2026-04-18 · Phase II).
   *
   *   clusterAdj         : scene id → adjacent scene ids (content token Jaccard >= cutoff)
   *   sceneTokenCache  : scene id → aggregated content tokens (member shards 합집합)
   *   scenePropagation : retrieval 시 scene 이웃까지 확장할지
   *                       'off'   = scene 무시 (baseline)
   *                       '1hop'  = 직접 인접 scene 의 shard 도 candidate 에 추가
   *                       '2hop'  = 2 단계 인접까지
   *   clusterAdjCutoff   : Jaccard threshold (진단 결과 0.10 sweet spot)
   *   scenePropagationWeight : propagated shard 점수 곱셈 계수 (< 1.0)
   *
   * 진단 근거:
   *   · diagnose-scene-network 에서 cutoff 0.10 → 10 components, mean deg 3.5
   *   · multi-session 기대 쌍의 91% 가 이 네트워크로 2-hop 이내 도달
   *   · LPA street(1 덩이)가 실패한 자리에 scene adjacency 가 자연스럽게 형성됨
   */
  private clusterAdj = new Map<string, Set<string>>();
  private sceneTokenCache = new Map<string, Set<string>>();
  private scenePropagation: 'off' | '1hop' | '2hop' =
    (process.env.DOSI_SCENE_PROPAGATION as 'off' | '1hop' | '2hop') ?? 'off';
  private clusterAdjCutoff = parseFloat(process.env.DOSI_SCENE_ADJ_CUTOFF ?? '0.10');
  private scenePropagationWeight = parseFloat(process.env.DOSI_SCENE_PROP_WEIGHT ?? '0.3');

  /**
   * Fix 3 · 2026-04-24 · Shard-level edge extension (Layer B 정식 구현).
   *
   * 설계: seed shards 에서 cross-shard edges 를 따라 연결된 shards 를 candidate
   *       pool 에 **추가**. scene-level propagation (clusterAdj Jaccard) 와 달리
   *       shard-level edge weight 를 직접 사용 → 의미-실재적 (semantically grounded)
   *       인접 탐색. Phase 1/2 측정에서 rerank weight 나 scene propagation 으로
   *       r@5 을 못 올린 이유는 candidate pool 자체가 고정됐기 때문 → Fix 3 가 pool
   *       확장 수단.
   *
   * Noise 제어: per-seed top-K · decay score · weight threshold 로 원치 않은
   *            shard 유입 억제.
   *
   * Env:
   *   DOSI_EDGE_EXTENSION       : 'off' | '1hop' (default 'off')
   *   DOSI_EDGE_EXTENSION_TOPK  : seed 마다 추가할 최대 shard 수 (default 10)
   *   DOSI_EDGE_EXTENSION_WEIGHT: propScore = minSeedScore × weight (default 0.3)
   *   DOSI_EDGE_EXTENSION_MIN_W : edge weight 최소 임계 (default 1.0)
   */
  private edgeExtension: 'off' | '1hop' =
    (process.env.DOSI_EDGE_EXTENSION as 'off' | '1hop') ?? 'off';
  private edgeExtensionTopK = parseInt(process.env.DOSI_EDGE_EXTENSION_TOPK ?? '10', 10);
  private edgeExtensionWeight = parseFloat(process.env.DOSI_EDGE_EXTENSION_WEIGHT ?? '0.3');
  private edgeExtensionMinW = parseFloat(process.env.DOSI_EDGE_EXTENSION_MIN_W ?? '1.0');
  /**
   * 2026-04-24 · Pilot 1 · Graph RAG 방향 실험
   *   'token'     = 현 default · buildCrossShardEdges 의 shared-token edges 사용
   *                 (Phase 3 에서 실효 0 확인)
   *   'embedding' = shard-shard cosine similarity · BM25 와 orthogonal 한
   *                 semantic signal 테스트. shardEmbeddingIndex 필요.
   * user 비전 (shard-as-node + emergent scene entity) 에 정합한 edge 축 실험.
   */
  private edgeKind: 'token' | 'embedding' =
    (process.env.DOSI_EDGE_KIND as 'token' | 'embedding') ?? 'token';
  private edgeExtensionMinCosine = parseFloat(process.env.DOSI_EDGE_EXTENSION_MIN_COSINE ?? '0.5');

  /**
   * Scene merge 정책 (2026-04-20 P1'-A · scene 형성 재설계).
   *
   * 배경: variant-divergence diag (50 scenes / 641 shards) 에서 scene 형성 붕괴
   *       관측. 원인: findOrCreateShardCluster 의 BM25 overlap 0.3 threshold 가 stopword
   *       를 거르지 않아 "I'm/looking/for/my/..." 류 boilerplate 만으로 30% 채움
   *       → 다른 topic 도 같은 scene 에 합쳐짐.
   *
   * 변경:
   *   1. extended stopword 로 query/summary 토큰 사전 필터.
   *   2. 유효 토큰 (필터 후) 3 미만이면 매칭 시도 skip — 새 scene 강제.
   *   3. threshold 0.3 → 0.5 상향.
   *   4. scene 당 shard 상한 cap — 초과 scene 은 매칭 후보 제외.
   *
   * env:
   *   DOSI_SCENE_MERGE_THRESHOLD     (default 0.5)
   *   DOSI_SCENE_MERGE_MAX_SHARDS    (default 30)
   *   DOSI_SCENE_MERGE_MIN_TOKENS    (default 3)
   *   DOSI_SCENE_MERGE_STOP=off      (legacy 0.3 + stopword 미적용)
   */
  private sceneMergeThreshold = parseFloat(process.env.DOSI_SCENE_MERGE_THRESHOLD ?? '0.5');
  private sceneMergeMaxShards = parseInt(process.env.DOSI_SCENE_MERGE_MAX_SHARDS ?? '30', 10);
  private sceneMergeMinTokens = parseInt(process.env.DOSI_SCENE_MERGE_MIN_TOKENS ?? '3', 10);
  private sceneMergeStopOn = process.env.DOSI_SCENE_MERGE_STOP !== 'off';

  /**
   * Scene merge 전용 stopword — pronoun · modal · article · prep · query boilerplate.
   * clusterAdjExtendedStop (DF 기반) 와 별개. ingest 시점부터 적용 가능해야 하므로 정적.
   */
  private static SCENE_MERGE_STOPWORDS = new Set<string>([
    // pronouns
    'i', 'im', 'me', 'my', 'mine', 'myself',
    'you', 'your', 'yours', 'yourself',
    'we', 'us', 'our', 'ours',
    'he', 'him', 'his', 'she', 'her', 'hers',
    'it', 'its', 'itself',
    'they', 'them', 'their', 'theirs',
    // aux / modal
    'am', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
    'do', 'does', 'did', 'doing', 'done',
    'have', 'has', 'had', 'having',
    'will', 'would', 'can', 'could', 'shall', 'should', 'may', 'might', 'must',
    // articles / determiners
    'a', 'an', 'the', 'this', 'that', 'these', 'those',
    'some', 'any', 'all', 'each', 'every', 'no', 'few', 'many', 'most', 'more', 'much',
    'other', 'another', 'such',
    // prepositions / conjunctions
    'of', 'in', 'on', 'at', 'to', 'for', 'with', 'from', 'by', 'as',
    'into', 'onto', 'about', 'over', 'under', 'between', 'through', 'across',
    'up', 'down', 'out', 'off', 'so', 'than', 'then',
    'and', 'or', 'but', 'if', 'because', 'since', 'while', 'although', 'though',
    'when', 'where', 'why', 'how', 'what', 'which', 'who', 'whom', 'whose',
    // negators / fillers
    'not', 'just', 'really', 'pretty', 'quite', 'very', 'too', 'also',
    'still', 'already', 'ever', 'never', 'always', 'often', 'sometimes',
    // user-query boilerplate (관측 기반 — top-5 거대 scene summary 에서 추출)
    'looking', 'trying', 'planning', 'thinking', 'wondering', 'hoping',
    'help', 'tips', 'advice', 'recommend', 'recommendations',
    'suggest', 'suggestions', 'suggesting',
    'know', 'think', 'thought', 'want', 'wanting', 'need', 'needs', 'needing',
    'go', 'goes', 'going', 'getting', 'get', 'gets', 'gotten',
    'make', 'made', 'making', 'takes', 'take', 'taking', 'took',
    'find', 'finds', 'found', 'finding', 'keep', 'kept', 'keeping',
    'use', 'using', 'used', 'see', 'saw', 'seeing',
    'like', 'likes', 'liked', 'liking',
    'one', 'two', 'three',
    'something', 'anything', 'everything', 'nothing',
    'someone', 'anyone', 'everyone',
    'way', 'ways', 'thing', 'things', 'kind', 'kinds', 'sort', 'sorts',
    'good', 'great', 'nice', 'better', 'best', 'bad', 'worse', 'worst',
    'new', 'old',
    'next', 'last', 'first', 'second',
    'today', 'tomorrow', 'yesterday', 'now', 'soon', 'later', 'recent', 'recently',
    'yes', 'yeah', 'yep', 'no', 'nope',
    'hi', 'hey', 'hello', 'thanks', 'please',
    'user', 'assistant', // chat role 라벨 누출 방어
    'bit', 'lot', 'lots', 'little', 'much',
    'here', 'there',
    'maybe', 'perhaps', 'probably', 'possibly',
    'much', 'few', 'several',
    'said', 'says', 'tell', 'told', 'telling', 'ask', 'asks', 'asked', 'asking',
    'really', 'actually', 'basically', 'definitely', 'absolutely',
    'feel', 'felt', 'feels', 'feeling',
    'seem', 'seems', 'seemed', 'seeming',
    'come', 'came', 'coming', 'comes',
    'put', 'puts', 'putting',
    'lately', 'recently', 'currently',
    'work', 'works', 'working', 'worked',
  ]);

  /** Phase III · Query rewriter (2026-04-18 v1.0, stub — default identity).
   *  env DOSI_QUERY_REWRITE ('off'|'heuristic'|'llm') 로 전환. NEXT-SESSION-PROMPT §2.C 참조. */
  private queryRewriter: QueryRewriter = getQueryRewriter();

  /** Plan C · Dynamic Domain Registry (2026-04-19).
   *  inferDomain 의 keyword fallback 문제 (LongMemEval 60Q 의 77.5% 가 'general')
   *  해결. embedding centroid + LLM 자연어 이름. env DOSI_DOMAIN_INFERENCE 로 활성:
   *    · 'keyword' (default) — 기존 동작 유지 (DomainRegistry 미사용)
   *    · 'llm' / 'hybrid'    — LLM 으로 자연어 domain 이름 생성, registry 에 등록
   *
   *  Default threshold (2026-04-19 Plan D 수정):
   *  0.78/0.75 = BGE-large embedding 튜닝값 (domain-registry.ts 주석 참조).
   *  이전 default 0.55/0.85 는 stale — Plan C v2 튜닝을 덮어쓰던 버그. */
  private domainRegistry: DomainRegistry = new DomainRegistry({
    admissionThreshold: parseFloat(process.env.DOSI_DOMAIN_ADMISSION ?? '0.78'),
    mergeThreshold: parseFloat(process.env.DOSI_DOMAIN_MERGE ?? '0.75'),
  });

  /** 2026-04-25 · embedding 모드 검증용 — 진단 스크립트가 ingest 후 도메인 분포 출력. */
  getDomainRegistrySnapshot(): Array<{
    id: string; name: string; memberCount: number; createdAt: number;
    spatialCenter: [number, number]; spatialMemberCount: number;
  }> {
    return this.domainRegistry.snapshot();
  }
  /** searchShardsOnlyMulti 에서 non-original variant 의 score decay.
   *  default 0.7 — 실험 근거 미확정, Phase III.5 QA ablation 에서 sweep 예정 (0.5 · 0.7 · 1.0). */
  private queryRewriteDecay = parseFloat(process.env.DOSI_QUERY_REWRITE_DECAY ?? '0.7');

  /** ⑥ 토큰 예산 관리 파라미터 (2026-04-18 P3 최적화 — env 노출).
   *  default 는 (다) Pilot (HANDOFF §8 Part A #5) + Phase 1 cleanup (#4) 에서 튜닝된 값.
   *  QA ablation 실험 편의를 위해 env 로 열어둠. 성능 회귀 주의 — default 변경 금지 권장. */
  private tokenBudget = parseInt(process.env.DOSI_TOKEN_BUDGET ?? '4000', 10);
  private highResMax = parseInt(process.env.DOSI_HIGH_RES_MAX ?? '1200', 10);
  private lowResMax = parseInt(process.env.DOSI_LOW_RES_MAX ?? '200', 10);

  /** V3 prompt layout — scene-grouped shards (2026-04-18, NEXT-SESSION-PROMPT §2.A).
   *  default 'scene-grouped' (V3 · Phase III 채택 2026-04-20 #41).
   *    · 60Q QA ablation: P2_beta_v3 + cg=street 가 P0 대비 Bin +8.4pp, Halluc −15pp, Missing −22pp.
   *    · cluster 서브그룹 렌더링 (P2-S6-F #40) 으로 street grouping 의 Halluc 회귀 해소.
   *  env DOSI_PROMPT_LAYOUT='flat'|'scene-grouped' 로 override 가능 (flat 은 V1 호환 경로).
   *  2026-04-20: ctor 시점에 env 1회 바인딩되어 after-ctor env 변경이 silently no-op.
   *    → setter 추가 (diag/ablation 에서 engine 재생성 비용 피하기 위함). */
  private promptLayout: 'flat' | 'scene-grouped' =
    (process.env.DOSI_PROMPT_LAYOUT as 'flat' | 'scene-grouped') ?? 'scene-grouped';

  /** promptLayout runtime 교체. diag/ablation 에서 engine 재생성 없이 variant 스위칭 용도.
   *  주의: resolveContext 호출 전에 set 해야 효과 있음. */
  setPromptLayout(layout: 'flat' | 'scene-grouped'): void {
    this.promptLayout = layout;
  }
  getPromptLayout(): 'flat' | 'scene-grouped' {
    return this.promptLayout;
  }

  /** Citation grouping runtime override (P2-S6-E · 2026-04-20).
   *  null → env DOSI_CITATION_GROUP 경로 (기존 multi-process 워크플로 호환).
   *  'scene' | 'street' → instance 필드가 env 덮어씀 (단일-process ablation 용).
   *  resolveContext §⑦ 이 매 호출마다 참조. */
  private citationGroupOverride: 'scene' | 'street' | null = null;
  setCitationGroup(mode: 'scene' | 'street' | null): void {
    this.citationGroupOverride = mode;
  }
  getCitationGroup(): 'scene' | 'street' {
    // 2026-04-24 · default 'scene' 으로 롤백. 근거:
    //   P2-S5 materializeStreetScenes 도입 후 cg=street 이 --sample 에서 Bin
    //   51.7% → 41.7% (−10pp), Missing 20.0% → 36.7% (+16.7pp) 회귀.
    //   SE=6.4pp (N=60) 기준 명백한 regression. 원인은 halo 흡수 폭증
    //   (10k scale 에서 avg 2.1 → 37.0). cg=scene 은 같은 구간에서 noise 수준.
    //   pre-S5 (#41, 2026-04-20) 에서는 street 이 scene 보다 3.4pp 앞섰으나
    //   SE 안. 롤백 시 실질 손실 없음.
    //   근본 수정 (street halo Top-K clip) 은 follow-up (docs/NEXT-SESSION-2026-04-22.md §A).
    //   env DOSI_CITATION_GROUP='scene'|'street' 로 override 가능.
    return this.citationGroupOverride ?? ((process.env.DOSI_CITATION_GROUP as 'scene' | 'street') ?? 'scene');
  }

  // NOTE: rerankCoherenceOn · rerankCityOn · rerankAncestryOn · rerankRecencyOn
  //       · rerankSceneOn 은 아래쪽 (line 494 근처) 에 이미 정의됨. Stage 1 BGE
  //       환경의 γ 역전 bisect 용 스위치. env 규약:
  //         DOSI_RERANK_COHERENCE=off   축 1 · street coherence
  //         DOSI_RERANK_CITY=off        축 1b · city (domain) coherence
  //         DOSI_RERANK_ANCESTRY=off    축 2 · DAG descendant
  //         DOSI_RERANK_RECENCY=off     축 3 · 24h 지수 감쇠
  //         DOSI_RERANK_SCENE=off       축 4 · scene 소속 공명

  /** Rerank 5-axis 개별 스위치 (2026-04-19 B1 · Stage 1 후속).
   *  BGE embedding 환경에서 γ 역전 (all 대비 hit@1 −1.7~3.3pp) 원인 bisect 용.
   *  default 는 전부 on = Phase II 검증된 동작.
   *  축별 off 시켜 Mac retrieval-quality 로 각 축 기여도 측정.
   *  env: DOSI_RERANK_COHERENCE | _ANCESTRY | _RECENCY | _SCENE | _CITY ('off' 로 disable) */
  private rerankCoherenceOn = process.env.DOSI_RERANK_COHERENCE !== 'off';
  private rerankAncestryOn = process.env.DOSI_RERANK_ANCESTRY !== 'off';
  private rerankRecencyOn = process.env.DOSI_RERANK_RECENCY !== 'off';
  private rerankSceneOn = process.env.DOSI_RERANK_SCENE !== 'off';
  private rerankCityOn = process.env.DOSI_RERANK_CITY !== 'off';
  // 축 5 (street-scene co-membership) — 2026-04-20 rollback.
  //   1k A/B 에서 r@1 −3.1pp / MRR −0.018 regression. 재랭크 axis 는 scope 확장이 안 됨.
  //   → S6-A' 에서 handoffMode='street' (새 Scene 기반 scope filter) 로 대체 예정.
  // private rerankStreetSceneOn = process.env.DOSI_RERANK_STREET_SCENE === 'on';

  /** Phase III · Anomaly cache (2026-04-18 P2 최적화).
   *  매 쿼리 O(S) 의 전체 scene 스캔 (24h 내 shard 카운트) 제거.
   *  TTL = 30s — 신규 shard 를 storeMemory/storeMemoryChunked 에서 invalidate 하므로
   *  자연 갱신. TTL 은 시각 window (24h) drift 에 대한 conservative 상한.
   *  Scene 이 anomaly 판정되는 기준 (recentCount ≥ 3) 은 유지.
   *  resolveContext 가 아닌 다른 mutation 경로 (direct store.addShard) 에서는
   *  호출자가 engine.invalidateAnomalyCache() 수동 호출 필요. */
  private _anomalyCache: Array<{ sceneId: string; summary: string; frequency: number }> | null = null;
  private _anomalyCacheAt = 0;
  private readonly ANOMALY_CACHE_TTL_MS = 30_000;

  private invalidateAnomalyCache(): void {
    this._anomalyCache = null;
    this._anomalyCacheAt = 0;
  }

  /**
   * 24h 내 shard ≥ 3 개인 scene 을 anomaly (최근 활발한 맥락) 로 수집.
   * shardMap 을 재사용하여 scene.shardIds 만 lookup — store.getShards() 선형검색 회피.
   * TTL 만료 시 재계산. 결과는 frequency 내림차순.
   */
  private computeAnomalies(
    shardMap: Map<string, Shard>,
    allScenes: ShardCluster[],
    now: number
  ): Array<{ sceneId: string; summary: string; frequency: number }> {
    if (this._anomalyCache && now - this._anomalyCacheAt < this.ANOMALY_CACHE_TTL_MS) {
      return this._anomalyCache;
    }
    const oneDayAgo = now - 24 * 60 * 60 * 1000;
    const anomalies: Array<{ sceneId: string; summary: string; frequency: number }> = [];
    for (const scene of allScenes) {
      let recentCount = 0;
      for (const sid of scene.shardIds) {
        const s = shardMap.get(sid);
        if (s && s.createdAt > oneDayAgo) recentCount++;
      }
      if (recentCount >= 3) {
        anomalies.push({ sceneId: scene.id, summary: scene.summary.slice(0, 150), frequency: recentCount });
      }
    }
    anomalies.sort((a, b) => b.frequency - a.frequency);
    this._anomalyCache = anomalies;
    this._anomalyCacheAt = now;
    return anomalies;
  }

  /**
   * D3' (2026-04-18) · Extended stopword — scene adjacency pseudo-bridge 제거.
   *
   * D1 에서 발견: Component 1 이 93/102 shards 를 한 덩이로 묶음. 원인 = 어시스턴트
   *   filler 말투 ("happy·these·specific·recommend" 등) 의 scene 간 공유 → 대화
   *   상투어 artifact 로 pseudo-bridge 형성. 실제 topical 관계 아님.
   *
   * 이 옵션이 활성되면:
   *   1. 모든 scene 의 token universe 에서 document frequency (# of scenes) 집계
   *   2. DF >= N * dfRatio 인 token 은 extended stopword 로 (상위 scene 에 두루 등장 = filler)
   *   3. clusterAdj 재계산 시 그 stopword 까지 제외한 토큰만 사용
   *
   * 결과 (D2' 진단): extended stopword 48 개 제거 + cutoff 0.10 → components 10→15,
   *   largest 13→8. pseudo-bridge 의 약 40% 제거.
   *
   * 기본 비활성 (0) — 기존 동작 유지. production 에서 활성시 설계 결정 필요.
   */
  private clusterAdjDfRatio = parseFloat(process.env.DOSI_SCENE_ADJ_DF_RATIO ?? '0');
  private clusterAdjExtendedStop = new Set<string>();

  setSceneAdjDfRatio(r: number): void {
    this.clusterAdjDfRatio = r;
  }

  /**
   * Scene → anchor shard 선정 (2026-04-18 · V4 handoff 실험).
   *   scene 의 "대표 shard" — scene 내 다른 shards 와 avg Jaccard 최고.
   *   MOIM handoff='anchor' 모드에서 "scene 이 대표로 내보내는 shard" 로 사용.
   *   singleton scene 의 경우 자기 자신. buildSceneNetwork 말미에 precompute.
   */
  private sceneAnchorShards = new Map<string, string[]>();

  setScenePropagation(mode: 'off' | '1hop' | '2hop'): void {
    this.scenePropagation = mode;
  }
  getScenePropagation(): 'off' | '1hop' | '2hop' {
    return this.scenePropagation;
  }
  getSceneNetworkSnapshot(): { cutoff: number; edges: number; components: number; largest: number } {
    let edges = 0;
    for (const adj of this.clusterAdj.values()) edges += adj.size;
    edges = edges / 2;
    // connected components
    const visited = new Set<string>();
    const comps: number[] = [];
    for (const n of this.clusterAdj.keys()) {
      if (visited.has(n)) continue;
      let size = 0;
      const q = [n];
      visited.add(n);
      while (q.length > 0) {
        const cur = q.pop()!;
        size++;
        for (const nb of this.clusterAdj.get(cur) ?? []) {
          if (!visited.has(nb)) { visited.add(nb); q.push(nb); }
        }
      }
      comps.push(size);
    }
    comps.sort((a, b) => b - a);
    return { cutoff: this.clusterAdjCutoff, edges, components: comps.length, largest: comps[0] ?? 0 };
  }

  /** DistrictMode 런타임 설정 (A/B 하네스 용). 새 ingest 부터 반영. */
  setDistrictMode(mode: 'off' | 'similarity' | 'urban_plan' | 'entity' | 'slot'): void {
    this.districtMode = mode;
  }
  getDistrictMode(): 'off' | 'similarity' | 'urban_plan' | 'entity' | 'slot' {
    return this.districtMode;
  }
  /** DistrictRegistry 현황 snapshot — 하네스/로깅 용. */
  getDistrictRegistrySnapshot(): {
    mode: string;
    units: number;
    admitted: number;
    rejected: number;
    /** 2026-04-25 · multi-membership 평균 (entity/slot 모드 진단). */
    avgMembershipsPerShard?: number;
    /** 2026-04-25 · entity 모드 — cross-domain entity 비율 (domainTags.length ≥ 2 인 entity 수 / 전체). */
    crossDomainEntityRatio?: number;
    /** 2026-04-25 · slot 모드 — slot 분포. */
    slotDistribution?: Record<string, number>;
  } {
    let rejected = 0;
    for (const u of this.districtUnits.values()) rejected += u.rejectedAttempts;
    let totalMemberships = 0;
    for (const set of this.shardToDistrictUnits.values()) totalMemberships += set.size;
    const admittedShards = this.shardToDistrictUnits.size;
    const out: {
      mode: string;
      units: number;
      admitted: number;
      rejected: number;
      avgMembershipsPerShard?: number;
      crossDomainEntityRatio?: number;
      slotDistribution?: Record<string, number>;
    } = {
      mode: this.districtMode,
      units: this.districtUnits.size,
      admitted: admittedShards,
      rejected,
    };
    if (admittedShards > 0) {
      out.avgMembershipsPerShard = totalMemberships / admittedShards;
    }
    if (this.districtMode === 'entity') {
      let crossDomain = 0, total = 0;
      for (const u of this.districtUnits.values()) {
        if (u.kind !== 'entity') continue;
        total++;
        if ((u.domainTags?.length ?? 0) >= 2) crossDomain++;
      }
      out.crossDomainEntityRatio = total > 0 ? crossDomain / total : 0;
    }
    if (this.districtMode === 'slot') {
      const dist: Record<string, number> = {};
      for (const u of this.districtUnits.values()) {
        if (u.kind !== 'slot' || !u.slot) continue;
        dist[u.slot] = (dist[u.slot] ?? 0) + u.shardIds.length;
      }
      out.slotDistribution = dist;
    }
    return out;
  }

  /**
   * 공간 흐름 진단용 accessor 묶음 (2026-04-18 · A' metrics).
   * 내부 맵들을 읽기전용 snapshot 으로 내보냄. 하네스가 A1~A4 산출할 때 사용.
   */
  getSpatialFlowSnapshot(): {
    districtUnits: ReadonlyMap<string, import('./types.js').DistrictUnit>;
    /** 단수 호환 — 각 shard 의 primary district. multi-membership 첫번째. */
    shardToDistrictUnit: ReadonlyMap<string, string>;
    /** 2026-04-25 · 복수 — 각 shard 가 입주한 모든 districts. */
    shardToDistrictUnits: ReadonlyMap<string, ReadonlySet<string>>;
    shardToStreet: ReadonlyMap<string, string>;
    streetToShards: ReadonlyMap<string, readonly string[]>;
    streetAdj: ReadonlyMap<string, ReadonlySet<string>>;
    shardToDomain: ReadonlyMap<string, string>;
    clusterAdj: ReadonlyMap<string, ReadonlySet<string>>;
  } {
    // 단수 호환 map 합성 — 각 shard 의 primary district.
    const flatMap = new Map<string, string>();
    for (const [sid, set] of this.shardToDistrictUnits) {
      const primary = set.values().next().value;
      if (primary) flatMap.set(sid, primary);
    }
    return {
      districtUnits: this.districtUnits,
      shardToDistrictUnit: flatMap,
      shardToDistrictUnits: this.shardToDistrictUnits,
      shardToStreet: this.shardToStreet,
      streetToShards: this.streetToShards,
      streetAdj: this.streetAdj,
      shardToDomain: this.shardToDomain,
      clusterAdj: this.clusterAdj,
    };
  }

  /** searchShardsOnly 의 공개 래퍼 (flow trace 용). */
  async searchSeedShards(query: string, k: number): Promise<Array<{ shardId: string; score: number }>> {
    const hits = await this.searchShardsOnly(query, k);
    return hits.map((h) => ({ shardId: h.shardId, score: h.score }));
  }

  /**
   * 공개 Retrieval API (P0 · 2026-04-20).
   *
   * 배경: resolveContext 가 LLM 컨텍스트 조립까지 겸하면서 DOSI_TOKEN_BUDGET
   *   (default 4000) cap 이 실제 retrieval 결과를 ~13 shard 로 자름
   *   (2026-04-20 miss-patterns 진단). recall@50 측정이 recall@~13 측정으로
   *   변질되고 있었음.
   *
   * 분리 목적:
   *   - MOIM / Mungi / 벤치마크가 token budget 영향 없이 순수 ranking 을 받도록
   *   - LLM 컨텍스트 조립은 resolveContext 유지 (prompt renderer, citations,
   *     token budget, scene prompt 모두 필요한 의존성)
   *   - DOSI 경계 회복: 공간 검색 = searchShards, 프롬프트 조립 = resolveContext
   *
   * 구현: resolveContext 의 tokenBudget 을 일시적으로 MAX 로 올려 같은 retrieval
   *   로직(seed → scene propagation → handoffMode → rerank → finalShardHits)
   *   을 재사용. relevantShards + lowResShards 합쳐 완전한 ranking 반환.
   *   → resolveContext 코드 변경 0, 회귀 위험 없음.
   *
   * @param query         자연어 질의
   * @param topK          반환할 shard 상한 (default 50). rerank 슬라이스에 동일 적용.
   * @param options.includeSceneShards  scene sibling shard 추가 여부 (default true)
   * @param options.handoffMode         scene scope 전략 (default 'gamma')
   *
   * @returns shards: score 내림차순, 최대 topK (또는 sibling 추가로 topK 초과 가능)
   *          scores: shardId → 최종 score
   *          activatedClusters: citation 에 포함된 모든 scene id (MOIM 추론 힌트)
   *          seedClusters: BM25/vector 가 직접 hit 한 scene id (vs propagated)
   */
  async searchShards(
    query: string,
    topK: number = 50,
    options: {
      includeSceneShards?: boolean;
      handoffMode?: 'all' | 'anchor' | 'beta' | 'gamma' | 'street';
    } = {}
  ): Promise<{
    shards: Shard[];
    scores: Map<string, number>;
    activatedClusters: Set<string>;
    seedClusters: Set<string>;
  }> {
    const oldBudget = this.tokenBudget;
    // MAX_SAFE_INTEGER 로 올려 budget winnowing 우회.
    // highResMax / lowResMax 는 content preview 길이만 제한 (ranking 에 무관).
    this.tokenBudget = Number.MAX_SAFE_INTEGER;
    try {
      const r = await this.resolveContext(query, topK, options);

      // relevantShards (highRes) + lowResShards.shard 를 순서대로 합침.
      //   budget=MAX 이므로 실제로는 거의 모두 highRes 에 들어감.
      //   lowResShards 는 consolidated shard (digest 만 노출) 가 주로 차지.
      const combined: Shard[] = [
        ...r.relevantShards,
        ...((r.lowResShards ?? []).map((l) => l.shard)),
      ];
      const seen = new Set<string>();
      const dedup: Shard[] = [];
      for (const s of combined) {
        if (seen.has(s.id)) continue;
        seen.add(s.id);
        dedup.push(s);
      }
      const shards = dedup.slice(0, topK);

      const scores = new Map<string, number>();
      for (const c of r.citations ?? []) {
        for (const s of c.shards) scores.set(s.shardId, s.score);
      }

      const activatedClusters = new Set<string>();
      const seedClusters = new Set<string>();
      for (const c of r.citations ?? []) {
        activatedClusters.add(c.sceneId);
        if (c.reason === 'seed') seedClusters.add(c.sceneId);
      }

      return { shards, scores, activatedClusters, seedClusters };
    } finally {
      this.tokenBudget = oldBudget;
    }
  }

  /** 하이브리드 점수 병합 가중치 — α*BM25 + (1-α)*embedding */
  private readonly ALPHA = 0.3;

  /** 비동기 rebuild 중복 실행 방지 — 진행 중인 Promise */
  private _pendingRebuild: Promise<void> | null = null;
  private _rebuildQueued = false;
  /** Bulk ingest mode — true이면 scheduleRebuild 가 no-op. 벤치마크·harness의 대량 인제스트용. */
  private _bulkMode = false;

  constructor(store: JsonStore) {
    this.store = store;
    this.rebuildIndexSync();
  }

  /**
   * Bulk ingest 모드 토글.
   * true로 설정하면:
   *   - scheduleRebuild 호출이 무시됨 (async rebuild 지연)
   *   - rebuildIndexSync 도 no-op (sync BM25 재구축 지연)
   *   - chunkWithEmbedding 대신 chunkSync (문장별 embedding 생략)
   *   - placeByEmbedding 대신 domain centroid fallback
   *   - cross-shard 엣지 생성 생략
   *   - store.scheduleSave 도 no-op (디스크 write 지연)
   * 인제스트 완료 후 반드시 false로 되돌리고 rebuildIndex/rebuildSpatial/store.flush 수동 호출.
   */
  setBulkMode(enabled: boolean): void {
    this._bulkMode = enabled;
    this.store.setBulkMode(enabled);
  }

  /**
   * Embedding + 공간 구조 비동기 갱신 (debounce).
   * 이미 실행 중이면 큐에 1회만 예약. 중복 호출 방지.
   * bulkMode일 때는 no-op (호출자가 인제스트 후 수동으로 rebuild 해야 함).
   */
  scheduleRebuild(): void {
    if (this._bulkMode) return;
    if (this._pendingRebuild) {
      // 이미 실행 중 → 끝나면 한 번 더 실행하도록 예약
      this._rebuildQueued = true;
      return;
    }
    this._pendingRebuild = this.rebuildIndex()
      .then(() => this.rebuildSpatial())
      .catch((err) => console.error('[dosi] 인제스트 후 공간 갱신 실패:', err))
      .finally(() => {
        this._pendingRebuild = null;
        if (this._rebuildQueued) {
          this._rebuildQueued = false;
          this.scheduleRebuild();
        }
      });
  }

  /** BM25 인덱스만 동기 재구축 (생성자용). bulkMode에선 no-op — 호출자가 끝나고 명시 rebuild. */
  private rebuildIndexSync(): void {
    if (this._bulkMode) return;
    this.bm25.build(this.store.getNodes());
    // Shard BM25 인덱스 — shard.content를 노드처럼 인덱싱
    const shards = this.store.getShards();
    const shardDocs = shards.map((s) => ({
      id: s.id,
      label: s.content,
      domain: 'general' as Domain,
      x: 0, y: 0,
      narrative: '',
    })) as GraphNode[];
    this.shardBm25.build(shardDocs);
  }

  /** Public bulk-exit helper — bulk mode 종료 직후 BM25 수동 재구축용. */
  rebuildBM25Sync(): void {
    const prev = this._bulkMode;
    this._bulkMode = false;
    this.rebuildIndexSync();
    this._bulkMode = prev;
  }

  /** Public — bulk 모드 중 지연된 store JSON write를 일괄 flush. */
  flushStore(): void {
    this.store.flush();
  }

  /** BM25 + Embedding 인덱스 재구축 — 노드 + shard 양쪽. */
  async rebuildIndex(): Promise<void> {
    const nodes = this.store.getNodes();
    const shards = this.store.getShards();

    // ── 노드 인덱스 ──
    this.bm25.build(nodes);

    const nodeDocs = nodes.map((n) => ({
      id: n.id,
      text: `${n.label} ${n.narrative ?? ''}`,
    }));
    try {
      await this.embeddingIndex.build(nodeDocs);
      this.embeddingReady = true;
    } catch (err) {
      console.error('[dosi] embedding 인덱스 구축 실패 (BM25 단독 모드):', err);
      this.embeddingReady = false;
    }

    // ── Shard 인덱스 ──
    const shardBm25Docs = shards.map((s) => ({
      id: s.id,
      label: s.content,
      domain: 'general' as Domain,
      x: 0, y: 0,
      narrative: '',
    })) as GraphNode[];
    this.shardBm25.build(shardBm25Docs);

    // Shard embedding — 원문을 ~400자 청크로 분할해 각각 인덱싱
    // all-MiniLM-L6-v2 토큰 한계(256)에 맞춰 청크 크기 설정
    const CHUNK_SIZE = 400;
    const CHUNK_OVERLAP = 80;
    const shardEmbDocs: Array<{ id: string; text: string }> = [];
    this.shardChunkToShard.clear();

    for (const s of shards) {
      const text = s.content;
      if (text.length <= CHUNK_SIZE) {
        // 짧은 shard는 그대로
        shardEmbDocs.push({ id: s.id, text });
        this.shardChunkToShard.set(s.id, s.id);
      } else {
        // 긴 shard는 청크 분할
        let offset = 0;
        let chunkIdx = 0;
        while (offset < text.length) {
          const chunk = text.slice(offset, offset + CHUNK_SIZE);
          if (chunk.length < 40) break; // 너무 짧은 꼬리 무시
          const chunkId = `${s.id}__c${chunkIdx}`;
          shardEmbDocs.push({ id: chunkId, text: chunk });
          this.shardChunkToShard.set(chunkId, s.id);
          offset += CHUNK_SIZE - CHUNK_OVERLAP;
          chunkIdx++;
        }
      }
    }

    try {
      await this.shardEmbeddingIndex.build(shardEmbDocs);
      this.shardEmbeddingReady = true;
      console.error(`[dosi] shard embedding: ${shards.length}개 shard → ${shardEmbDocs.length}개 청크`);
    } catch (err) {
      console.error('[dosi] shard embedding 인덱스 구축 실패:', err);
      this.shardEmbeddingReady = false;
    }
  }

  /**
   * Plan D · Post-ingest replacement pass (2026-04-19).
   *
   * bulkMode 인제스트는 성능상 placeBySpatialContext 를 bypass 하고 centroid+jitter
   * 로 노드를 배치한다. 그 결과 같은 domain 노드들이 한 곳에 뭉쳐 district 분해가 안 됨.
   *
   * 이 메서드는 embedding 이 모두 준비된 시점(`rebuildIndex` 완료 후, `rebuildSpatial`
   * 직전)에 호출되어, 각 노드의 chunk 텍스트로 LLM 캐시를 조회하고 placeBySpatialContext
   * 로 x/y 를 재계산한다. LLM 재호출 없이 기존 캐시만 사용 (비용 0).
   *
   * 호출 순서 (benchmark/alpha):
   *   1. bulk ingest (centroid+jitter 배치)
   *   2. buildCrossShardEdges
   *   3. bulkMode OFF + flushStore + rebuildBM25Sync + rebuildIndex
   *   4. ⇢ repositionByPlanD ()  ← 이 메서드
   *   5. rebuildSpatial (주소 재산출)
   *
   * DOSI_DOMAIN_INFERENCE 가 'llm' 이거나 'hybrid' 아닐 때 no-op.
   */
  async repositionByPlanD(): Promise<{
    repositioned: number;
    noCache: number;
    failed: number;
    totalNodes: number;
  }> {
    const mode = process.env.DOSI_DOMAIN_INFERENCE ?? 'keyword';
    if (mode === 'keyword') {
      return { repositioned: 0, noCache: 0, failed: 0, totalNodes: 0 };
    }
    if (!this.embeddingReady) {
      console.error('[dosi][repositionByPlanD] embedding 미준비 — skip');
      return { repositioned: 0, noCache: 0, failed: 0, totalNodes: 0 };
    }
    const { peekSpatialContext } = await import('./domain-inferer.js');
    const nodes = this.store.getNodes();
    const vecs = this.embeddingIndex.getVectors();
    // 방어적 복사 — 루프 중 배치가 갱신돼도 다음 iteration 에 반영되게.
    const existingNodes = nodes.slice();
    let repositioned = 0, noCache = 0, failed = 0;

    for (let i = 0; i < existingNodes.length; i++) {
      const node = existingNodes[i];
      try {
        // narrative 없는 노드 (legacy label-only) 는 skip — chunk 텍스트 없으면 캐시 조회 불가.
        const text = node.narrative;
        if (!text) { noCache++; continue; }
        const ctx = await peekSpatialContext(text);
        if (!ctx) { noCache++; continue; }
        const domainId = this.domainRegistry.findDomainIdByName(ctx.city);
        const domainCenter = domainId
          ? this.domainRegistry.getSpatialCenter(domainId)
          : undefined;
        const domainSpread = domainId
          ? this.domainRegistry.getSpatialSpread(domainId)
          : 0.05;
        // 자기 자신은 존재노드 리스트에서 제외 (self-anchor 방지).
        const peers = existingNodes.filter((n) => n.id !== node.id);
        const [x, y] = await placeBySpatialContext(
          text,
          ctx.city,
          ctx.district || null,
          null,
          domainCenter,
          domainSpread,
          peers,
          vecs
        );
        const clampedX = +Math.max(0.02, Math.min(0.98, x)).toFixed(3);
        const clampedY = +Math.max(0.02, Math.min(0.98, y)).toFixed(3);
        // 좌표 갱신 — mutable update 후 store.addNode (findIndex-dedupe 덮어쓰기).
        node.x = clampedX;
        node.y = clampedY;
        this.store.addNode(node);
        if (domainId) {
          this.domainRegistry.attachSpatial(domainId, clampedX, clampedY);
        }
        repositioned++;
      } catch (err) {
        failed++;
        if (process.env.DOSI_DEBUG) {
          console.error(`[dosi][repositionByPlanD] node ${node.id} 실패:`, err);
        }
      }
    }

    console.error(
      `[dosi][repositionByPlanD] total=${existingNodes.length} · ` +
      `repositioned=${repositioned} · noCache=${noCache} · failed=${failed}`
    );
    return { repositioned, noCache, failed, totalNodes: existingNodes.length };
  }

  /**
   * 공간 구조 재구축 — 주소 산출 + 스트리트 발견 + 동 클러스터링.
   * rebuildIndex() 후 호출. 노드에 address, street 필드 기록.
   */
  async rebuildSpatial(): Promise<void> {
    const nodes = this.store.getNodes();
    const edges = this.store.getEdges();

    // 1. 동(Dong) 클러스터링 — 내부 retrieval decay 용으로만 유지
    //    (SpatialAddress 에서는 제외, 2026-04-18.  DistrictUnit 이 역할 대체.)
    let dongMap: Map<string, string>;
    if (this.embeddingReady) {
      dongMap = clusterToDong(nodes, this.embeddingIndex.getVectors());
    } else {
      dongMap = new Map(nodes.map((n) => [n.id, n.domain]));
    }

    // 2. 주소 산출 — domain 기본 주입. districtId / districtIds 는 DistrictRegistry 가
    //    저장 시점에 주입한 값을 유지. 2026-04-25 · multi-membership (entity/slot) 도 보존.
    const addresses = assignAllAddresses(nodes);
    const nodesById = new Map(nodes.map((n) => [n.id, n]));
    for (const [nodeId, addr] of addresses) {
      const existing = nodesById.get(nodeId)?.address;
      const merged: SpatialAddress = { ...addr };
      if (existing?.districtId) merged.districtId = existing.districtId;
      if (existing?.districtIds && existing.districtIds.length > 0) {
        merged.districtIds = existing.districtIds.slice();
      }
      this.store.updateNodeAddress(nodeId, merged);
    }

    // 3. 스트리트 발견 (LPA)
    this.streets = discoverStreets(nodes, edges);
    for (const [nodeId, membership] of this.streets) {
      this.store.updateNodeStreet(nodeId, membership);
    }

    // 3b. Street → Scene (P2-S4 · 2026-04-20).
    //     LPA street label 별로 core(=street members) ∪ halo(=core 와 ≥MIN_CORE_LINK 이웃)
    //     을 묶어 node-region 관점의 scene 으로 정착. 기존 Scene (shard-grouping) 과 병행.
    this.materializeScenes(nodes, edges);

    // 4. 동(Dong) centroid 벡터 구축 — 쿼리→동 매칭용 (내부 retrieval scope)
    this.dongCentroids.clear();
    this.dongMembers.clear();
    this.nodeToDong.clear();

    // dongMap: nodeId → dongName. 이걸 뒤집어 dongName → nodeId[], 그리고 nodeToDong 역매핑.
    for (const [nodeId, dongName] of dongMap) {
      this.nodeToDong.set(nodeId, dongName);
      const arr = this.dongMembers.get(dongName);
      if (arr) arr.push(nodeId);
      else this.dongMembers.set(dongName, [nodeId]);
    }

    // 각 동의 centroid = 소속 노드 embedding 벡터의 평균
    if (this.embeddingReady) {
      const vecs = this.embeddingIndex.getVectors();
      for (const [dongName, memberIds] of this.dongMembers) {
        const memberVecs = memberIds
          .map((id) => vecs.get(id))
          .filter((v): v is Float32Array => v != null);
        if (memberVecs.length === 0) continue;

        const dim = memberVecs[0].length; // 384
        const avg = new Float32Array(dim);
        for (const v of memberVecs) {
          for (let i = 0; i < dim; i++) avg[i] += v[i];
        }
        // normalize to unit vector
        let norm = 0;
        for (let i = 0; i < dim; i++) {
          avg[i] /= memberVecs.length;
          norm += avg[i] * avg[i];
        }
        norm = Math.sqrt(norm);
        if (norm > 1e-8) {
          for (let i = 0; i < dim; i++) avg[i] /= norm;
        }
        this.dongCentroids.set(dongName, avg);
      }
    }

    // 5. 구(District) centroid — shard embedding 기반
    //    shard → anchor 노드 → domain(= district) → shard embedding 평균
    this.domainCentroids.clear();
    this.domainShards.clear();
    this.shardToDomain.clear();

    const shards = this.store.getShards();
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));

    // shard → district 매핑 (anchor 노드 중 최빈 domain)
    for (const s of shards) {
      const domainCounts = new Map<string, number>();
      for (const aid of s.anchorNodeIds) {
        const node = nodeMap.get(aid);
        if (node) {
          domainCounts.set(node.domain, (domainCounts.get(node.domain) ?? 0) + 1);
        }
      }
      // 최빈 domain = district
      let bestDomain = 'general';
      let bestCount = 0;
      for (const [d, c] of Array.from(domainCounts.entries())) {
        if (c > bestCount) { bestDomain = d; bestCount = c; }
      }
      this.shardToDomain.set(s.id, bestDomain);
      const arr = this.domainShards.get(bestDomain);
      if (arr) arr.push(s.id);
      else this.domainShards.set(bestDomain, [s.id]);
    }

    // 구별 shard embedding 평균으로 centroid 구축
    if (this.shardEmbeddingReady) {
      const shardVecs = this.shardEmbeddingIndex.getVectors();
      for (const [district, shardIds] of Array.from(this.domainShards.entries())) {
        // shard 청크 벡터들을 모아서 평균
        const vecs: Float32Array[] = [];
        for (const sid of shardIds) {
          // 직접 shard id로 벡터가 있으면 사용
          const directVec = shardVecs.get(sid);
          if (directVec) { vecs.push(directVec); continue; }
          // 청크 벡터들 수집
          for (const [chunkId, parentId] of Array.from(this.shardChunkToShard.entries())) {
            if (parentId === sid) {
              const cv = shardVecs.get(chunkId);
              if (cv) vecs.push(cv);
            }
          }
        }
        if (vecs.length === 0) continue;

        const dim = vecs[0].length;
        const avg = new Float32Array(dim);
        for (const v of vecs) {
          for (let i = 0; i < dim; i++) avg[i] += v[i];
        }
        let norm = 0;
        for (let i = 0; i < dim; i++) {
          avg[i] /= vecs.length;
          norm += avg[i] * avg[i];
        }
        norm = Math.sqrt(norm);
        if (norm > 1e-8) {
          for (let i = 0; i < dim; i++) avg[i] /= norm;
        }
        this.domainCentroids.set(district, avg);
      }
    }

    // 6. shard → street / city 직접 매핑 (노드 경유 없이 shard 레벨에서 사용)
    this.shardToStreet.clear();
    this.streetToShards.clear();
    this.streetAdj.clear();

    if (this.streets && this.streets.size > 0) {
      for (const s of shards) {
        // shard의 anchor 노드 중 street 정보가 있는 것의 최빈 street
        const streetCounts = new Map<string, number>();
        for (const aid of s.anchorNodeIds) {
          const mem = this.streets.get(aid);
          if (mem) streetCounts.set(mem.street, (streetCounts.get(mem.street) ?? 0) + 1);
        }
        let bestStreet = '';
        let bestCount = 0;
        for (const [st, c] of Array.from(streetCounts.entries())) {
          if (c > bestCount) { bestStreet = st; bestCount = c; }
        }
        if (bestStreet) {
          this.shardToStreet.set(s.id, bestStreet);
          const arr = this.streetToShards.get(bestStreet);
          if (arr) arr.push(s.id);
          else this.streetToShards.set(bestStreet, [s.id]);
        }
      }

      // street 간 인접 관계 (노드 엣지로부터 — 여기서 한 번만 구축)
      for (const e of edges) {
        const sA = this.streets.get(e.source);
        const sB = this.streets.get(e.target);
        if (sA && sB && sA.street !== sB.street) {
          if (!this.streetAdj.has(sA.street)) this.streetAdj.set(sA.street, new Set());
          if (!this.streetAdj.has(sB.street)) this.streetAdj.set(sB.street, new Set());
          this.streetAdj.get(sA.street)!.add(sB.street);
          this.streetAdj.get(sB.street)!.add(sA.street);
        }
      }
    }

    // DistrictUnit 재노출 — shard 의 address.districtIds 를 shardToDistrictUnits multi-map 으로 복원.
    //  (districtUnits 자체는 store 영속 또는 storeMemoryChunked 훅에서 갱신됨.)
    //  2026-04-25 · entity/slot 모드 지원 — districtIds 복수 → multi-membership 그대로 복원.
    this.shardToDistrictUnits.clear();
    const nodeMapForUnit = new Map(nodes.map((n) => [n.id, n]));
    for (const s of shards) {
      for (const aid of s.anchorNodeIds) {
        const node = nodeMapForUnit.get(aid);
        if (!node?.address) continue;
        // 복수 districtIds 우선, 없으면 단수 districtId 호환.
        const ids = node.address.districtIds ?? (node.address.districtId ? [node.address.districtId] : []);
        for (const unitId of ids) this.addShardToDistrict(s.id, unitId);
        if (ids.length > 0) break;  // 첫 anchor 에서 정보 얻으면 중단 (LLM 모드 호환)
      }
    }

    console.error(
      `[dosi] 공간 구조 재구축: ${addresses.size}개 주소, ${this.streets.size}개 스트리트 멤버, ` +
      `${this.dongCentroids.size}개 동 centroid, ${this.domainCentroids.size}개 시 centroid, ` +
      `${this.shardToStreet.size}개 shard→street, ${this.streetToShards.size}개 street, ` +
      `${this.streetAdj.size}개 street 인접, ${this.districtUnits.size}개 구(DistrictUnit · ${this.districtMode})`
    );

    // Scene 네트워크 구축 (Phase II · 2026-04-18) — street/구 와 독립된 navigation 층
    this.buildSceneNetwork();
  }

  // ─────────────────────────────────────────────────────────────
  // DistrictRegistry — 저장 시점 능동 배정 (2026-04-18 Phase I)
  //
  //   저장 파이프라인에서 shard 생성 직후 `findOrAdmitDistrictUnit` 호출.
  //   mode 에 따라 similarity / urban_plan / off 전략 적용.
  //   결과로 node.address.districtId 가 주입됨.
  // ─────────────────────────────────────────────────────────────

  /**
   * shard 의 구(DistrictUnit) 배정 — 단수 (primary). multi-membership 모드(entity/slot)
   * 에서도 첫번째 등록 district 만 반환. 호환성 wrapper.
   */
  findOrAdmitDistrictUnit(
    shard: import('./types.js').Shard,
    anchorNodes: GraphNode[],
    llmHint?: { district?: string; character?: string }
  ): string | null {
    const ids = this.findOrAdmitDistrictUnits(shard, anchorNodes, llmHint);
    return ids[0] ?? null;
  }

  /**
   * 2026-04-25 · §4.0c/d structural — shard 의 모든 district 배정 (multi-membership).
   *
   * Returns: 배정된 구 id 배열. 빈 배열이면 미배정 (mode=off 등).
   *
   * 전략:
   *   off         → []
   *   similarity  → [single id]  · 시 안에서 최고 유사도 구에 편입 (기존 동작)
   *   urban_plan  → [single id]  · admissionThreshold 검사 (기존 동작)
   *   entity      → [N ids]      · shard 가 언급한 각 entity keyword → entity-district 멀티 입주.
   *                                 unit.domainTags 에 shard.domain 누적 (cross-domain entity 검출).
   *   slot        → [≤5 ids]     · shard 의 (domain, slot) 쌍별로 district 입주.
   *                                 한 shard 가 여러 slot 의 entity 언급 시 여러 district.
   */
  findOrAdmitDistrictUnits(
    shard: import('./types.js').Shard,
    anchorNodes: GraphNode[],
    llmHint?: { district?: string; character?: string }
  ): string[] {
    if (this.districtMode === 'off') return [];
    if (anchorNodes.length === 0) return [];

    // entity / slot 모드는 별도 헬퍼로 분기 (multi-membership)
    if (this.districtMode === 'entity') {
      return this._admitEntityDistricts(shard, anchorNodes);
    }
    if (this.districtMode === 'slot') {
      return this._admitSlotDistricts(shard, anchorNodes);
    }

    // 이하 similarity / urban_plan — 기존 단수 경로

    // 대표 domain (시) = anchor 다수결
    const domainFreq = new Map<string, number>();
    for (const n of anchorNodes) domainFreq.set(n.domain, (domainFreq.get(n.domain) ?? 0) + 1);
    const domain = [...domainFreq.entries()].sort((a, b) => b[1] - a[1])[0][0];

    const keywords = this._extractShardKeywords(shard, anchorNodes);
    if (keywords.length === 0 && !llmHint?.district) return [];

    // Plan D · 1차 매칭: LLM district 이름이 기존 unit.llmDistrict 와 같으면 즉시 편입.
    //   기존 코드 경로에는 영향 없음 (llmHint.district 없으면 skip).
    const llmDistrict = llmHint?.district?.trim().toLowerCase();
    if (llmDistrict) {
      for (const unit of this.districtUnits.values()) {
        if (unit.domain !== domain) continue;
        const uLlm = (unit as unknown as { llmDistrict?: string }).llmDistrict;
        if (uLlm && uLlm.toLowerCase() === llmDistrict) {
          this._admitToDistrictUnit(unit, shard, keywords);
          return [unit.id];
        }
      }
    }

    // 2차 매칭: 시(domain) 안의 기존 구 후보 중 키워드 overlap 최고
    const candidates: Array<{ unit: import('./types.js').DistrictUnit; score: number }> = [];
    for (const unit of this.districtUnits.values()) {
      if (unit.domain !== domain) continue;
      candidates.push({ unit, score: this._districtOverlap(unit.keywords, keywords) });
    }
    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];

    if (this.districtMode === 'similarity') {
      // threshold 없음 — overlap 0.05 이상이면 편입, 아니면 신설
      if (best && best.score >= 0.05) {
        this._admitToDistrictUnit(best.unit, shard, keywords, llmHint);
        return [best.unit.id];
      }
    } else if (this.districtMode === 'urban_plan') {
      // urban_plan — 지구단위계획
      if (best && best.score >= best.unit.admissionThreshold) {
        this._admitToDistrictUnit(best.unit, shard, keywords, llmHint);
        return [best.unit.id];
      } else if (best) {
        best.unit.rejectedAttempts++;
      }
    }

    // 편입 실패/후보 없음 → 신규 구 개설 (LLM character/district 반영)
    return [this._openNewDistrictUnit(domain, shard, keywords, llmHint)];
  }

  /** shard 편입 — keyword drift + character 갱신 + stability 증가.
   *  Plan D — llmHint.character 가 있으면 LLM 자연어 character 를 우선 보존.
   *  기존 LLM character 가 이미 있어도 새 hint 가 있으면 덮어쓰기 (최신 정보 우선). */
  private _admitToDistrictUnit(
    unit: import('./types.js').DistrictUnit,
    shard: import('./types.js').Shard,
    newKeywords: string[],
    llmHint?: { district?: string; character?: string }
  ): void {
    unit.shardIds.push(shard.id);
    unit.totalShards = unit.shardIds.length;
    unit.lastActiveAt = Date.now();
    // keyword drift (기존 + 신규 빈도 합산 · 상위 10 유지)
    const freq = new Map<string, number>();
    for (const k of unit.keywords) freq.set(k, (freq.get(k) ?? 0) + 2);  // 기존 가중
    for (const k of newKeywords) freq.set(k, (freq.get(k) ?? 0) + 1);
    unit.keywords = Array.from(freq.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([k]) => k);
    // Plan D · character 규칙:
    //   · hint.character 있음 → LLM 자연어 보존/갱신
    //   · hint.character 없고 기존 character 가 LLM 형식 (한글/공백 포함) → 기존 유지
    //   · 위 둘 다 아님 → keyword digest fallback
    const hintChar = llmHint?.character?.trim();
    const existingLooksLLM = unit.character && !unit.character.includes(' / ') && unit.character.length > 10;
    if (hintChar) {
      unit.character = hintChar;
    } else if (!existingLooksLLM) {
      unit.character = this._buildCharacterDigest(unit.domain, unit.keywords);
    }
    // LLM district 도 최신 힌트로 갱신 (같은 district 이름이 반복되면 안정화)
    if (llmHint?.district) {
      (unit as unknown as { llmDistrict?: string }).llmDistrict = llmHint.district;
    }
    unit.characterStability = Math.min(1, unit.totalShards / 10);
    this.addShardToDistrict(shard.id, unit.id);
  }

  /** 새 구 개설.
   *  Plan D — llmHint 가 있으면 character 와 llmDistrict 를 저장 (향후 매칭용).
   *  id 는 기존 포맷 `{domain}-gu-N` 유지. 자연어 이름은 character 로만 노출. */
  private _openNewDistrictUnit(
    domain: string,
    shard: import('./types.js').Shard,
    keywords: string[],
    llmHint?: { district?: string; character?: string }
  ): string {
    const id = `${domain}-gu-${++this._districtCounter}`;
    const now = Date.now();
    const admissionThreshold = this.districtMode === 'urban_plan' ? 0.25 : 0;
    const character =
      (llmHint?.character && llmHint.character.trim()) ||
      this._buildCharacterDigest(domain, keywords);
    const unit: import('./types.js').DistrictUnit = {
      id,
      domain,
      character,
      keywords: keywords.slice(0, 10),
      shardIds: [shard.id],
      totalShards: 1,
      createdAt: now,
      lastActiveAt: now,
      characterStability: 0.1,
      rejectedAttempts: 0,
      admissionThreshold,
    };
    // Plan D — LLM 이 준 district 자연어 이름을 unit 에 저장 (향후 동일 이름 청크 즉시 매칭용).
    //   types.ts 의 DistrictUnit 에 필드 추가 없이 동적 프로퍼티로 append (원칙 4 존중).
    if (llmHint?.district) {
      (unit as unknown as { llmDistrict?: string }).llmDistrict = llmHint.district;
    }
    this.districtUnits.set(id, unit);
    this.addShardToDistrict(shard.id, id);
    return id;
  }

  // ── 2026-04-25 · §4.0c/d structural — entity / slot district 등록 ──

  /** entity-district key index — entity keyword → DistrictUnit id (lazy 생성). */
  private _entityDistrictIndex = new Map<string, string>();

  /** slot-district key index — `${domain}::${slot}` → DistrictUnit id (lazy 생성). */
  private _slotDistrictIndex = new Map<string, string>();

  /**
   * 변종 A · entity 모드 — shard text 의 entity keyword 마다 entity-district 다중 입주.
   *   각 keyword 가 처음 등장하면 district 생성 (kind='entity', entityKey=keyword).
   *   이후 등장 시 해당 district 의 shardIds 에 추가, domainTags 에 shard 의 primary domain 누적.
   *
   * 결과: 한 entity district 에 여러 domain 의 shard 가 모일 수 있음 → cross-domain entity emergence.
   */
  private _admitEntityDistricts(
    shard: import('./types.js').Shard,
    anchorNodes: GraphNode[]
  ): string[] {
    const text = (shard.query ?? '') + ' ' + (shard.content ?? '');
    const entities = extractEntityKeywords(text);
    if (entities.size === 0) return [];

    // shard 의 primary domain — anchor 다수결 (chunker 가 이미 결정).
    //   여러 anchor 가 다른 domain 일 수 있으나, 다수결 기준.
    const domainFreq = new Map<string, number>();
    for (const n of anchorNodes) domainFreq.set(n.domain, (domainFreq.get(n.domain) ?? 0) + 1);
    const primaryDomain = [...domainFreq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'general';

    const ids: string[] = [];
    for (const entity of entities) {
      let unitId: string | undefined = this._entityDistrictIndex.get(entity);
      let unit: import('./types.js').DistrictUnit | undefined;
      if (unitId) {
        unit = this.districtUnits.get(unitId);
      }
      if (!unit) {
        unitId = `entity-${++this._districtCounter}`;
        unit = {
          id: unitId,
          domain: primaryDomain,  // 초기 primary domain. domainTags 에 추가.
          character: `entity:${entity}`,
          keywords: [entity],
          shardIds: [],
          totalShards: 0,
          createdAt: Date.now(),
          lastActiveAt: Date.now(),
          characterStability: 0,
          rejectedAttempts: 0,
          admissionThreshold: 0,
          kind: 'entity',
          entityKey: entity,
          domainTags: [],
        };
        this.districtUnits.set(unitId, unit);
        this._entityDistrictIndex.set(entity, unitId);
      }
      // shard 등록 (중복 방지)
      if (!unit.shardIds.includes(shard.id)) {
        unit.shardIds.push(shard.id);
        unit.totalShards = unit.shardIds.length;
        unit.lastActiveAt = Date.now();
      }
      // domain tag 누적
      if (unit.domainTags && !unit.domainTags.includes(primaryDomain)) {
        unit.domainTags.push(primaryDomain);
      }
      this.addShardToDistrict(shard.id, unitId!);
      ids.push(unitId!);
    }
    return ids;
  }

  /**
   * 변종 B · slot 모드 — shard 의 entity 들을 slot 으로 분류하고 (domain, slot) 단위 district 에 입주.
   *   각 (domain, slot) 쌍이 한 district. 한 shard 가 여러 slot 의 entity 를 언급하면 여러 district 입주.
   *   (예: "강남역에서 어머니랑 아침 먹었다" → place + person + time + activity 모두 등장 → 4 district)
   */
  private _admitSlotDistricts(
    shard: import('./types.js').Shard,
    anchorNodes: GraphNode[]
  ): string[] {
    const text = (shard.query ?? '') + ' ' + (shard.content ?? '');
    const entities = extractEntityKeywords(text);
    if (entities.size === 0) return [];

    const domainFreq = new Map<string, number>();
    for (const n of anchorNodes) domainFreq.set(n.domain, (domainFreq.get(n.domain) ?? 0) + 1);
    const domain = [...domainFreq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'general';

    // 각 entity → slot 분류 → (domain, slot) 별로 모음
    const slotsTouched = new Map<import('./chunker.js').Slot, string[]>();
    for (const entity of entities) {
      const slot = classifyKeywordToSlot(entity);
      if (!slotsTouched.has(slot)) slotsTouched.set(slot, []);
      slotsTouched.get(slot)!.push(entity);
    }

    const ids: string[] = [];
    for (const [slot, entitiesInSlot] of slotsTouched) {
      const key = `${domain}::${slot}`;
      let unitId: string | undefined = this._slotDistrictIndex.get(key);
      let unit: import('./types.js').DistrictUnit | undefined;
      if (unitId) {
        unit = this.districtUnits.get(unitId);
      }
      if (!unit) {
        unitId = `slot-${++this._districtCounter}`;
        unit = {
          id: unitId,
          domain,
          character: `${domain} / ${slot}`,
          keywords: entitiesInSlot.slice(0, 10),
          shardIds: [],
          totalShards: 0,
          createdAt: Date.now(),
          lastActiveAt: Date.now(),
          characterStability: 0,
          rejectedAttempts: 0,
          admissionThreshold: 0,
          kind: 'slot',
          slot,
        };
        this.districtUnits.set(unitId, unit);
        this._slotDistrictIndex.set(key, unitId);
      } else {
        // keyword drift — 새로 등장한 entity 흡수 (top-10 유지)
        const merged = new Set([...unit.keywords, ...entitiesInSlot]);
        unit.keywords = [...merged].slice(0, 10);
      }
      if (!unit.shardIds.includes(shard.id)) {
        unit.shardIds.push(shard.id);
        unit.totalShards = unit.shardIds.length;
        unit.lastActiveAt = Date.now();
      }
      this.addShardToDistrict(shard.id, unitId!);
      ids.push(unitId!);
    }
    return ids;
  }

  /** keyword 교집합 / min(|a|,|b|) — Jaccard 의 비대칭 변형 (민감도↑). */
  private _districtOverlap(a: string[], b: string[]): number {
    if (a.length === 0 || b.length === 0) return 0;
    const setA = new Set(a);
    let inter = 0;
    for (const x of b) if (setA.has(x)) inter++;
    return inter / Math.min(a.length, b.length);
  }

  /** shard identity 추출 — anchor 노드 label + query/content 단어. */
  private _extractShardKeywords(
    shard: import('./types.js').Shard,
    anchorNodes: GraphNode[]
  ): string[] {
    const freq = new Map<string, number>();
    for (const n of anchorNodes) {
      for (const w of n.label.toLowerCase().split(/[\s.,!?;:()\[\]{}'"\-_]+/)) {
        if (w.length < 3 || MODULE_STOPWORDS.has(w)) continue;
        freq.set(w, (freq.get(w) ?? 0) + 2); // node label 우선
      }
    }
    const text = `${shard.query} ${shard.content}`.toLowerCase();
    for (const w of text.split(/[\s.,!?;:()\[\]{}'"\-_]+/)) {
      if (w.length < 3 || MODULE_STOPWORDS.has(w)) continue;
      freq.set(w, (freq.get(w) ?? 0) + 1);
    }
    return Array.from(freq.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([w]) => w);
  }

  /** 구의 character digest — compressed symbolic format (한 줄). raw narrative 금지. */
  private _buildCharacterDigest(domain: string, keywords: string[]): string {
    const top = keywords.slice(0, 4).join(' · ');
    return top.length > 0 ? `${domain}시 / ${top}` : `${domain}시`;
  }

  // ─────────────────────────────────────────────────────────────
  // Scene 네트워크 (2026-04-18 · Phase II)
  //
  //   rebuildSpatial 말미에 buildSceneNetwork() 호출.
  //   scene 쌍의 content token Jaccard ≥ cutoff 이면 clusterAdj 에 기록.
  //   resolveContext 가 scenePropagation 모드에 따라 1-hop/2-hop scene 의
  //   member shard 를 candidate pool 에 추가 (감쇠된 weight 로).
  // ─────────────────────────────────────────────────────────────

  /** scene content 토큰 추출 (aggregate member shards). extended stopword 옵션 반영. */
  private _extractSceneTokens(scene: ShardCluster, shardById: Map<string, Shard>): Set<string> {
    const agg = new Set<string>();
    for (const sid of scene.shardIds) {
      const sh = shardById.get(sid);
      if (!sh) continue;
      for (const w of sh.content.toLowerCase().split(/[\s.,!?;:()\[\]{}'"\-_/]+/)) {
        if (w.length < 4 || MODULE_STOPWORDS.has(w)) continue;
        if (this.clusterAdjExtendedStop.has(w)) continue;
        agg.add(w);
      }
    }
    return agg;
  }

  /** extended stopword 계산 — DF >= N * ratio 인 토큰을 stopword 로 추가. */
  private _computeExtendedStopwords(
    scenes: ShardCluster[],
    shardById: Map<string, Shard>
  ): Set<string> {
    const ratio = this.clusterAdjDfRatio;
    if (ratio <= 0) return new Set();
    const N = scenes.length;
    if (N === 0) return new Set();

    // DF 계산 (no existing extendedStop 적용 — raw token 레벨)
    const df = new Map<string, number>();
    for (const sc of scenes) {
      const tset = new Set<string>();
      for (const sid of sc.shardIds) {
        const sh = shardById.get(sid);
        if (!sh) continue;
        for (const w of sh.content.toLowerCase().split(/[\s.,!?;:()\[\]{}'"\-_/]+/)) {
          if (w.length < 4 || MODULE_STOPWORDS.has(w)) continue;
          tset.add(w);
        }
      }
      for (const t of tset) df.set(t, (df.get(t) ?? 0) + 1);
    }

    const threshold = Math.ceil(N * ratio);
    const stop = new Set<string>();
    for (const [t, f] of df) if (f >= threshold) stop.add(t);
    return stop;
  }

  /** 두 토큰 집합의 Jaccard 유사도. */
  private _tokenJaccard(a: Set<string>, b: Set<string>): number {
    if (a.size === 0 || b.size === 0) return 0;
    let inter = 0;
    for (const x of a) if (b.has(x)) inter++;
    const uni = a.size + b.size - inter;
    return uni === 0 ? 0 : inter / uni;
  }

  /** scene 네트워크 구축 — rebuildSpatial 에서 호출. */
  buildSceneNetwork(cutoff?: number): void {
    const c = cutoff ?? this.clusterAdjCutoff;
    this.clusterAdj.clear();
    this.sceneTokenCache.clear();

    const scenes = this.store.getShardClusters();
    const shards = this.store.getShards();
    const shardById = new Map(shards.map((s) => [s.id, s] as const));

    // D3' — extended stopword 먼저 계산 (dfRatio > 0 일 때만 활성)
    this.clusterAdjExtendedStop = this._computeExtendedStopwords(scenes, shardById);

    // token 캐시 (extended stopword 적용됨)
    for (const sc of scenes) {
      this.clusterAdj.set(sc.id, new Set());
      this.sceneTokenCache.set(sc.id, this._extractSceneTokens(sc, shardById));
    }

    // pairwise Jaccard (O(n²) — scene 개수 보통 20-50 이라 무시 가능)
    const ids = scenes.map((s) => s.id);
    let edges = 0;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const ta = this.sceneTokenCache.get(ids[i])!;
        const tb = this.sceneTokenCache.get(ids[j])!;
        const jac = this._tokenJaccard(ta, tb);
        if (jac >= c) {
          this.clusterAdj.get(ids[i])!.add(ids[j]);
          this.clusterAdj.get(ids[j])!.add(ids[i]);
          edges++;
        }
      }
    }
    // Scene 마다 anchor shard 선정 — centrality (member shards 간 avg Jaccard 최고).
    //   shardIds.length === 1 → 그 shard 가 anchor
    //   shardIds.length >= 2 → 각 shard 의 토큰 집합을 내부 pairwise Jaccard 로 점수 매김
    //                          최대값 갖는 shard 를 anchor (동률이면 첫 번째)
    this.sceneAnchorShards.clear();
    for (const sc of scenes) {
      if (sc.shardIds.length === 0) continue;
      if (sc.shardIds.length === 1) {
        this.sceneAnchorShards.set(sc.id, [sc.shardIds[0]]);
        continue;
      }
      // member shard 별 token set
      const tokenSets: Array<{ id: string; tokens: Set<string> }> = [];
      for (const sid of sc.shardIds) {
        const sh = shardById.get(sid);
        if (!sh) continue;
        const t = new Set<string>();
        for (const w of sh.content.toLowerCase().split(/[\s.,!?;:()\[\]{}'"\-_/]+/)) {
          if (w.length < 4 || MODULE_STOPWORDS.has(w)) continue;
          t.add(w);
        }
        tokenSets.push({ id: sid, tokens: t });
      }
      if (tokenSets.length === 0) continue;
      // 각 shard 의 avg Jaccard 점수 (자기 제외)
      let best: { id: string; score: number } | null = null;
      for (let i = 0; i < tokenSets.length; i++) {
        let sum = 0;
        for (let j = 0; j < tokenSets.length; j++) {
          if (i === j) continue;
          sum += this._tokenJaccard(tokenSets[i].tokens, tokenSets[j].tokens);
        }
        const avg = sum / (tokenSets.length - 1);
        if (!best || avg > best.score) best = { id: tokenSets[i].id, score: avg };
      }
      if (best) this.sceneAnchorShards.set(sc.id, [best.id]);
    }

    console.error(
      `[dosi] scene network: ${scenes.length}개 scene, ${edges}개 edge (Jaccard ≥ ${c}), ` +
      `${this.sceneAnchorShards.size}개 anchor 선정, propagation=${this.scenePropagation}`
    );
  }

  /** scene 의 anchor shard 조회 — V4 handoff 용. 없으면 빈 배열. */
  getSceneAnchorShards(sceneId: string): string[] {
    return this.sceneAnchorShards.get(sceneId) ?? [];
  }

  /**
   * Street → Scene 재료화 (P2-S4 · 2026-04-20).
   *
   * rebuildSpatial 에서 discoverStreets 직후 호출.
   *   - core       = 같은 LPA street label 을 가진 노드 집합 (street.ts discoverStreets 결과)
   *   - halo       = core 와 ≥MIN_CORE_LINK 개 edge 를 공유한 1-hop 이웃
   *                  (단 한 엣지로 들어온 무관 노드는 제외 — 자기장 응집 검사)
   *   - shardIds   = core ∪ halo 가 걸친 shard id 집합
   *
   * 환경변수:
   *   DOSI_SCENE_MIN_STREET     : 이 size 이상 street 만 materialize (default 3)
   *   DOSI_SCENE_MIN_CORE_LINK  : halo 흡수 기준 — core 와 최소 edge 수 (default 2)
   *   DOSI_SCENE_HALO_TOPK      : halo 상한 (default 10 · 0 = unlimited, pre-2026-04-24 동작)
   *                               2026-04-24 · 10k scale 에서 halo 가 super-linear (avg 2.1→37.0)
   *                               로 폭증 → citation block bloat + LLM attention 분산.
   *                               link-count desc 로 top-K 만 유지.
   *
   * 프로토타입 실증:
   *   1k/66 shards/59 streets → 약 15-25 scene, core 3-79 / halo 0-40.
   *   P2-S5 에서 retrieval 엔드포인트로 사용 A/B 예정.
   */
  materializeScenes(
    nodes: ReadonlyArray<GraphNode>,
    edges: ReadonlyArray<import('./types.js').GraphEdge>,
  ): void {
    this.scenesByStreet.clear();
    this.shardToScenes.clear();
    if (!this.streets) return;
    const MIN_STREET = parseInt(process.env.DOSI_SCENE_MIN_STREET ?? '3', 10);
    const MIN_CORE_LINK = parseInt(process.env.DOSI_SCENE_MIN_CORE_LINK ?? '2', 10);
    const HALO_TOPK = parseInt(process.env.DOSI_SCENE_HALO_TOPK ?? '10', 10);

    // 인접 리스트 (street.ts 재사용)
    const adj = buildAdjSet(edges);

    // street label → member node ids
    const byStreet = new Map<string, string[]>();
    for (const [nid, membership] of this.streets) {
      const arr = byStreet.get(membership.street);
      if (arr) arr.push(nid);
      else byStreet.set(membership.street, [nid]);
    }

    // node → shard 매핑
    const nodeShard = new Map<string, string | undefined>();
    for (const n of nodes) nodeShard.set(n.id, n.sourceShardId);

    let matCount = 0;
    let sumCore = 0, sumHalo = 0, sumShards = 0;
    for (const [lbl, members] of byStreet) {
      if (members.length < MIN_STREET) continue;
      const coreSet = new Set(members);
      // candidate halo — core 와 link-count 집계
      const candidateLinks = new Map<string, number>();
      for (const m of members) {
        const nb = adj.get(m);
        if (!nb) continue;
        for (const n of nb) {
          if (coreSet.has(n)) continue;
          candidateLinks.set(n, (candidateLinks.get(n) ?? 0) + 1);
        }
      }
      // MIN_CORE_LINK 필터 → link-count desc 정렬 → top-K.
      // HALO_TOPK=0 일 때는 unlimited (pre-2026-04-24 동작 · ablation 용).
      const filteredHalo: Array<[string, number]> = [];
      for (const [n, cnt] of candidateLinks) {
        if (cnt >= MIN_CORE_LINK) filteredHalo.push([n, cnt]);
      }
      if (HALO_TOPK > 0 && filteredHalo.length > HALO_TOPK) {
        filteredHalo.sort((a, b) => b[1] - a[1]);
        filteredHalo.length = HALO_TOPK;
      }
      const haloSet = new Set<string>(filteredHalo.map(([n]) => n));
      // shard 집합 = core ∪ halo 가 걸친 distinct shard
      const shardIds = new Set<string>();
      for (const n of coreSet) {
        const s = nodeShard.get(n);
        if (s) shardIds.add(s);
      }
      for (const n of haloSet) {
        const s = nodeShard.get(n);
        if (s) shardIds.add(s);
      }
      this.scenesByStreet.set(lbl, {
        streetLabel: lbl,
        coreNodes: coreSet,
        haloNodes: haloSet,
        shardIds,
      });
      // 역인덱스: shard → street labels (P2-S6-A rerank 축 5 · 2026-04-20)
      for (const sid of shardIds) {
        const arr = this.shardToScenes.get(sid);
        if (arr) arr.push(lbl);
        else this.shardToScenes.set(sid, [lbl]);
      }
      matCount++;
      sumCore += coreSet.size;
      sumHalo += haloSet.size;
      sumShards += shardIds.size;
    }

    if (matCount > 0) {
      console.error(
        `[dosi] street scenes materialized: ${matCount} ` +
        `(min_street=${MIN_STREET}, min_core_link=${MIN_CORE_LINK}, halo_topk=${HALO_TOPK}) · ` +
        `avg core=${(sumCore / matCount).toFixed(1)}, halo=${(sumHalo / matCount).toFixed(1)}, shards=${(sumShards / matCount).toFixed(1)}`
      );
    } else {
      console.error(`[dosi] street scenes materialized: 0 (streets too small / no data)`);
    }
  }

  /** Scene 조회 (by street label). 없으면 undefined. */
  getSceneByStreet(streetLabel: string): Scene | undefined {
    return this.scenesByStreet.get(streetLabel);
  }

  /** 전체 Scene 목록 (진단용). */
  getAllScenes(): Scene[] {
    return Array.from(this.scenesByStreet.values());
  }

  /**
   * Street-scene 단위 citation 그룹 생성 (P2-S6-D · 2026-04-20, sandbox prototype).
   *
   * 기존 citation 경로는 `shard.anchorClusterIds[0]` (legacy findOrCreateShardCluster scene) 으로
   * 그룹화하는데, P2 (address-first) 에서는 Scene (LPA street + halo) 이
   * 더 분별력 있는 단위. 이 함수는 shardToScenes 역인덱스로 highResShards 를
   * street label 별로 묶어 SceneCitation[] 을 반환한다.
   *
   * 특성:
   *   - 동일 street 에 속한 shards 는 한 citation 으로 묶임
   *   - shard 가 multi-street 인 경우 첫 번째 label 로 귀속 (marker 충돌 방지)
   *   - street 미배정 shard 는 '__orphan__' 버킷으로 모임 (fallback block)
   *   - sceneSummary: street scene 내부 최고 점수 shard 의 query(우선) 또는 content 선두 60자
   *   - domain: street 소속 shard 의 최빈 domain (shardToDomain 기반)
   *   - reason: seedShardSet 과 교집합 있으면 'seed', 아니면 'query_match'
   *
   * env `DOSI_CITATION_GROUP=street` 일 때 resolveContext §⑦ 에서 호출.
   */
  private buildStreetCitations(
    highResShards: Shard[],
    seedShardSet: Set<string>,
    scoreByShardId: Map<string, number>,
  ): SceneCitation[] {
    const byLabel = new Map<string, SceneCitation>();
    let seedFlags = new Map<string, boolean>(); // label → has seed?
    for (const shard of highResShards) {
      const labels = this.shardToScenes.get(shard.id) ?? [];
      const primaryLabel = labels[0] ?? '__orphan__';
      let citation = byLabel.get(primaryLabel);
      if (!citation) {
        const mscene = primaryLabel !== '__orphan__'
          ? this.scenesByStreet.get(primaryLabel)
          : undefined;
        // 대표 summary: 이 street 의 shard 중 현재 query 에서 점수 최대.
        //   score 없으면 (street 전체에서 hit 없음) highResShards 중 첫번째 사용.
        let bestShardId: string | undefined;
        let bestScore = -Infinity;
        if (mscene) {
          for (const sid of mscene.shardIds) {
            const s = scoreByShardId.get(sid);
            if (s !== undefined && s > bestScore) {
              bestScore = s;
              bestShardId = sid;
            }
          }
        }
        if (!bestShardId) bestShardId = shard.id;
        const bestShard = bestShardId === shard.id
          ? shard
          : highResShards.find((s) => s.id === bestShardId)
              ?? this.store.getShards().find((s) => s.id === bestShardId);
        const base = (bestShard?.query || bestShard?.content) ?? '';
        const summary = primaryLabel === '__orphan__'
          ? '(street 미배정 shard)'
          : base.slice(0, 60) + (base.length > 60 ? '…' : '');
        // domain: street 구성 shard 의 최빈 (mscene 없으면 shard 자신의 domain).
        let topDomain: string | undefined;
        if (mscene) {
          const tally = new Map<string, number>();
          for (const sid of mscene.shardIds) {
            const d = this.shardToDomain.get(sid);
            if (d) tally.set(d, (tally.get(d) ?? 0) + 1);
          }
          topDomain = [...tally.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
        } else {
          topDomain = this.shardToDomain.get(shard.id);
        }
        citation = {
          sceneMarker: 0, // 나중에 final sort 후 부여
          sceneId: primaryLabel === '__orphan__' ? '__orphan__' : `street:${primaryLabel}`,
          sceneSummary: summary,
          domain: topDomain,
          districtId: undefined, // street scene 은 district 개념 독립 — label 전용 생략
          reason: 'query_match', // 아래서 seed 포함 여부 확인 후 갱신
          shards: [],
        };
        byLabel.set(primaryLabel, citation);
        seedFlags.set(primaryLabel, false);
      }
      if (seedShardSet.has(shard.id)) seedFlags.set(primaryLabel, true);
      citation.shards.push({
        shardMarker: citation.shards.length + 1,
        shardId: shard.id,
        preview: shard.content.slice(0, 100),
        createdAt: shard.createdAt,
        score: scoreByShardId.get(shard.id) ?? 0,
        // P2-S6-F · 2026-04-20 — street 블록 내 v1 cluster 서브그룹용.
        //   primary anchor cluster = shard.anchorClusterIds[0]. orphan shard 는 undefined.
        clusterId: shard.anchorClusterIds?.[0],
      });
    }
    // seed flag 반영
    for (const [lbl, c] of byLabel) {
      if (seedFlags.get(lbl)) c.reason = 'seed';
    }
    // citation 순서: 각 citation 내부 shard 를 점수 내림차순 정렬 →
    //   citation 간 순서도 top shard 점수 내림차순. 단 '__orphan__' 은 맨 뒤.
    const citations = Array.from(byLabel.values());
    for (const c of citations) {
      c.shards.sort((a, b) => b.score - a.score);
      c.shards.forEach((s, idx) => { s.shardMarker = idx + 1; });
    }
    citations.sort((a, b) => {
      if (a.sceneId === '__orphan__') return 1;
      if (b.sceneId === '__orphan__') return -1;
      const as = a.shards[0]?.score ?? 0;
      const bs = b.shards[0]?.score ?? 0;
      return bs - as;
    });
    citations.forEach((c, idx) => { c.sceneMarker = idx + 1; });
    return citations;
  }

  /** scene 에서 N-hop 인접 scene id 집합 얻기 (self 제외). */
  private _getAdjacentClusters(sceneIds: Iterable<string>, maxHops: number): Set<string> {
    const result = new Set<string>();
    const visited = new Set<string>(sceneIds);
    let frontier = Array.from(sceneIds);
    for (let h = 1; h <= maxHops; h++) {
      const next: string[] = [];
      for (const sid of frontier) {
        const adj = this.clusterAdj.get(sid);
        if (!adj) continue;
        for (const n of adj) {
          if (visited.has(n)) continue;
          visited.add(n);
          result.add(n);
          next.push(n);
        }
      }
      if (next.length === 0) break;
      frontier = next;
    }
    return result;
  }

  /**
   * 핵심 도구 — 쿼리 기반 맥락 해상.
   *
   * v2 파이프라인 (구조도 기반):
   *
   *   쿼리 →┬─ ① shard 직접 검색 (BM25+Embedding) ────────→ 후보 shard
   *         │                                                    │
   *         └─ ② 공간 분해 (병렬) ──→ 자기장 ──→ 맥락 힌트 ───→ re-rank
   *                                                              │
   *                                                         최종 shard + scenePrompt
   *
   * 핵심 원칙:
   *   - shard = 추론의 직접 표면 (노드 역추적 없음)
   *   - 공간 = 힌트(플러스만), 필터(마이너스) 아님
   *   - 노드 = 공간 배치 인프라, 검색 경로에서 직접 참조 안 함
   */
  async resolveContext(
    query: string,
    topK = 15,
    options: { includeSceneShards?: boolean; handoffMode?: 'all' | 'anchor' | 'beta' | 'gamma' | 'street' } = {}
  ): Promise<ResolvedContext> {
    // 2026-04-18 · γ 를 default 로 승격.
    //   검증: Phase B 60Q QA ablation · P0/P1/P2α/P2β 모두 Binary ≥ 0 (monotonic +), 평균 +2.1pp
    //           Missing fact 감소 (P2α/P2β −3.3pp). Phase C regress 0 확인.
    //   원리: scene = scope filter, 그 안에서 query-aware rerank → top-1 정확성 ↑
    //        Haiku 가 top-1 shard 에 민감하게 반응 → LLM downstream 효과 증폭.
    const { includeSceneShards = true, handoffMode = 'gamma' } = options;
    const domains = this.store.getDomains();
    // 토큰 예산 / 해상도 파라미터 — env 로 노출 (2026-04-18 P3). default 는 (다) Pilot · Phase 1 cleanup 튜닝값.
    //   HIGH_RES_MAX 300→1200 이유: Haiku 급 LLM 이 구체 사실 추출하기엔 300자 부족 ((다) Pilot P0 3073 tok vs P2β 979 tok).
    //   LOW_RES_MAX 80→200 이유: 80자는 "결론: X" 수준만 담김 → 배경 맥락 기여 최소.
    const TOKEN_BUDGET = this.tokenBudget;
    const HIGH_RES_MAX = this.highResMax;
    const LOW_RES_MAX = this.lowResMax;

    // ═══════════════════════════════════════════════════
    // ① Shard 직접 검색 — 넉넉한 후보풀 확보
    //   Phase III · Query rewriting (2026-04-18 v1.0)
    //     env DOSI_QUERY_REWRITE='heuristic'|'llm' 이면 query 를 여러 variant 로 확장,
    //     각각 searchShardsOnly 후 shardId 기준 점수 max 로 union. BM25 seed miss 보강.
    //     default 'off' 에선 **identity 이른종결**: rewriter 호출 자체를 skip → 이전
    //     Phase II 의 microtask 순서 정확 보존 (await 추가로 1 Q 회귀했던 케이스
    //     재발 방지, 2026-04-19 검증).
    // ═══════════════════════════════════════════════════
    const rewriterName = this.queryRewriter.name;
    let seedCandidates: Array<{ shardId: string; anchorNodeIds: string[]; score: number }>;
    if (rewriterName === 'identity') {
      // Fast path — identity rewriter 일 때 rewrite() 호출 skip.
      // 2026-04-19 맥락: "async await 타이밍이 1 Q 회귀 유발" 가설 검증 목적 추가.
      //   Mac 실측에서 가설 기각 (fast path 적용 후에도 hit@5 88.3% 유지).
      //   코드는 유지 — identity 경로에서 1 microtask 절약 (무해 · 성능 최적화만).
      seedCandidates = await this.searchShardsOnly(query, topK * 3);
    } else {
      const queryVariants = await this.queryRewriter.rewrite(query);
      seedCandidates = queryVariants.length <= 1
        ? await this.searchShardsOnly(query, topK * 3)
        : await this.searchShardsOnlyMulti(queryVariants, topK * 3);
    }

    if (seedCandidates.length === 0) {
      return {
        matchedNodes: [],
        relevantShards: [],
        scenePrompt: '관련 기억을 찾지 못했습니다.',
        domainMix: {},
        centroid: null,
      };
    }

    const allShards = this.store.getShards();
    const shardMap = new Map(allShards.map((s) => [s.id, s]));

    // ═══════════════════════════════════════════════════
    // ①-p Scene propagation (Phase II · 2026-04-18)
    //   seed shard → anchor scene → N-hop 인접 scene 의 member shards 를 후보에 가산.
    //   원칙 (v2 · 2026-04-18):
    //     · seed shard 는 자기 점수 그대로 유지 (rerank 에서 밀리지 않게)
    //     · propagated shard 는 **최소 seed 점수 미만** 으로 강제 clamp
    //       → 어떤 seed 도 propagated 에 밀려 top-k 에서 쫓겨나지 않음.
    //       → "자기장 증폭 (seed 보강)" 이지 "자기장 대체" 아님.
    //     · seed hit 이 성공한 케이스: propagated 는 tail 로 밀려 무해
    //     · seed miss 케이스: propagated 가 tail 에서라도 answer session 을 제공 가능
    // ═══════════════════════════════════════════════════
    let candidateShards = seedCandidates;
    if (this.scenePropagation !== 'off' && this.clusterAdj.size > 0) {
      const seedShardIds = new Set(seedCandidates.map((s) => s.shardId));
      const minSeedScore = Math.min(...seedCandidates.map((s) => s.score));

      // seed shard 의 anchor scene 들 (top-5 기준)
      const seedClusters = new Set<string>();
      for (const s of seedCandidates.slice(0, 5)) {
        const sh = shardMap.get(s.shardId);
        if (!sh) continue;
        for (const scId of (sh.anchorClusterIds ?? [])) seedClusters.add(scId);
      }

      // N-hop 인접 scene
      const hops = this.scenePropagation === '2hop' ? 2 : 1;
      const adjacentClusters = this._getAdjacentClusters(seedClusters, hops);

      // 인접 scene 의 member shard 를 후보에 추가 (감쇠된 score — seed 최솟값 미만)
      //   propScore = max(minSeedScore * weight, minSeedScore * 0.1) — 하한 보장
      const propScore = Math.max(minSeedScore * this.scenePropagationWeight, minSeedScore * 0.1);
      const scenes = this.store.getShardClusters();
      const sceneById = new Map(scenes.map((sc) => [sc.id, sc] as const));
      const propagated: Array<{ shardId: string; anchorNodeIds: string[]; score: number }> = [];
      for (const scId of adjacentClusters) {
        const sc = sceneById.get(scId);
        if (!sc) continue;
        for (const memberShardId of sc.shardIds) {
          if (seedShardIds.has(memberShardId)) continue;
          const sh = shardMap.get(memberShardId);
          if (!sh) continue;
          propagated.push({
            shardId: memberShardId,
            anchorNodeIds: sh.anchorNodeIds,
            score: propScore,
          });
          seedShardIds.add(memberShardId);
        }
      }
      if (propagated.length > 0) {
        candidateShards = [...seedCandidates, ...propagated];
      }
    }

    // ═══════════════════════════════════════════════════
    // ①-r Fix 3 · 2026-04-24 · Shard-level edge extension (Layer B 정식 구현)
    //   seed shards 의 cross-shard edges 로 연결된 shards 를 candidate 에 추가.
    //   per-seed Top-K + decay score 로 noise 억제.
    //   scene-level propagation (①-p) 과 독립적으로 동작 — 둘 다 off 가 default.
    //
    //   2026-04-24 Pilot 1 · edgeKind 분기:
    //     'token'     — shared-token edges (buildCrossShardEdges, BM25 와 redundant)
    //     'embedding' — shard-shard cosine (semantic, BM25 와 orthogonal 시도)
    // ═══════════════════════════════════════════════════
    if (this.edgeExtension !== 'off' && candidateShards.length > 0) {
      const seedShardIds = new Set(candidateShards.map((s) => s.shardId));
      const minSeedScore = Math.min(...candidateShards.map((s) => s.score));
      const propScore = Math.max(minSeedScore * this.edgeExtensionWeight, minSeedScore * 0.1);

      // perSeedReached: seedShardId → reachedShardId → totalWeight
      //   두 edgeKind 경로 모두 이 형식으로 수렴. 이후 top-K 필터 / aggregation 공통.
      const perSeedReached = new Map<string, Map<string, number>>();

      if (this.edgeKind === 'embedding' && this.shardEmbeddingReady) {
        // ── 임베딩 경로 ── shard-level cosine similarity 로 edges 즉석 계산.
        //   shardEmbeddingIndex 의 vectors 는 chunk 단위 key · shardChunkToShard
        //   로 shard-대표 vector 선택 (첫 chunk). 한 shard 에 여러 chunk 있어도 첫
        //   것만 사용 — simplicity 우선 (평균화는 후속 실험).
        const vectors = this.shardEmbeddingIndex.getVectors();
        const shardVec = new Map<string, Float32Array>();
        for (const [chunkId, vec] of vectors) {
          const sId = this.shardChunkToShard.get(chunkId) ?? chunkId;
          if (!shardVec.has(sId)) shardVec.set(sId, vec);
        }

        const shardVecEntries = [...shardVec.entries()];
        for (const seed of candidateShards) {
          const seedVec = shardVec.get(seed.shardId);
          if (!seedVec) continue;
          const scored: Array<[string, number]> = [];
          for (const [sid, v] of shardVecEntries) {
            if (seedShardIds.has(sid)) continue;
            const cs = cosineSimilarity(seedVec, v);
            if (cs < this.edgeExtensionMinCosine) continue;
            scored.push([sid, cs]);
          }
          scored.sort((a, b) => b[1] - a[1]);
          const topK = scored.slice(0, this.edgeExtensionTopK);
          const mReached = new Map<string, number>();
          for (const [sid, cs] of topK) mReached.set(sid, cs);
          perSeedReached.set(seed.shardId, mReached);
        }
      } else {
        // ── 토큰 경로 (default) ── buildCrossShardEdges 의 shared-token edges.
        const allNodes = this.store.getNodes();
        const nodeToShard = new Map<string, string>();
        for (const n of allNodes) {
          if (n.sourceShardId) nodeToShard.set(n.id, n.sourceShardId);
        }
        const edges = this.store.getEdges();
        for (const e of edges) {
          const srcShard = nodeToShard.get(e.source);
          const dstShard = nodeToShard.get(e.target);
          if (!srcShard || !dstShard || srcShard === dstShard) continue;
          const w = e.weight ?? 1;
          if (w < this.edgeExtensionMinW) continue;
          if (seedShardIds.has(srcShard) && !seedShardIds.has(dstShard)) {
            let m = perSeedReached.get(srcShard);
            if (!m) { m = new Map(); perSeedReached.set(srcShard, m); }
            m.set(dstShard, (m.get(dstShard) ?? 0) + w);
          }
          if (seedShardIds.has(dstShard) && !seedShardIds.has(srcShard)) {
            let m = perSeedReached.get(dstShard);
            if (!m) { m = new Map(); perSeedReached.set(dstShard, m); }
            m.set(srcShard, (m.get(srcShard) ?? 0) + w);
          }
        }
      }

      // per-seed Top-K 필터 후 globally dedup · weight sum
      //   token 경로는 아직 per-seed top-K 적용 안 함 (embedding 은 이미 적용).
      const reachedGlobal = new Map<string, number>();
      for (const [, reachedMap] of perSeedReached) {
        const topK = this.edgeKind === 'embedding'
          ? [...reachedMap.entries()]
          : [...reachedMap.entries()]
              .sort((a, b) => b[1] - a[1])
              .slice(0, this.edgeExtensionTopK);
        for (const [reachedId, w] of topK) {
          reachedGlobal.set(reachedId, (reachedGlobal.get(reachedId) ?? 0) + w);
        }
      }

      // candidate 에 추가 (이미 seed 에 있으면 skip)
      //   embedding 경로는 cosine 값이 이미 의미 있어서 score 차등 부여 가능.
      const extended: Array<{ shardId: string; anchorNodeIds: string[]; score: number }> = [];
      for (const [reachedId, w] of reachedGlobal) {
        if (seedShardIds.has(reachedId)) continue;
        const sh = shardMap.get(reachedId);
        if (!sh) continue;
        const scaled = this.edgeKind === 'embedding'
          ? propScore * (0.5 + 0.5 * Math.min(w / Math.max(1, this.edgeExtensionTopK), 1))
          : propScore;
        extended.push({
          shardId: reachedId,
          anchorNodeIds: sh.anchorNodeIds,
          score: scaled,
        });
      }
      if (extended.length > 0) {
        candidateShards = [...candidateShards, ...extended];
        if (process.env.DOSI_DEBUG) {
          console.error(`[dosi-debug] edge-extension (${this.edgeKind}): +${extended.length} shards (from ${perSeedReached.size} seeds, topK=${this.edgeExtensionTopK})`);
        }
      }
    }

    // ═══════════════════════════════════════════════════
    // Phase III · Citation 정보 수집 (2026-04-18 v1.0)
    //   seedClusterSet : seedCandidates top-10 의 anchor scene → citation reason='seed' 분류 기준.
    //   adjacentSceneSet : propagation (현재 default off) 으로 들어온 scene → 'adjacent'.
    //   activeScopeShardIds : γ scope (seed + adjacent) — citation 후보 shard 의 우주.
    //   Mode 분기 밖에서 항상 채움 (handoffMode='all' 케이스도 citation 가능).
    // ═══════════════════════════════════════════════════
    const seedClusterSet = new Set<string>();
    for (const c of seedCandidates.slice(0, 10)) {
      const sh = shardMap.get(c.shardId);
      if (sh) for (const scId of (sh.anchorClusterIds ?? [])) seedClusterSet.add(scId);
    }

    // ═══════════════════════════════════════════════════
    // ①-q Handoff mode β / γ (2026-04-18 · V4 재해석)
    //   원칙: scene 은 **index/filter** · shard 는 scene 을 **거쳐 조회**.
    //     추출 아닌 조회, 중심 하나 고르는 게 아닌 관련된 것들 끌어오기.
    //
    //   β (seed_pref): seed (전체 BM25 top) 그대로 유지 + propagated-only scene 에서는
    //                  그 scene 멤버 중 쿼리 BM25 최고 1 개만 추가. 원문 보장 최우선.
    //   γ (scene_scope): 활성 scene (seed + 1hop) 의 멤버 shard 전체 = scope. 그 안에서
    //                    쿼리 BM25 재랭킹. scene 이 scope 좁힘 + query-aware 선정.
    // ═══════════════════════════════════════════════════
    if ((handoffMode === 'beta' || handoffMode === 'gamma') && this.clusterAdj.size > 0) {
      const seedShardIds = new Set(seedCandidates.map((c) => c.shardId));
      // Phase III: seedClusterSet (Mode 분기 밖에서 미리 계산) 재사용. 중복 제거.
      const seedClusters = seedClusterSet;
      const hops = this.scenePropagation === '2hop' ? 2 : this.scenePropagation === '1hop' ? 1 : 0;
      const adjacentClusters = hops > 0 ? this._getAdjacentClusters(seedClusters, hops) : new Set<string>();
      const activeClusters = new Set<string>([...seedClusters, ...adjacentClusters]);

      // 쿼리-인지 순위표 (searchShardsOnly 를 더 크게 돌려 BM25 전체 재사용)
      const rankedAll = await this.searchShardsOnly(query, topK * 20);
      const scoreByShard = new Map(rankedAll.map((h) => [h.shardId, h.score] as const));

      // 활성 scene 멤버 shard 집합
      const scenes = this.store.getShardClusters();
      const sceneById = new Map(scenes.map((sc) => [sc.id, sc] as const));
      const activeScopeShardIds = new Set<string>();
      for (const scId of activeClusters) {
        const sc = sceneById.get(scId);
        if (!sc) continue;
        for (const sid of sc.shardIds) activeScopeShardIds.add(sid);
      }

      if (handoffMode === 'gamma') {
        // scope 필터 + 쿼리 BM25 재랭킹
        const gammaCandidates: Array<{ shardId: string; anchorNodeIds: string[]; score: number }> = [];
        for (const h of rankedAll) {
          if (!activeScopeShardIds.has(h.shardId)) continue;
          const sh = shardMap.get(h.shardId);
          if (!sh) continue;
          gammaCandidates.push({ shardId: h.shardId, anchorNodeIds: sh.anchorNodeIds, score: h.score });
          if (gammaCandidates.length >= topK * 3) break;
        }
        if (gammaCandidates.length > 0) candidateShards = gammaCandidates;
      } else {
        // β: seed 유지 + propagated-only scene 마다 query-best 1 개만 추가
        const propagatedOnlyClusters = [...adjacentClusters].filter((sc) => !seedClusters.has(sc));
        const betaCandidates = [...seedCandidates];
        const addedShardIds = new Set(seedShardIds);
        for (const scId of propagatedOnlyClusters) {
          const sc = sceneById.get(scId);
          if (!sc) continue;
          let bestId = '', bestScore = -1;
          for (const sid of sc.shardIds) {
            if (addedShardIds.has(sid)) continue;
            const sc2 = scoreByShard.get(sid) ?? 0;
            if (sc2 > bestScore) { bestScore = sc2; bestId = sid; }
          }
          if (bestId) {
            const sh = shardMap.get(bestId);
            if (sh && bestScore > 0) {
              betaCandidates.push({
                shardId: bestId,
                anchorNodeIds: sh.anchorNodeIds,
                score: bestScore * 0.5,   // propagated 감쇠
              });
              addedShardIds.add(bestId);
            }
          }
        }
        candidateShards = betaCandidates;
      }
    }

    // ═══════════════════════════════════════════════════
    // ①-r Handoff mode 'street' (P2-S6-A' · 2026-04-20).
    //   γ 와 동일 구조 — scope 정의만 다름.
    //     γ     : seed shard → anchorClusterIds → clusterAdj 1-hop → scope.shardIds
    //     street: seed shard → shardToScenes → Scene.shardIds (합집합)
    //   핵심 차이: Scene 은 LPA community + halo 로 경계가 선명, scene
    //            coverage=100% (1k 측정). Jaccard-based scene 대비 topic coherence 높음.
    //   scope 안에서 query-aware BM25 재랭크 (rankedAll). seed 외에도 같은 street 의
    //   다른 shard 가 더 높은 BM25 점수면 그걸 선택 — scope filter 로서 동작.
    //
    //   실패 안전장치: scope 이 비어있으면 seedCandidates 유지 (rollback to baseline).
    // ═══════════════════════════════════════════════════
    if (handoffMode === 'street' && this.scenesByStreet.size > 0) {
      const seedStreetLabels = new Set<string>();
      for (const c of seedCandidates.slice(0, 5)) {
        const labels = this.shardToScenes.get(c.shardId);
        if (labels) for (const l of labels) seedStreetLabels.add(l);
      }

      const scopeShardIds = new Set<string>();
      for (const lbl of seedStreetLabels) {
        const sc = this.scenesByStreet.get(lbl);
        if (!sc) continue;
        for (const sid of sc.shardIds) scopeShardIds.add(sid);
      }

      if (scopeShardIds.size > 0) {
        // 쿼리-인지 전체 순위 (γ 와 동일 패턴)
        const rankedAll = await this.searchShardsOnly(query, topK * 20);
        const streetCandidates: Array<{ shardId: string; anchorNodeIds: string[]; score: number }> = [];
        for (const h of rankedAll) {
          if (!scopeShardIds.has(h.shardId)) continue;
          const sh = shardMap.get(h.shardId);
          if (!sh) continue;
          streetCandidates.push({ shardId: h.shardId, anchorNodeIds: sh.anchorNodeIds, score: h.score });
          if (streetCandidates.length >= topK * 3) break;
        }
        if (streetCandidates.length > 0) candidateShards = streetCandidates;
      }
    }

    // ═══════════════════════════════════════════════════
    // ①-b Shard DAG 분석 — ancestry 스코어링 준비
    //     parentShardIds 기반 descendant count 계산
    // ═══════════════════════════════════════════════════

    const dagDescendants = new Map<string, number>(); // shard id → descendant count
    // 역방향 전파: 최신→오래된 순으로 순회하며 부모의 descendant 누적
    const sortedShards = [...allShards].sort((a, b) => b.createdAt - a.createdAt);
    for (const s of sortedShards) {
      if (!dagDescendants.has(s.id)) dagDescendants.set(s.id, 0);
      for (const pid of (s.parentShardIds ?? [])) {
        dagDescendants.set(pid, (dagDescendants.get(pid) ?? 0) + 1);
      }
    }

    // ═══════════════════════════════════════════════════
    // ② 공간 분해 — 후보 shard의 공간 분포 분석
    // ═══════════════════════════════════════════════════

    const streetCount = new Map<string, number>();
    const cityCount = new Map<string, number>();

    for (const hit of candidateShards) {
      const st = this.shardToStreet.get(hit.shardId);
      if (st) streetCount.set(st, (streetCount.get(st) ?? 0) + 1);
      const city = this.shardToDomain.get(hit.shardId);
      if (city) cityCount.set(city, (cityCount.get(city) ?? 0) + 1);
    }

    // 2026-04-24 · Spatial-primary boost (option B).
    //   설계: query 의 "예측 주소" = seed top-10 의 domain/districtId majority vote.
    //   후보 shard 의 address 가 예측과 일치하면 score × MULT.
    //   MULT=1.0 이면 no-op (기본). MULT > 1 에서만 boost 작동.
    //
    //   목적: address signal 의 실효 강도를 직접 측정. 오늘까지 모든 실험이
    //   'spatial 데이터 있어도 retrieval 에 반영 안 됨' 상태 → 이 knob 으로
    //   데이터가 실제 signal 이 되는지 빠르게 검증.
    const addrBoostMult = parseFloat(process.env.DOSI_ADDRESS_BOOST_MULT ?? '1.0');
    // 2026-04-24 · Boost mode 선택.
    //   'domain'    = multi-domain soft boost (top-3 keyword rank)
    //   'scene'     = scene primary filter (user 비전, top-3 seed scenes rank decay)
    //   'placement' = (실험 3) 2D 좌표 proximity. query seed centroid 와의 거리 기반 boost
    //   'both'      = domain + scene 중 max
    //   'all'       = domain + scene + placement 중 max
    //   'product'   = (2026-04-25 · §4.0b) domain × scene 교집합. 양 축 동시 매치일 때만 boost.
    //                 scene-only 의 'domain mismatch ∧ scene match' false positive 제거 가설.
    //   'product-soft' = (2026-04-25 · §4.0b 함정 완화) product 와 동일하되 shard domain
    //                 이 'general' 또는 unknown 인 경우 domain_f=1.0 fallback (sceneF 단독 boost).
    //                 단순 single-session query 의 false negative 회복 가설 (scene 의 -1.4pp 회귀 해소).
    //   'district'  = (2026-04-25 · §4.0c structural) DistrictRegistry 기반 entity/slot lookup.
    //                 districtMode='entity' 면 query entity → entity-district → shardIds 합집합.
    //                 districtMode='slot' 면 (query domain, slot) → slot-district → shardIds.
    //                 §4.0d 의 'entity' shortcut 와 다름 (이건 keyword 교집합만, district 무관).
    const boostMode = (process.env.DOSI_BOOST_MODE ?? 'domain') as 'domain' | 'scene' | 'placement' | 'entity' | 'both' | 'all' | 'product' | 'product-soft' | 'district';
    const queryDomainRanks = new Map<string, number>(); // domain → factor (0~1)
    const querySceneRanks = new Map<string, number>();  // sceneId → factor (0~1)
    let queryCentroid: { x: number; y: number } | null = null;  // placement boost 용
    let placementNodeMap: Map<string, { x: number; y: number }> | null = null;
    let queryEntities: Set<string> | null = null;  // variant A · district=entity boost 용 (shortcut)
    /** 2026-04-25 · §4.0c structural — query 가 매치한 district id 들. boostMode='district' 만. */
    const queryDistrictIds = new Set<string>();
    if (addrBoostMult > 1.0) {
      if (boostMode === 'domain' || boostMode === 'both' || boostMode === 'all' || boostMode === 'product' || boostMode === 'product-soft') {
        // 2026-04-25 · embedding 모드 — registry.findNearest 로 query 의 top-3 domain 추론.
        //   query embedding 과 cosine 가장 가까운 dom-N 들. shardToDomain 도 dom-N 이므로
        //   boost 매칭 정상 작동. keyword 모드는 기존 inferDomainDistribution (DOMAIN_KEYWORDS) 사용.
        const queryDomainMode = process.env.DOSI_DOMAIN_INFERENCE ?? 'keyword';
        if (queryDomainMode === 'embedding' && this.domainRegistry.size() > 0) {
          try {
            const qEmb = await embed(query);
            const top3 = this.domainRegistry.findNearest(qEmb, 3);
            const factors = [1.0, 0.5, 0.25];
            top3.forEach((d, idx) => queryDomainRanks.set(d.id, factors[idx]));
          } catch {
            // embed 실패 → boost 없음 (queryDomainRanks 비어있어 product/domain 분기 no-op)
          }
        } else {
          const dist = inferDomainDistribution(query);
          const top3 = dist.slice(0, 3);
          const factors = [1.0, 0.5, 0.25];
          top3.forEach((d, idx) => queryDomainRanks.set(d.domain, factors[idx]));
        }
      }
      if (boostMode === 'scene' || boostMode === 'both' || boostMode === 'all' || boostMode === 'product' || boostMode === 'product-soft') {
        const sceneVote = new Map<string, number>();
        for (const c of candidateShards.slice(0, 10)) {
          const sh = shardMap.get(c.shardId);
          if (!sh) continue;
          for (const scId of (sh.anchorClusterIds ?? [])) {
            sceneVote.set(scId, (sceneVote.get(scId) ?? 0) + 1);
          }
        }
        const topScenes = [...sceneVote.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
        const factors = [1.0, 0.5, 0.25];
        topScenes.forEach(([sc, _], idx) => querySceneRanks.set(sc, factors[idx]));
      }
      if (boostMode === 'entity' || boostMode === 'all') {
        // variant A · user 원래 설계: district = entity.
        //   각 DOMAIN_KEYWORDS entry 를 district (~500 entities) 로 취급.
        //   query 의 entity set ∩ shard 의 entity set → 교집합 크기 → factor.
        queryEntities = extractEntityKeywords(query);
        if (process.env.DOSI_DEBUG) {
          console.error(`[dosi-debug] entity-boost: query entities=${[...queryEntities].slice(0,10).join(',')}${queryEntities.size > 10 ? '...' : ''} total=${queryEntities.size}`);
        }
      }
      if (boostMode === 'district') {
        // 2026-04-25 · §4.0c structural — DistrictRegistry 기반 entity/slot lookup.
        //   districtMode 에 따라 query 가 매치한 district 들을 수집.
        if (this.districtMode === 'entity') {
          const qEntities = extractEntityKeywords(query);
          for (const e of qEntities) {
            const id = this._entityDistrictIndex.get(e);
            if (id) queryDistrictIds.add(id);
          }
          if (process.env.DOSI_DEBUG) {
            console.error(`[dosi-debug] district-boost (entity): qEntities=${qEntities.size} → matched ${queryDistrictIds.size} districts`);
          }
        } else if (this.districtMode === 'slot') {
          // slot 모드 — query 의 primary domain 추정 후 (domain, slot) 페어로 lookup.
          //   embedding 모드면 registry.findNearest, keyword 면 inferDomainDistribution.
          const queryDomainMode = process.env.DOSI_DOMAIN_INFERENCE ?? 'keyword';
          let queryDomain = 'general';
          if (queryDomainMode === 'embedding' && this.domainRegistry.size() > 0) {
            try {
              const qEmb = await embed(query);
              const top1 = this.domainRegistry.findNearest(qEmb, 1);
              if (top1[0]) queryDomain = top1[0].id;
            } catch { /* fallback to general */ }
          } else {
            const dist = inferDomainDistribution(query);
            if (dist[0]) queryDomain = dist[0].domain;
          }
          const qEntities = extractEntityKeywords(query);
          const slotsTouched = new Set<string>();
          for (const e of qEntities) slotsTouched.add(classifyKeywordToSlot(e));
          for (const slot of slotsTouched) {
            const id = this._slotDistrictIndex.get(`${queryDomain}::${slot}`);
            if (id) queryDistrictIds.add(id);
          }
          if (process.env.DOSI_DEBUG) {
            console.error(`[dosi-debug] district-boost (slot): qDomain=${queryDomain} slots=${[...slotsTouched].join(',')} → matched ${queryDistrictIds.size} districts`);
          }
        } else if (process.env.DOSI_DEBUG) {
          console.error(`[dosi-debug] district-boost: districtMode='${this.districtMode}' 는 구조적 미구현 — boost no-op. entity 또는 slot 모드 필요.`);
        }
      }
      if (boostMode === 'placement' || boostMode === 'all') {
        // 실험 3 · 2D 좌표 proximity. query 의 seed top-10 평균 (x,y) = query centroid.
        //   candidate shard 의 anchorNodes 평균 (x,y) = shard centroid.
        //   거리 d ∈ [0, √2], factor = max(0, 1 - d × 2).  d=0 → factor=1, d≥0.5 → 0.
        const _allNodes = this.store.getNodes();
        placementNodeMap = new Map(_allNodes.map((n) => [n.id, { x: n.x, y: n.y }]));
        let sumX = 0, sumY = 0, count = 0;
        for (const c of candidateShards.slice(0, 10)) {
          const sh = shardMap.get(c.shardId);
          if (!sh) continue;
          for (const nid of (sh.anchorNodeIds ?? [])) {
            const p = placementNodeMap.get(nid);
            if (p) { sumX += p.x; sumY += p.y; count++; }
          }
        }
        if (count > 0) queryCentroid = { x: sumX / count, y: sumY / count };
        if (process.env.DOSI_DEBUG) {
          console.error(`[dosi-debug] placement-boost: queryCentroid=${queryCentroid ? queryCentroid.x.toFixed(2)+','+queryCentroid.y.toFixed(2) : 'null'} mode=${boostMode} mult=${addrBoostMult}`);
        }
      }
    }

    // 자기장 전파
    const effectiveStreetCount = new Map<string, number>();
    for (const [st, cnt] of Array.from(streetCount.entries())) {
      effectiveStreetCount.set(st, (effectiveStreetCount.get(st) ?? 0) + cnt);
      const neighbors = this.streetAdj.get(st);
      if (neighbors) {
        for (const nst of Array.from(neighbors)) {
          effectiveStreetCount.set(nst, (effectiveStreetCount.get(nst) ?? 0) + cnt * 0.5);
        }
      }
    }

    // ═══════════════════════════════════════════════════
    // ③ 다축 Re-rank (5축: base + coherence + ancestry + recency + scene)
    //    플러스만 — base 점수를 깎지 않음
    //
    //    P1 rollback 주의 (2026-04-18 · 2026-04-19 재확인):
    //      축 4 pre-aggregate 최적화 (self 제외 -1) 시도 후 Mac 60Q 에서 retrieval
    //      regression 관측 (hit@5 90.0 → 88.3, MRR 0.787 → 0.776) → rollback.
    //      단 rollback 후에도 동일 regression 지속 → P1 단독이 원인 아닐 가능성.
    //      환경 요인 (@xenova/transformers 모델 캐시 등) 의심, git stash 테스트 필요.
    //      어느 경우든 O(N²) 유지가 안전 (N~45, 2k ops, 성능 영향 무시 가능).
    // ═══════════════════════════════════════════════════

    const hasSpatial = this.shardToStreet.size > 0;
    const now = Date.now();

    // B1 (2026-04-19) · 축별 on/off — 각 bonus 가 총 bonus 에 기여한 만큼 개별 추적.
    //   rerankBonusByAxis[축] = accumulated bonus 전수합. 세션 종료 시 디버깅 / Mac 측정용.
    //   각 축의 env DOSI_RERANK_* ('off' 로 disable) 로 격리 실험 가능.
    const reranked = candidateShards.map((hit) => {
      const shard = shardMap.get(hit.shardId);
      let bonus = 0;

      // 2026-04-24 · Fix 2: rerank axis weight 를 env 로 노출.
      //   각 axis 의 default 는 과거 튜닝값 그대로. 3x/5x 로 올려서 Layer C 신호가
      //   실효적으로 방향성 있는지 확인 (실효 positive 면 주요 lever, negative 면 weight
      //   하향 · off 후보).
      const W_COHERENCE = parseFloat(process.env.DOSI_RERANK_COHERENCE_W ?? '0.5');
      const W_CITY      = parseFloat(process.env.DOSI_RERANK_CITY_W      ?? '0.2');
      const W_ANCESTRY  = parseFloat(process.env.DOSI_RERANK_ANCESTRY_W  ?? '0.15');
      const W_RECENCY   = parseFloat(process.env.DOSI_RERANK_RECENCY_W   ?? '0.10');
      // scene axis (아래 축 4) 는 기존 하드코딩 0.10 → env W_SCENE.
      const W_SCENE     = parseFloat(process.env.DOSI_RERANK_SCENE_W     ?? '0.10');

      // 축 1: 공간 coherence (street) — hasSpatial 전제
      if (this.rerankCoherenceOn && hasSpatial) {
        const st = this.shardToStreet.get(hit.shardId);
        if (st) {
          const density = effectiveStreetCount.get(st) ?? 0;
          if (density >= 2) bonus += Math.min(density / candidateShards.length, 0.3) * W_COHERENCE;
        }
      }

      // 축 1b: city (domain) coherence — 독립 스위치
      if (this.rerankCityOn && hasSpatial) {
        const city = this.shardToDomain.get(hit.shardId);
        if (city) {
          const cityDensity = cityCount.get(city) ?? 0;
          if (cityDensity >= 3) bonus += Math.min(cityDensity / candidateShards.length, 0.3) * W_CITY;
        }
      }

      // 축 2: ancestry — descendant가 많은 shard = 근본 맥락 (앵커)
      if (this.rerankAncestryOn) {
        const descCount = dagDescendants.get(hit.shardId) ?? 0;
        if (descCount > 0) {
          // log 정규화: 1→0.33, 3→0.53, 7→0.67, 15→0.78
          const ancestryScore = Math.min(1, Math.log2(descCount + 1) / 4);
          bonus += ancestryScore * W_ANCESTRY;
        }
      }

      // 축 3: recency — 최근 shard일수록 bonus (지수 감쇠, 반감기 24시간)
      if (this.rerankRecencyOn && shard) {
        const ageMs = Math.max(0, now - shard.createdAt);
        const halfLifeMs = 24 * 60 * 60 * 1000; // 24시간
        const recencyScore = Math.exp(-0.693 * ageMs / halfLifeMs);
        bonus += recencyScore * W_RECENCY;
      }

      // 축 4: scene 소속 — 같은 scene의 shard가 많이 검색됐으면 맥락 수렴.
      //   O(N²) — Phase II γ 검증된 원본 코드. P1 최적화 rollback (2026-04-18).
      if (this.rerankSceneOn && shard) {
        const sceneIds = shard.anchorClusterIds ?? [];
        for (const scId of sceneIds) {
          let sceneHitCount = 0;
          for (const other of candidateShards) {
            if (other.shardId === hit.shardId) continue;
            const otherShard = shardMap.get(other.shardId);
            if (otherShard && (otherShard.anchorClusterIds ?? []).includes(scId)) {
              sceneHitCount++;
            }
          }
          if (sceneHitCount >= 2) {
            bonus += Math.min(sceneHitCount / candidateShards.length, 0.2) * W_SCENE;
            break; // 가장 강한 scene 1개만
          }
        }
      }

      // 축 5 (street-scene co-membership) — 2026-04-20 rollback.
      //   가설: scene-hit@K=93.8% 를 recall 로 전환하려면 co-membership boost 면 됨.
      //   결과: 1k keyword A/B 에서 r@1 64.6% → 61.5% (−3.1pp), MRR 0.722 → 0.704.
      //   r@5/r@10 은 동일 (같은 candidate set). 즉 순서만 바뀜, scene-dense shard 가
      //   정답 shard 를 top-1 에서 밀어냄. Query relevance 가 약해지는 효과.
      //   진단: 재랭크 axis 로는 scope 확장이 안 됨 → S6-A' 에서 γ-style scope filter 로 전환.

      // 2026-04-24 · Multi-axis soft boost · domain / scene / placement 중 max factor.
      // 2026-04-25 · §4.0b · 'product' mode 추가 — domain × scene 교집합 (else 분기).
      // 2026-04-25 · §4.0c · 'district' mode — DistrictRegistry entity/slot lookup.
      let addrFactor = 0;
      if (addrBoostMult > 1.0 && boostMode === 'district') {
        // district: shard 의 districts ∩ query districts → overlap 비율 → factor [0,1].
        //   queryDistrictIds 가 비어있으면 (districtMode 미지원 또는 매치 0) factor=0 → no boost.
        if (queryDistrictIds.size > 0) {
          const shardDistricts = this.shardToDistrictUnits.get(hit.shardId);
          if (shardDistricts && shardDistricts.size > 0) {
            let overlap = 0;
            for (const id of queryDistrictIds) if (shardDistricts.has(id)) overlap++;
            addrFactor = overlap / queryDistrictIds.size;
          }
        }
      } else if (addrBoostMult > 1.0 && (boostMode === 'product' || boostMode === 'product-soft')) {
        // product: 양 축 모두 매치일 때만 boost. 한쪽이라도 0 이면 addrFactor=0 → no boost.
        // product-soft (§4.0b 함정 완화): shard domain 이 'general' 또는 unknown 이면
        //   domain filter 면제 (domainF=1.0) → sceneF 단독 boost. general 22% 의
        //   false negative 회복 가설. 어제 측정에서 single-session-user 가 product 에서
        //   −1.4pp 회귀 했던 것을 회복할지 검증.
        const useSoft = boostMode === 'product-soft';
        const shHitDomain = this.shardToDomain.get(hit.shardId);
        let domainF = 0;
        if (useSoft && (!shHitDomain || shHitDomain === 'general')) {
          // soft mode 만의 변경: shard domain 이 'general' 또는 unknown → domain filter 면제.
          domainF = 1.0;
        } else if (shHitDomain) {
          // strict product 와 soft 의 non-general 케이스는 동일.
          domainF = queryDomainRanks.get(shHitDomain) ?? 0;
        }
        let sceneF = 0;
        if (shard) {
          for (const scId of (shard.anchorClusterIds ?? [])) {
            const f = querySceneRanks.get(scId) ?? 0;
            if (f > sceneF) sceneF = f;
          }
        }
        addrFactor = domainF * sceneF;
      } else if (addrBoostMult > 1.0) {
        if (queryDomainRanks.size > 0) {
          const shHitDomain = this.shardToDomain.get(hit.shardId);
          if (shHitDomain) {
            const f = queryDomainRanks.get(shHitDomain) ?? 0;
            if (f > addrFactor) addrFactor = f;
          }
        }
        if (querySceneRanks.size > 0 && shard) {
          for (const scId of (shard.anchorClusterIds ?? [])) {
            const f = querySceneRanks.get(scId) ?? 0;
            if (f > addrFactor) addrFactor = f;
          }
        }
        // Entity (variant A · district=entity) · keyword set 교집합 비율.
        if (queryEntities && queryEntities.size > 0 && shard) {
          const shardEntities = extractEntityKeywords(shard.content);
          let shared = 0;
          for (const qe of queryEntities) if (shardEntities.has(qe)) shared++;
          if (shared > 0) {
            // factor = shared / query.size · 최대 1.0
            const f = Math.min(shared / queryEntities.size, 1.0);
            if (f > addrFactor) addrFactor = f;
          }
        }
        // Placement: query centroid 와 shard centroid 사이 euclidean distance.
        if (queryCentroid && placementNodeMap && shard) {
          let sumX = 0, sumY = 0, count = 0;
          for (const nid of (shard.anchorNodeIds ?? [])) {
            const p = placementNodeMap.get(nid);
            if (p) { sumX += p.x; sumY += p.y; count++; }
          }
          if (count > 0) {
            const cx = sumX / count, cy = sumY / count;
            const dx = cx - queryCentroid.x, dy = cy - queryCentroid.y;
            const dist = Math.sqrt(dx * dx + dy * dy);
            // d ∈ [0, √2 ≈ 1.41], factor: d=0 → 1.0, d=0.5 → 0.0, d>0.5 → 0
            const f = Math.max(0, 1 - dist * 2);
            if (f > addrFactor) addrFactor = f;
          }
        }
      }
      const addrMult = 1.0 + addrFactor * (addrBoostMult - 1.0);
      return { ...hit, score: hit.score * (1 + bonus) * addrMult };
    });

    const finalShardHits = reranked
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);

    if (process.env.DOSI_DEBUG) {
      console.error(`[dosi-debug] candidateShards=${candidateShards.length}, reranked=${reranked.length}, finalShardHits=${finalShardHits.length}, topK=${topK}`);
    }

    // ═══════════════════════════════════════════════════
    // ③-b Scene 앵커 조회 — "이게 무슨 맥락인지" (인지 모델 2계층)
    // ═══════════════════════════════════════════════════

    const relevantShards: Shard[] = [];
    const seenShardIds = new Set<string>();
    for (const hit of finalShardHits) {
      const shard = shardMap.get(hit.shardId);
      if (shard) { relevantShards.push(shard); seenShardIds.add(shard.id); }
    }

    // 1) visitedClusters 추적 — gap/anomaly 감지에 필요. 항상 수행.
    const visitedClusters = new Set<string>();
    for (const shard of relevantShards) {
      for (const sceneId of (shard.anchorClusterIds ?? [])) {
        visitedClusters.add(sceneId);
      }
    }
    // 2) sibling shard 당기기 — scene 단위 맥락 확장. 옵션 (벤치 공정성 위해 off 가능).
    //    과거 하드코딩 cap slice(0, 5) 제거. token budget 이 자연 상한.
    if (includeSceneShards) {
      const sceneShards: Shard[] = [];
      for (const sceneId of visitedClusters) {
        for (const sibling of this.store.getShardsForCluster(sceneId)) {
          if (!seenShardIds.has(sibling.id)) {
            sceneShards.push(sibling);
            seenShardIds.add(sibling.id);
          }
        }
      }
      if (sceneShards.length > 0) relevantShards.push(...sceneShards);
    }

    // ═══════════════════════════════════════════════════
    // ③-b' MOIM Handoff mode 'anchor' (2026-04-18 · V4 실험)
    //   아이디어: "scene 으로 anchor shard 를 찾아서 MOIM 에 던진다"
    //     활성 scene 들의 **대표 shard 만** 최종 relevantShards 로 사용.
    //     seed shard 와 달라도 대체 — scene 이 filter 이자 representative selector 역할.
    //   shard 원문 보관·개입 정체성 vs token 효율성 trade-off 테스트.
    // ═══════════════════════════════════════════════════
    if (handoffMode === 'anchor' && this.sceneAnchorShards.size > 0) {
      // 활성 scene 을 seed 우선순위 순으로 수집
      const activatedClusters: string[] = [];
      const seenScenes = new Set<string>();
      for (const shard of relevantShards) {
        for (const scId of (shard.anchorClusterIds ?? [])) {
          if (!seenScenes.has(scId)) {
            seenScenes.add(scId);
            activatedClusters.push(scId);
          }
        }
      }
      // 각 scene 의 anchor shard 수집
      const anchorShards: Shard[] = [];
      const anchorIds = new Set<string>();
      for (const scId of activatedClusters) {
        for (const aid of this.getSceneAnchorShards(scId)) {
          if (anchorIds.has(aid)) continue;
          const sh = shardMap.get(aid);
          if (sh) { anchorShards.push(sh); anchorIds.add(aid); }
        }
      }
      // relevantShards 를 anchor shards 로 교체 (in-place)
      relevantShards.length = 0;
      relevantShards.push(...anchorShards);
      if (process.env.DOSI_DEBUG) {
        console.error(`[dosi-debug] handoff=anchor: ${activatedClusters.length} scenes → ${anchorShards.length} anchor shards`);
      }
    }

    // ═══════════════════════════════════════════════════
    // ③-c Shard Consolidation — 앵커 shard digest → Scene.summary 안착
    //     많은 후손을 가진 shard = 앵커 → 핵심 결론 추출 → scene에 안착
    //     consolidated shard는 이후 low-res로 전환
    // ═══════════════════════════════════════════════════

    const ANCHOR_THRESHOLD = 2; // descendant ≥ 이 수면 앵커
    for (const shard of relevantShards) {
      if (shard.consolidated) continue;
      const descCount = dagDescendants.get(shard.id) ?? 0;
      if (descCount < ANCHOR_THRESHOLD) continue;
      // digest 추출 (코드 기반, LLM 불필요)
      const digest = this.extractDigest(shard.content);
      if (digest.length < 10) continue;
      // scene에 안착
      for (const sceneId of (shard.anchorClusterIds ?? [])) {
        const scene = this.store.getShardCluster(sceneId);
        if (scene && scene.summary.length < digest.length) {
          scene.summary = digest;
          scene.updatedAt = Date.now();
          this.store.addShardCluster(scene);
        }
      }
      shard.consolidated = true;
    }

    // ═══════════════════════════════════════════════════
    // ④ 공간 힌트 구조화 + inter-distance + gap + anomaly
    // ═══════════════════════════════════════════════════

    // ───────────────────────────────────────────────────
    // Street 멤버 노드 라벨 사전 해석 (G1 · PromptRenderer 전제)
    // composite centrality: freq 0.4 + edge_degree 0.4 + ancestry 0.2
    // MUNGI Q56 Field Projection 철학 계승 — label frequency 단일은 Dark matter 누락
    // ───────────────────────────────────────────────────
    const _shardsAll = this.store.getShards();
    const _nodesAll = this.store.getNodes();
    const _edgesAll = this.store.getEdges();
    const _shardByIdForLabels = new Map(_shardsAll.map((s) => [s.id, s] as const));
    const _nodeByIdForLabels = new Map(_nodesAll.map((n) => [n.id, n] as const));
    const _edgeDegree = new Map<string, number>();
    for (const e of _edgesAll) {
      _edgeDegree.set(e.source, (_edgeDegree.get(e.source) ?? 0) + 1);
      _edgeDegree.set(e.target, (_edgeDegree.get(e.target) ?? 0) + 1);
    }
    /**
     * chunker 출력 label이 "chunk 본문 첫 60자…" 형태이므로 display용으로 축약.
     * 현재는 stopword 필터 후 상위 2단어 추출 (캡 20자). 추후 chunker에
     * key-phrase 추출이 들어오면 이 축약 로직 단순화 가능.
     */
    const STOPWORDS = new Set([
      // EN
      'the','a','an','of','to','in','on','at','is','are','was','were','be','been',
      'i','my','me','we','our','you','your','he','she','it','they','them','this','that',
      'and','or','but','for','with','as','by','from','up','down','out','if','so','no','not',
      'have','has','had','do','does','did','will','would','can','could','should','may','might',
      // KO — 조사 단독은 드물고 주로 붙어서 나오므로 최소만
      '및','또는','그리고','하지만','그런데',
    ]);
    const shortLabel = (raw: string): string => {
      const cleaned = raw.replace(/…$/, '').replace(/\.\.\.$/,'').trim();
      if (!cleaned) return '';
      const words = cleaned.split(/\s+/).filter(Boolean);
      const content = words.filter((w) => !STOPWORDS.has(w.toLowerCase()));
      const pick = (content.length > 0 ? content : words).slice(0, 2).join(' ');
      return pick.length > 20 ? pick.slice(0, 20) : pick;
    };

    const memberLabelsFor = (streetId: string): string[] => {
      const shardIds = this.streetToShards.get(streetId) ?? [];
      const nodeFreq = new Map<string, number>();
      for (const sid of shardIds) {
        const sh = _shardByIdForLabels.get(sid);
        if (!sh) continue;
        for (const nid of (sh.anchorNodeIds ?? [])) {
          nodeFreq.set(nid, (nodeFreq.get(nid) ?? 0) + 1);
        }
      }
      const labelScores = new Map<string, number>();
      const totalShards = Math.max(1, shardIds.length);
      for (const [nid, freq] of Array.from(nodeFreq)) {
        const node = _nodeByIdForLabels.get(nid);
        if (!node) continue;
        const deg = _edgeDegree.get(nid) ?? 0;
        const ancestryBonus = dagDescendants.get(node.sourceShardId ?? '') ?? 0;
        const score =
          0.4 * (freq / totalShards) +
          0.4 * (Math.log2(deg + 1) / 4) +
          0.2 * (Math.log2(ancestryBonus + 1) / 4);
        // 동일 display label끼리 score 합산 (원본 label이 다르더라도 축약 후 같아질 수 있음)
        const display = shortLabel(node.label);
        if (!display) continue;
        labelScores.set(display, (labelScores.get(display) ?? 0) + score);
      }
      return Array.from(labelScores.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([label]) => label);
    };

    const activeStreets = [...streetCount.entries()]
      .map(([streetId, count]) => ({
        streetId,
        memberNodeLabels: memberLabelsFor(streetId),
        shardCount: count,
        density: count / candidateShards.length,
      }))
      .sort((a, b) => b.shardCount - a.shardCount)
      .slice(0, 5);

    const activeDomains = [...cityCount.entries()]
      .map(([domain, count]) => ({ domain, shardCount: count }))
      .sort((a, b) => b.shardCount - a.shardCount)
      .slice(0, 3);

    // 구(DistrictUnit) 집계 — 지구단위 계획 모드 활성화 시만 채워짐 (off 모드는 빈 배열).
    // 2026-04-25 · entity/slot 모드 — multi-membership 모든 districts 카운트.
    const districtUnitCount = new Map<string, number>();
    for (const hit of candidateShards) {
      const set = this.shardToDistrictUnits.get(hit.shardId);
      if (set) for (const unitId of set) districtUnitCount.set(unitId, (districtUnitCount.get(unitId) ?? 0) + 1);
    }
    const activeDistrictUnits = [...districtUnitCount.entries()]
      .map(([districtId, count]) => {
        const unit = this.districtUnits.get(districtId);
        if (!unit) return null;
        return {
          districtId,
          domain: unit.domain,
          character: unit.character,
          shardCount: count,
          characterStability: unit.characterStability,
        };
      })
      .filter((u): u is NonNullable<typeof u> => u != null)
      .sort((a, b) => b.shardCount - a.shardCount)
      .slice(0, 3);

    // 자기장 맥락 — 원시 streetId 는 내부 보존, memberNodeLabels 사전 해석
    const magneticContext: Array<{ streetId: string; memberNodeLabels: string[]; relatedShardIds: string[] }> = [];
    if (activeStreets.length > 0) {
      const adjStreets = this.streetAdj.get(activeStreets[0].streetId);
      if (adjStreets) {
        for (const adjSt of Array.from(adjStreets).slice(0, 3)) {
          const sids = this.streetToShards.get(adjSt) ?? [];
          if (sids.length > 0) {
            magneticContext.push({
              streetId: adjSt,
              memberNodeLabels: memberLabelsFor(adjSt),
              relatedShardIds: sids.slice(0, 5),
            });
          }
        }
      }
    }

    // Inter-distance (분산도) — 후보 shard들이 몇 개 시(domain)에 걸쳐있는지
    const uniqueDomains = new Set(finalShardHits.map((h) => this.shardToDomain.get(h.shardId)).filter(Boolean));
    const uniqueStreets = new Set(finalShardHits.map((h) => this.shardToStreet.get(h.shardId)).filter(Boolean));
    const interDistance = uniqueStreets.size + uniqueDomains.size * 0.5;
    let dispersion: 'focused' | 'moderate' | 'cross-context' = 'moderate';
    if (interDistance <= 2) dispersion = 'focused';
    else if (interDistance >= 5) dispersion = 'cross-context';

    // Gap scene 탐색 — 활성 scene들 사이에 있지만 검색되지 않은 인접 scene
    const gapContext: Array<{ sceneId: string; summary: string; relevance: number }> = [];
    const allScenes = this.store.getShardClusters();
    const visitedStreets = new Set(activeStreets.map((s) => s.streetId));
    for (const scene of allScenes) {
      if (visitedClusters.has(scene.id)) continue;
      if (!scene.street) continue;
      // 활성 거리의 인접 거리에 있는 scene = gap candidate
      for (const activeStr of visitedStreets) {
        const adj = this.streetAdj.get(activeStr);
        if (adj && adj.has(scene.street)) {
          gapContext.push({
            sceneId: scene.id,
            summary: scene.summary.slice(0, 150),
            relevance: 0.5, // 인접 거리 기본 관련도
          });
          break;
        }
      }
    }
    gapContext.sort((a, b) => b.relevance - a.relevance);

    // Anomaly 감지 — 최근 자주 활성화되는 scene (24시간 내 shard 밀집).
    //   P2 최적화 (2026-04-18): TTL 30s 캐시. 신규 shard 시 invalidation.
    //   allScenes / shardMap 은 이미 위에서 얻은 것 재사용. 캐시 hit 시 그대로 반환.
    const anomalies = this.computeAnomalies(shardMap, allScenes, now);

    // 힌트 요약은 PromptRenderer가 즉석 생성 (G1 · 이른 serialization 제거).
    // 과거 `hintParts` + `spatialHints.summary` 블록은 여기서 제거됨.
    const spatialHints: import('./types.js').SpatialHint = {
      activeStreets,
      activeDomains,
      activeDistrictUnits,
      magneticContext,
      interDistance,
      dispersion,
      gapContext: gapContext.slice(0, 3),
      anomalies: anomalies.slice(0, 3),
      // summary 필드 제거 — 렌더러가 mode별로 즉석 생성
    };

    // ═══════════════════════════════════════════════════
    // ⑤ Domain Mix
    // ═══════════════════════════════════════════════════

    const domainMix: Record<string, number> = {};
    for (const hit of finalShardHits) {
      const district = this.shardToDomain.get(hit.shardId) ?? 'general';
      domainMix[district] = (domainMix[district] ?? 0) + hit.score;
    }
    const mixSum = Object.values(domainMix).reduce((s, v) => s + v, 0);
    if (mixSum > 0) {
      for (const k of Object.keys(domainMix)) domainMix[k] = +(domainMix[k] / mixSum).toFixed(3);
    }

    // ═══════════════════════════════════════════════════
    // ⑥ 토큰 예산 관리 + 해상도 분리
    //    consolidated shard → low-res (summary만)
    //    나머지 → high-res (full content) 우선, 예산 초과 시 low-res
    // ═══════════════════════════════════════════════════

    if (process.env.DOSI_DEBUG) {
      console.error(`[dosi-debug] relevantShards(pre-budget)=${relevantShards.length}, includeSceneShards=${includeSceneShards}`);
      console.error(`[dosi-debug] sample shard[0]: id=${relevantShards[0]?.id} contentLen=${relevantShards[0]?.content?.length}`);
    }

    const highResShards: Shard[] = [];
    const lowResShards: Array<{ shard: Shard; summary: string }> = [];
    let usedTokens = 0;

    const estimateTokens = (text: string): number => {
      const kr = (text.match(/[\uAC00-\uD7AF]/g) || []).length;
      return Math.ceil(kr / 2 + (text.length - kr) / 4);
    };

    for (const shard of relevantShards) {
      if (usedTokens >= TOKEN_BUDGET) break;

      if (shard.consolidated) {
        // consolidated → low-res (digest가 scene에 안착됨)
        const summary = shard.content.split(/[.\n]/)[0]?.slice(0, LOW_RES_MAX) ?? '';
        const tokens = estimateTokens(summary + shard.query);
        if (usedTokens + tokens <= TOKEN_BUDGET) {
          lowResShards.push({ shard, summary });
          usedTokens += tokens;
        }
      } else {
        // high-res 우선 시도
        const preview = shard.content.length > HIGH_RES_MAX
          ? shard.content.slice(0, HIGH_RES_MAX) + '…'
          : shard.content;
        const tokens = estimateTokens(preview + shard.query);
        if (usedTokens + tokens <= TOKEN_BUDGET) {
          highResShards.push(shard);
          usedTokens += tokens;
        } else {
          // 예산 부족 → low-res
          const summary = shard.content.split(/[.\n]/)[0]?.slice(0, LOW_RES_MAX) ?? '';
          const loTokens = estimateTokens(summary + shard.query);
          if (usedTokens + loTokens <= TOKEN_BUDGET) {
            lowResShards.push({ shard, summary });
            usedTokens += loTokens;
          }
        }
      }
    }

    // ═══════════════════════════════════════════════════
    // ⑦ Phase III · Citation 생성 (2026-04-18 v1.0)
    //   highResShards 만 인용 대상 (lowRes 는 summary 만 — 원문 인용 불가).
    //   marker 부여 규칙:
    //     · scene#N : highResShards 에서 anchor scene 이 처음 등장한 순서 (1..K)
    //     · shard#M : 같은 scene 내부에서 highResShards 등장 순서 (1..L)
    //   reason: scene id ∈ seedClusterSet → 'seed', else 'query_match'.
    //          'adjacent' 는 propagation 켜진 경우에만 (현재 default off 이므로 미사용).
    //   R-I3 경계: marker 만 prompt 에 노출. UUID 는 ResolvedContext.citations payload 통해 caller 에게.
    // ═══════════════════════════════════════════════════
    const scoreByShardId = new Map<string, number>();
    for (const h of finalShardHits) scoreByShardId.set(h.shardId, h.score);

    // P2-S6-D · 2026-04-20 · citation grouping axis.
    //   citation 을 Scene (LPA street) 단위로 그룹 vs legacy (v1 anchorClusterIds[0] 기준).
    //   2026-04-24 · production default 를 'scene' 으로 롤백. 근거:
    //     P2-S5 materializeStreetScenes 이후 'street' 경로가 halo 폭증으로 Bin
    //     −10pp / Missing +16.7pp 회귀 (ablation-2026-04-21T01-53-19 vs 2026-04-20T18-05-49).
    //   'street' 경로는 유지 (DOSI_CITATION_GROUP=street 또는 setCitationGroup('street') 로 opt-in).
    //   우선순위: instance setter (P2-S6-E ablation) > env > default. getCitationGroup() 참조.
    const citationGroupMode = this.getCitationGroup();
    let citations: SceneCitation[];
    if (citationGroupMode === 'street' && this.scenesByStreet.size > 0) {
      const seedShardSet = new Set<string>(seedCandidates.map((c) => c.shardId));
      citations = this.buildStreetCitations(highResShards, seedShardSet, scoreByShardId);
    } else {
      const citationByScene = new Map<string, SceneCitation>();
      let nextSceneMarker = 1;
      for (const shard of highResShards) {
        const anchorScenes = shard.anchorClusterIds ?? [];
        // Shard 가 multi-scene anchored 인 경우: 가장 처음 만난 scene 에만 귀속 (marker 충돌 방지).
        //   추후 multi-membership UI 가 필요해지면 shardMarker 가 (N1.M, N2.M) 복수 노출되도록 확장.
        const primarySceneId = anchorScenes[0];
        if (!primarySceneId) continue;

        let citation = citationByScene.get(primarySceneId);
        if (!citation) {
          const scene = this.store.getShardCluster(primarySceneId);
          if (!scene) continue;
          // citation district: 이 scene 의 anchor shard 들이 속한 DistrictUnit 중 최빈 1 개.
          //   (B1 격하 — retrieval 영향 0, citation label 전용. Phase III 2026-04-18 결정.)
          //   2026-04-25 · multi-membership 모든 districts 합쳐 빈도 집계.
          let citationDistrictId: string | undefined;
          const districtTally = new Map<string, number>();
          for (const sid of scene.shardIds) {
            const set = this.shardToDistrictUnits.get(sid);
            if (set) for (const did of set) districtTally.set(did, (districtTally.get(did) ?? 0) + 1);
          }
          if (districtTally.size > 0) {
            citationDistrictId = [...districtTally.entries()].sort((a, b) => b[1] - a[1])[0][0];
          }
          const citationDomain = this.shardToDomain.get(primarySceneId)
            ?? this.shardToDomain.get(scene.shardIds[0] ?? '');
          citation = {
            sceneMarker: nextSceneMarker++,
            sceneId: primarySceneId,
            sceneSummary: scene.summary,
            domain: citationDomain,
            districtId: citationDistrictId,
            reason: seedClusterSet.has(primarySceneId) ? 'seed' : 'query_match',
            shards: [],
          };
          citationByScene.set(primarySceneId, citation);
        }

        citation.shards.push({
          shardMarker: citation.shards.length + 1,
          shardId: shard.id,
          preview: shard.content.slice(0, 100),
          createdAt: shard.createdAt,
          score: scoreByShardId.get(shard.id) ?? 0,
          // cg=scene 에선 clusterId === primarySceneId. 타입 일관성 목적 주입.
          clusterId: shard.anchorClusterIds?.[0],
        });
      }

      citations = [...citationByScene.values()].sort(
        (a, b) => a.sceneMarker - b.sceneMarker
      );
    }

    // shardId → "scene#N:shard#M" lookup (renderer 용).
    const shardMarkerByShardId = new Map<string, string>();
    for (const c of citations) {
      for (const s of c.shards) {
        shardMarkerByShardId.set(s.shardId, `scene#${c.sceneMarker}:shard#${s.shardMarker}`);
      }
    }

    // ═══════════════════════════════════════════════════
    // ⑧ Scene Prompt 생성
    // ═══════════════════════════════════════════════════

    const activeSceneSummaries: string[] = [];
    for (const sceneId of Array.from(visitedClusters)) {
      const scene = this.store.getShardCluster(sceneId);
      if (scene) activeSceneSummaries.push(scene.summary);
    }

    // G1 · PromptRenderer 경계층 — internal struct 구성 후 render
    const scenePromptInternal: import('./prompt-renderer.js').ScenePromptInternal = {
      highResShards,
      lowResShards,
      domainMix,
      domains,
      sceneSummaries: activeSceneSummaries,
      spatialHints,
      citations,
      shardMarkerByShardId,
    };
    const scenePrompt = renderScenePrompt(scenePromptInternal, { mode: 'beta', layout: this.promptLayout });

    return {
      matchedNodes: [],
      relevantShards: highResShards,
      lowResShards,
      scenePrompt,
      domainMix,
      centroid: null,
      spatialHints,
      estimatedTokens: usedTokens,
      citations,
      // harness·ablation 실험에서 α/β mode 토글 시 재렌더링에 사용
      scenePromptInternal,
    };
  }

  /** shard content에서 핵심 결론 추출 (코드 기반, LLM 불필요). */
  private extractDigest(content: string): string {
    const markers = ['결론:', '→ ', '방향:', '결정:', '핵심:', '요약:', 'Result:', 'Conclusion:'];
    for (const m of markers) {
      const idx = content.indexOf(m);
      if (idx >= 0) {
        const after = content.slice(idx + m.length).trim();
        const first = after.split(/[.\n]/)[0]?.trim();
        if (first && first.length > 10) return first.slice(0, 80);
      }
    }
    return (content.split(/[.\n]/)[0]?.trim() ?? '').slice(0, 80);
  }

  /**
   * (구 buildScenePromptV2 / V3 는 G1 · PromptRenderer 도입으로 제거됨 — 2026-04-18).
   * 문자열 조립 책임은 `src/prompt-renderer.ts` `renderScenePrompt()` 로 이관.
   * 엔진은 `ScenePromptInternal` 구조체만 조립하고 렌더링은 경계층이 담당.
   */

  /**
   * 레거시 파이프라인 — 노드 중심 검색 (하위 호환).
   * v1에서 사용하던 방식. 벤치마크 비교용으로 보존.
   */
  async resolveContextLegacy(query: string, topK = 15): Promise<ResolvedContext> {
    const nodes = this.store.getNodes();
    const edges = this.store.getEdges();
    const domains = this.store.getDomains();
    const shards = this.store.getShards();

    // ── A. 노드 검색 (기존) ──────────────────────
    const bm25Hits = this.bm25.search(query, topK * 2);

    let embeddingHits: Array<{ nodeId: string; score: number }> = [];
    if (this.embeddingReady) {
      try {
        embeddingHits = await this.embeddingIndex.search(query, topK * 2, 0.05);
      } catch (err) {
        console.error('[dosi] embedding 검색 실패 (BM25 fallback):', err);
      }
    }

    // ── B. Shard 검색 → 앵커 노드 역추적 ────────
    const shardBm25Hits = this.shardBm25.search(query, topK * 2);

    let shardEmbHits: Array<{ nodeId: string; score: number }> = [];
    if (this.shardEmbeddingReady) {
      try {
        shardEmbHits = await this.shardEmbeddingIndex.search(query, topK * 2, 0.05);
      } catch (err) {
        // 무시 — shard embedding 없어도 BM25 있음
      }
    }

    // shard hit → anchor node 점수 변환
    const shardMap = new Map(shards.map((s) => [s.id, s]));
    const shardToNodeScores = new Map<string, number>();

    const processShardHits = (hits: Array<{ nodeId: string; score: number }>, weight: number, useChunkMap: boolean) => {
      for (const hit of hits) {
        const shardId = useChunkMap
          ? (this.shardChunkToShard.get(hit.nodeId) ?? hit.nodeId)
          : hit.nodeId;
        const shard = shardMap.get(shardId);
        if (!shard) continue;
        for (const anchorId of shard.anchorNodeIds) {
          const prev = shardToNodeScores.get(anchorId) ?? 0;
          shardToNodeScores.set(anchorId, Math.max(prev, hit.score * weight));
        }
      }
    };
    processShardHits(shardBm25Hits, this.ALPHA, false);
    processShardHits(shardEmbHits, 1 - this.ALPHA, true);

    // ── C. 노드 + Shard 점수 병합 ───────────────
    const mergedScores = new Map<string, number>();

    for (const hit of bm25Hits) {
      const prev = mergedScores.get(hit.nodeId) ?? 0;
      mergedScores.set(hit.nodeId, prev + this.ALPHA * hit.score);
    }

    if (embeddingHits.length > 0) {
      const maxEmbScore = Math.max(...embeddingHits.map((h) => h.score), 1e-6);
      for (const hit of embeddingHits) {
        const normScore = hit.score / maxEmbScore;
        const prev = mergedScores.get(hit.nodeId) ?? 0;
        mergedScores.set(hit.nodeId, prev + (1 - this.ALPHA) * normScore);
      }
    } else if (shardToNodeScores.size === 0) {
      for (const hit of bm25Hits) {
        mergedScores.set(hit.nodeId, hit.score);
      }
    }

    for (const [nodeId, shardScore] of shardToNodeScores) {
      const prev = mergedScores.get(nodeId) ?? 0;
      mergedScores.set(nodeId, prev + shardScore);
    }

    const mergedHits = [...mergedScores.entries()]
      .map(([nodeId, score]) => ({ nodeId, score }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK * 2);

    // ── D. 주소체계 기반 확산 ────────────────────
    const spread = addressSpread(mergedHits, nodes, edges, this.streets);
    const topNodes = spread.slice(0, topK);

    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const matchedNodes: Array<GraphNode & { score: number }> = [];
    for (const hit of topNodes) {
      const node = nodeMap.get(hit.nodeId);
      if (node) {
        matchedNodes.push({ ...node, score: hit.score });
        this.store.touchNode(node.id);
      }
    }

    let centroid: [number, number] | null = null;
    let domainMix: Record<string, number> = {};
    if (matchedNodes.length > 0) {
      let wx = 0, wy = 0, wsum = 0;
      for (const n of matchedNodes) {
        wx += n.score * n.x;
        wy += n.score * n.y;
        wsum += n.score;
      }
      centroid = [+(wx / wsum).toFixed(3), +(wy / wsum).toFixed(3)];
      const centers = computeDomainCenters(nodes);
      domainMix = computeDomainMix(centroid, centers);
    }

    const matchedNodeIds = new Set(matchedNodes.map((n) => n.id));
    const relevantShards = findRelevantShards(matchedNodeIds, this.store.getShards());

    const scenePrompt = buildScenePrompt(matchedNodes, domainMix, centroid, relevantShards, domains);

    return { matchedNodes, relevantShards, scenePrompt, domainMix, centroid };
  }

  /**
   * 순수 shard 검색 — node/spread 우회. Layer 0 천장 측정용.
   * shard BM25 + shard embedding으로 직접 shard를 찾고 anchorNodeIds 반환.
   */
  /**
   * Phase III · Query rewriting union (2026-04-18 v1.0).
   *
   * 여러 query variant 에 대해 searchShardsOnly 를 돌리고, shardId 별로 점수 max 로 union.
   *   - 첫 variant 는 원본 query (full weight).
   *   - 후속 variant 는 0.7 × score 감쇠 — 확장 noise 가 원본 점수를 압도 안 하게 하한.
   *   - rewriter='off' 에선 호출되지 않음 (resolveContext 가 single-call 경로 선택).
   *
   * 반환은 score 내림차순, topK 절단.
   */
  async searchShardsOnlyMulti(
    queries: string[],
    topK = 15
  ): Promise<Array<{ shardId: string; anchorNodeIds: string[]; score: number }>> {
    const merged = new Map<string, { shardId: string; anchorNodeIds: string[]; score: number }>();
    let isFirst = true;
    for (const q of queries) {
      const hits = await this.searchShardsOnly(q, topK);
      // Non-original variant 감쇠 — env DOSI_QUERY_REWRITE_DECAY (default 0.7).
      // 원본 쿼리는 full weight 유지 → 기존 seed 우선순위 보장.
      const decay = isFirst ? 1.0 : this.queryRewriteDecay;
      isFirst = false;
      for (const h of hits) {
        const adjusted = h.score * decay;
        const prev = merged.get(h.shardId);
        if (!prev || adjusted > prev.score) {
          merged.set(h.shardId, { shardId: h.shardId, anchorNodeIds: h.anchorNodeIds, score: adjusted });
        }
      }
    }
    return [...merged.values()].sort((a, b) => b.score - a.score).slice(0, topK);
  }

  async searchShardsOnly(query: string, topK = 15): Promise<Array<{ shardId: string; anchorNodeIds: string[]; score: number }>> {
    const shards = this.store.getShards();
    const shardMap = new Map(shards.map((s) => [s.id, s]));

    // shard BM25
    const bm25Hits = this.shardBm25.search(query, topK * 3);

    // shard embedding
    let embHits: Array<{ nodeId: string; score: number }> = [];
    if (this.shardEmbeddingReady) {
      try {
        embHits = await this.shardEmbeddingIndex.search(query, topK * 3, 0.05);
      } catch { /* ignore */ }
    }

    // 점수 병합 (shardId 기준)
    const scores = new Map<string, number>();

    for (const hit of bm25Hits) {
      const prev = scores.get(hit.nodeId) ?? 0;
      scores.set(hit.nodeId, prev + this.ALPHA * hit.score);
    }

    if (embHits.length > 0) {
      const maxEmb = Math.max(...embHits.map((h) => h.score), 1e-6);
      for (const hit of embHits) {
        // 청크→shard 역매핑
        const shardId = this.shardChunkToShard.get(hit.nodeId) ?? hit.nodeId;
        const normScore = hit.score / maxEmb;
        const prev = scores.get(shardId) ?? 0;
        scores.set(shardId, Math.max(prev, (1 - this.ALPHA) * normScore));
      }
    } else {
      // embedding 없으면 BM25 점수 그대로
      for (const hit of bm25Hits) {
        scores.set(hit.nodeId, hit.score);
      }
    }

    return [...scores.entries()]
      .map(([shardId, score]) => ({
        shardId,
        anchorNodeIds: shardMap.get(shardId)?.anchorNodeIds ?? [],
        score,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // 레거시 Shard 검색 변종들 — 벤치마크 비교용으로만 유지. 현 파이프라인(resolveContext)
  // 에서 호출되지 않음. 2026-04-18 @deprecated 표기 (Phase 1 cleanup).
  //
  // 이 아래 searchShardsWith* 메서드들은 초기 실험 단계에서 각 공간 신호
  // (address hint / dong scope / district / street walk / magnetic / spatial rerank)의
  // 효과를 독립 측정하기 위해 만들어진 변종. 현재 DOSI 방법론은 resolveContext의
  // 5축 rerank + G1 renderer 로 통합됐으며, 이 변종들은 run-benchmark.ts 의
  // --pure-shard / --spatial-rerank 등 flag 에서만 호출됨.
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * @deprecated 레거시. resolveContext 의 spatialHints.activeStreets 로 통합됨.
   * shard 검색 + 노드 주소 힌트. 같은 동/구 shard 부스트.
   */
  async searchShardsWithAddressHint(query: string, topK = 15): Promise<Array<{ shardId: string; anchorNodeIds: string[]; score: number }>> {
    // 1. 순수 shard 검색 (넉넉하게)
    const rawHits = await this.searchShardsOnly(query, topK * 3);
    if (rawHits.length === 0) return [];

    const nodes = this.store.getNodes();
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));

    // 2. 상위 shard들의 anchor 노드에서 주소 수집 → "관심 동네" 파악
    //    2026-04-18: 구(DistrictUnit) 강한 부스트, 시(domain) 약한 부스트로 재정의.
    const topAnchors = rawHits.slice(0, Math.min(5, rawHits.length));
    const hotDomains = new Map<string, number>();      // 시(domain) → 등장 횟수
    const hotDistrictUnits = new Map<string, number>(); // 구(districtId) → 등장 횟수

    for (const hit of topAnchors) {
      for (const anchorId of hit.anchorNodeIds) {
        const node = nodeMap.get(anchorId);
        if (!node?.address) continue;
        hotDomains.set(node.address.domain, (hotDomains.get(node.address.domain) ?? 0) + 1);
        if (node.address.districtId) {
          hotDistrictUnits.set(node.address.districtId, (hotDistrictUnits.get(node.address.districtId) ?? 0) + 1);
        }
      }
    }

    // 3. 모든 shard 결과에 주소 근접성 부스트 적용
    const boosted = rawHits.map((hit) => {
      let addressBoost = 0;

      for (const anchorId of hit.anchorNodeIds) {
        const node = nodeMap.get(anchorId);
        if (!node?.address) continue;

        // 같은 구(DistrictUnit) 에 있으면 강한 부스트 — character 일치 신호
        if (node.address.districtId && hotDistrictUnits.has(node.address.districtId)) {
          addressBoost = Math.max(addressBoost, 0.15 * (hotDistrictUnits.get(node.address.districtId)! / topAnchors.length));
        }
        // 같은 시(domain) 에 있으면 약한 부스트
        else if (hotDomains.has(node.address.domain)) {
          addressBoost = Math.max(addressBoost, 0.05 * (hotDomains.get(node.address.domain)! / topAnchors.length));
        }
      }

      return {
        ...hit,
        score: hit.score + addressBoost,
      };
    });

    return boosted
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  /**
   * ADDRESS-FIRST 검색 — 동 centroid로 범위를 좁힌 후 shard 검색.
   *
   * 파이프라인:
   *   1. 쿼리 embedding → 동 centroid 코사인 유사도로 상위 동 선택
   *   2. 선택된 동 소속 노드에 연결된 shard만 후보로 제한
   *   3. 후보 shard 내에서 BM25 + embedding 검색
   *   → 주소가 "의미 단위"이므로 주소만으로 검색 범위 축소
   */
  async searchShardsWithDongScope(
    query: string,
    topK = 15,
    dongTopN = 3
  ): Promise<Array<{ shardId: string; anchorNodeIds: string[]; score: number }>> {
    const shards = this.store.getShards();
    if (shards.length === 0) return [];

    // ── 1. 쿼리 → 상위 N개 동 선택 ──
    let scopedShardIds: Set<string> | null = null;

    if (this.dongCentroids.size > 0) {
      const queryVec = await embed(query);

      // 각 동과의 유사도 계산
      const dongScores: Array<{ dong: string; score: number }> = [];
      for (const [dongName, centroid] of this.dongCentroids) {
        const sim = cosineSimilarity(queryVec, centroid);
        dongScores.push({ dong: dongName, score: sim });
      }
      dongScores.sort((a, b) => b.score - a.score);

      // 상위 N개 동 선택 (최소 유사도 0.15 이상만)
      const topDongs = dongScores
        .filter((d) => d.score >= 0.15)
        .slice(0, dongTopN);

      if (topDongs.length > 0) {
        // 선택된 동의 소속 노드 수집
        const scopedNodeIds = new Set<string>();
        for (const d of topDongs) {
          const members = this.dongMembers.get(d.dong);
          if (members) {
            for (const nid of members) scopedNodeIds.add(nid);
          }
        }

        // 소속 노드에 연결된 shard만 후보
        scopedShardIds = new Set<string>();
        for (const s of shards) {
          if (s.anchorNodeIds.some((aid) => scopedNodeIds.has(aid))) {
            scopedShardIds.add(s.id);
          }
        }

        console.error(
          `[dosi] dong scope: top ${topDongs.length}개 동 → ` +
          `${scopedNodeIds.size}개 노드, ${scopedShardIds.size}/${shards.length}개 shard`
        );
      }
    }

    // ── 2. scoped shard 내에서 BM25 + embedding 검색 ──
    // 전체 검색 후 scope 필터링 (BM25Index가 subset 검색 미지원이므로)
    const bm25Hits = this.shardBm25.search(query, topK * 5);
    let embHits: Array<{ nodeId: string; score: number }> = [];
    if (this.shardEmbeddingReady) {
      try {
        embHits = await this.shardEmbeddingIndex.search(query, topK * 5, 0.05);
      } catch { /* ignore */ }
    }

    // 점수 병합
    const scores = new Map<string, number>();
    const shardMap = new Map(shards.map((s) => [s.id, s]));

    for (const hit of bm25Hits) {
      if (scopedShardIds && !scopedShardIds.has(hit.nodeId)) continue;
      const prev = scores.get(hit.nodeId) ?? 0;
      scores.set(hit.nodeId, prev + this.ALPHA * hit.score);
    }

    if (embHits.length > 0) {
      const maxEmb = Math.max(...embHits.map((h) => h.score), 1e-6);
      for (const hit of embHits) {
        const shardId = this.shardChunkToShard.get(hit.nodeId) ?? hit.nodeId;
        if (scopedShardIds && !scopedShardIds.has(shardId)) continue;
        const normScore = hit.score / maxEmb;
        const prev = scores.get(shardId) ?? 0;
        scores.set(shardId, Math.max(prev, (1 - this.ALPHA) * normScore));
      }
    } else {
      for (const hit of bm25Hits) {
        if (scopedShardIds && !scopedShardIds.has(hit.nodeId)) continue;
        scores.set(hit.nodeId, hit.score);
      }
    }

    return [...scores.entries()]
      .map(([shardId, score]) => ({
        shardId,
        anchorNodeIds: shardMap.get(shardId)?.anchorNodeIds ?? [],
        score,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  /**
   * A: DISTRICT SCOPE — shard embedding 기반 구 centroid로 구 단위 범위 축소 후 검색.
   *
   * MUNGI 교훈: 동 단위는 너무 세분화. 구(= domain) 단위가 적절.
   * 핵심 차이: centroid가 노드가 아닌 shard embedding 평균.
   */
  async searchShardsWithDistrictScope(
    query: string,
    topK = 15,
    districtTopN = 3
  ): Promise<Array<{ shardId: string; anchorNodeIds: string[]; score: number }>> {
    const shards = this.store.getShards();
    if (shards.length === 0) return [];

    let scopedShardIds: Set<string> | null = null;

    if (this.domainCentroids.size > 0) {
      const queryVec = await embed(query);

      const distScores: Array<{ district: string; score: number }> = [];
      for (const [dist, centroid] of this.domainCentroids) {
        distScores.push({ district: dist, score: cosineSimilarity(queryVec, centroid) });
      }
      distScores.sort((a, b) => b.score - a.score);

      const topDists = distScores
        .filter((d) => d.score >= 0.10)
        .slice(0, districtTopN);

      if (topDists.length > 0) {
        scopedShardIds = new Set<string>();
        for (const d of topDists) {
          const members = this.domainShards.get(d.district);
          if (members) for (const sid of members) scopedShardIds.add(sid);
        }
        console.error(
          `[dosi] district scope: top ${topDists.map(d => `${d.district}(${d.score.toFixed(2)})`).join(', ')} → ` +
          `${scopedShardIds.size}/${shards.length}개 shard`
        );
      }
    }

    // 전체 검색 후 scope 필터링
    const bm25Hits = this.shardBm25.search(query, topK * 5);
    let embHits: Array<{ nodeId: string; score: number }> = [];
    if (this.shardEmbeddingReady) {
      try { embHits = await this.shardEmbeddingIndex.search(query, topK * 5, 0.05); } catch { /* ignore */ }
    }

    const scores = new Map<string, number>();
    const shardMap = new Map(shards.map((s) => [s.id, s]));

    for (const hit of bm25Hits) {
      if (scopedShardIds && !scopedShardIds.has(hit.nodeId)) continue;
      scores.set(hit.nodeId, (scores.get(hit.nodeId) ?? 0) + this.ALPHA * hit.score);
    }
    if (embHits.length > 0) {
      const maxEmb = Math.max(...embHits.map((h) => h.score), 1e-6);
      for (const hit of embHits) {
        const shardId = this.shardChunkToShard.get(hit.nodeId) ?? hit.nodeId;
        if (scopedShardIds && !scopedShardIds.has(shardId)) continue;
        const normScore = hit.score / maxEmb;
        scores.set(shardId, Math.max(scores.get(shardId) ?? 0, (1 - this.ALPHA) * normScore));
      }
    } else {
      for (const hit of bm25Hits) {
        if (scopedShardIds && !scopedShardIds.has(hit.nodeId)) continue;
        scores.set(hit.nodeId, hit.score);
      }
    }

    return [...scores.entries()]
      .map(([shardId, score]) => ({
        shardId,
        anchorNodeIds: shardMap.get(shardId)?.anchorNodeIds ?? [],
        score,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  /**
   * B: DISTRICT SCOPE + DONG SOFT WEIGHT
   *
   * 구 단위로 hard scope 축소 (A와 동일) +
   * scope 내 결과에 동 유사도를 soft weight로 곱산.
   * 동은 배제가 아니라 우선순위 조정 역할.
   */
  async searchShardsWithDistrictScopeDongWeight(
    query: string,
    topK = 15,
    districtTopN = 3
  ): Promise<Array<{ shardId: string; anchorNodeIds: string[]; score: number }>> {
    // A와 동일한 district scope 검색
    const baseHits = await this.searchShardsWithDistrictScope(query, topK * 2, districtTopN);
    if (baseHits.length === 0) return [];

    // 동 유사도 계산
    if (this.dongCentroids.size === 0) return baseHits.slice(0, topK);

    const queryVec = await embed(query);
    const dongScores = new Map<string, number>();
    for (const [dongName, centroid] of this.dongCentroids) {
      dongScores.set(dongName, cosineSimilarity(queryVec, centroid));
    }

    // 각 shard의 anchor 노드 → dong → dong 유사도를 soft weight로 적용
    const nodes = this.store.getNodes();
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));

    const weighted = baseHits.map((hit) => {
      let bestDongSim = 0;
      for (const anchorId of hit.anchorNodeIds) {
        const dong = this.nodeToDong.get(anchorId);
        if (!dong) continue;
        const dongSim = dongScores.get(dong) ?? 0;
        bestDongSim = Math.max(bestDongSim, dongSim);
      }
      // soft weight: 0.7 * base + 0.3 * dong_similarity
      const weightedScore = hit.score * (0.7 + 0.3 * bestDongSim);
      return { ...hit, score: weightedScore };
    });

    return weighted
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  /**
   * C: STREET WALK — shard 히트의 anchor 노드에서 엣지/스트리트를 따라 이웃 shard 탐색.
   *
   * 파이프라인:
   *   1. 순수 shard 검색 (BM25 + embedding)
   *   2. 상위 히트의 anchor 노드 수집
   *   3. anchor에서 엣지 1-2hop 이웃 노드 탐색 (streetDecay로 감쇠)
   *   4. 이웃 노드의 shard를 감쇠 점수로 추가
   *   → 도메인 횡단도 엣지가 있으면 도달 ("자전거"↔"치앙마이 라이딩")
   */
  async searchShardsWithStreetWalk(
    query: string,
    topK = 15
  ): Promise<Array<{ shardId: string; anchorNodeIds: string[]; score: number }>> {
    // 1. 순수 shard 검색
    const baseHits = await this.searchShardsOnly(query, topK);
    if (baseHits.length === 0) return [];

    const shards = this.store.getShards();
    const edges = this.store.getEdges();
    const shardMap = new Map(shards.map((s) => [s.id, s]));

    // 노드→shard 역매핑 (한 노드에 여러 shard 가능)
    const nodeToShards = new Map<string, string[]>();
    for (const s of shards) {
      for (const aid of s.anchorNodeIds) {
        const arr = nodeToShards.get(aid);
        if (arr) arr.push(s.id);
        else nodeToShards.set(aid, [s.id]);
      }
    }

    // 엣지 인접 리스트
    const adj = buildAdjSet(edges);

    // 2. 상위 히트의 anchor 노드에서 스트리트/엣지 탐색
    const resultScores = new Map<string, number>();

    // base 점수 넣기
    for (const hit of baseHits) {
      resultScores.set(hit.shardId, hit.score);
    }

    // 상위 히트의 anchor 노드
    const seedAnchors = new Set<string>();
    const topHits = baseHits.slice(0, Math.min(8, baseHits.length));
    for (const hit of topHits) {
      for (const aid of hit.anchorNodeIds) seedAnchors.add(aid);
    }

    // anchor 점수 (shard 점수의 최대값)
    const anchorScores = new Map<string, number>();
    for (const hit of topHits) {
      for (const aid of hit.anchorNodeIds) {
        anchorScores.set(aid, Math.max(anchorScores.get(aid) ?? 0, hit.score));
      }
    }

    // 3. 1-hop, 2-hop 이웃 탐색 + streetDecay 감쇠
    for (const [anchorId, anchorScore] of Array.from(anchorScores.entries())) {
      const neighbors1 = adj.get(anchorId);
      if (!neighbors1) continue;

      for (const n1 of Array.from(neighbors1)) {
        // streetDecay로 감쇠 계수
        const decay1 = this.streets
          ? streetDecay(anchorId, n1, this.streets, adj)
          : 0.35; // 스트리트 정보 없으면 기본 1-hop 감쇠

        const n1Shards = nodeToShards.get(n1);
        if (n1Shards) {
          for (const sid of n1Shards) {
            const walkScore = anchorScore * decay1;
            resultScores.set(sid, Math.max(resultScores.get(sid) ?? 0, walkScore));
          }
        }

        // 2-hop
        const neighbors2 = adj.get(n1);
        if (!neighbors2) continue;
        for (const n2 of Array.from(neighbors2)) {
          if (seedAnchors.has(n2)) continue; // 이미 seed이면 스킵
          const decay2 = this.streets
            ? streetDecay(anchorId, n2, this.streets, adj)
            : 0.20;

          const n2Shards = nodeToShards.get(n2);
          if (n2Shards) {
            for (const sid of n2Shards) {
              const walkScore = anchorScore * decay2;
              resultScores.set(sid, Math.max(resultScores.get(sid) ?? 0, walkScore));
            }
          }
        }
      }
    }

    return [...resultScores.entries()]
      .map(([shardId, score]) => ({
        shardId,
        anchorNodeIds: shardMap.get(shardId)?.anchorNodeIds ?? [],
        score,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  /**
   * SPATIAL COHERENCE RE-RANKING
   *
   * 공간 힌트의 추론 가치를 검증하는 메서드.
   *
   * 원리:
   *   - shard 검색으로 넉넉한 후보풀 확보 (K×3)
   *   - 후보들의 공간 분포 분석: 어느 거리/시에 밀집?
   *   - 밀집 = 맥락적 군집 = 정답일 확률 높음
   *   - 군집도(coherence)로 re-rank
   *
   * 아키텍처 위치:
   *   추론이 shard를 처리하는 동안, 병렬로 공간 분해가 일어남.
   *   처리 중인 shard들이 같은 거리에 모여있다 = 맥락이 수렴 중.
   *   이 정보가 힌트로 돌아와서 "이 거리의 shard가 더 관련 있을 것"이라는 신호.
   *
   * 노드 참조 없음. shardToStreet, shardToDomain 직접 매핑만 사용.
   */
  async searchShardsWithSpatialRerank(
    query: string,
    topK = 15
  ): Promise<Array<{ shardId: string; anchorNodeIds: string[]; score: number }>> {
    // ── 1. 넉넉한 후보풀 확보 ──
    const candidates = await this.searchShardsOnly(query, topK * 3);
    if (candidates.length === 0) return [];

    const shardMap = new Map(this.store.getShards().map((s) => [s.id, s]));

    if (this.shardToStreet.size === 0) {
      return candidates.slice(0, topK);
    }

    // ── 2. 후보들의 공간 분포 분석 (거리/시 군집도) ──
    const streetCount = new Map<string, number>();  // 거리별 후보 수
    const cityCount = new Map<string, number>();    // 시별 후보 수
    const streetScoreSum = new Map<string, number>(); // 거리별 점수 합

    for (const hit of candidates) {
      const st = this.shardToStreet.get(hit.shardId);
      if (st) {
        streetCount.set(st, (streetCount.get(st) ?? 0) + 1);
        streetScoreSum.set(st, (streetScoreSum.get(st) ?? 0) + hit.score);
      }
      const city = this.shardToDomain.get(hit.shardId);
      if (city) {
        cityCount.set(city, (cityCount.get(city) ?? 0) + 1);
      }
    }

    // 인접 거리도 군집에 포함 (자기장 전파)
    const effectiveStreetCount = new Map<string, number>();
    for (const [st, cnt] of Array.from(streetCount.entries())) {
      effectiveStreetCount.set(st, (effectiveStreetCount.get(st) ?? 0) + cnt);
      const neighbors = this.streetAdj.get(st);
      if (neighbors) {
        for (const nst of Array.from(neighbors)) {
          effectiveStreetCount.set(nst, (effectiveStreetCount.get(nst) ?? 0) + cnt * 0.5);
        }
      }
    }

    // ── 3. Coherence 기반 re-rank ──
    // 같은 거리에 후보가 많을수록 = 맥락 수렴 = coherence 높음
    const reranked = candidates.map((hit) => {
      const st = this.shardToStreet.get(hit.shardId);
      const city = this.shardToDomain.get(hit.shardId);

      let coherenceBonus = 0;

      // 거리 군집 보너스: 이 shard의 거리에 후보가 몇 개 모여있나
      if (st) {
        const density = effectiveStreetCount.get(st) ?? 0;
        if (density >= 2) {
          // 밀집도 정규화 (2개 이상일 때 보너스)
          coherenceBonus += Math.min(density / candidates.length, 0.3) * 0.5;
        }
      }

      // 시 군집 보너스 (약하게)
      if (city) {
        const cityDensity = cityCount.get(city) ?? 0;
        if (cityDensity >= 3) {
          coherenceBonus += Math.min(cityDensity / candidates.length, 0.3) * 0.2;
        }
      }

      return {
        ...hit,
        score: hit.score * (1 + coherenceBonus), // 비율 부스트 (절대값 아닌 비율)
      };
    });

    return reranked
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  /** 기억 저장 — scene 앵커링 포함 (동기, 노드 경유 없는 레거시 경로) */
  storeMemory(
    content: string,
    query: string,
    anchorNodeIds?: string[]
  ): Shard {
    let anchors = anchorNodeIds ?? [];
    if (anchors.length === 0) {
      const hits = this.bm25.search(query, 5, 0.1);
      anchors = hits.map((h) => h.nodeId);
    }

    const recent = this.store.getRecentShards(3);
    const parentShardIds = recent.map((s) => s.id);

    const shardId = `shard-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    // scene 매칭 또는 생성
    const anchorClusterIds = this.findOrCreateShardCluster(content, query, shardId);

    const shard: Shard = {
      id: shardId,
      content,
      anchorNodeIds: anchors,
      anchorClusterIds,
      query,
      parentShardIds,
      createdAt: Date.now(),
    };

    this.store.addShard(shard);

    // scene에 shard 연결
    for (const sceneId of anchorClusterIds) {
      this.store.linkShardToCluster(shardId, sceneId);
    }

    // P2 (2026-04-18): anomaly cache invalidation — 신규 shard 가 24h window 에 진입.
    this.invalidateAnomalyCache();

    return shard;
  }

  /**
   * shard에 맞는 scene을 찾거나 새로 만든다 (2026-04-20 P1'-A · 재설계).
   *
   * 매칭 정책:
   *   1. query + content.head 를 tokenize → extended stopword 제거 → "topic tokens"
   *   2. topic tokens < minTokens 이면 기존 scene 매칭 skip (→ 새 scene)
   *   3. 각 기존 scene 마다:
   *        · shardIds.length >= maxShards 이면 skip (cap)
   *        · scene.summary 의 topic tokens 추출
   *        · score = overlap / query.topicTokens.length  (recall over query)
   *        · score >= threshold 이면 후보
   *      가장 높은 score 의 scene 선택.
   *   4. 매칭 실패 시 새 scene 생성 (summary = 원본 query).
   *
   * env:
   *   DOSI_SCENE_MERGE_THRESHOLD (default 0.5)
   *   DOSI_SCENE_MERGE_MAX_SHARDS (default 30)
   *   DOSI_SCENE_MERGE_MIN_TOKENS (default 3)
   *   DOSI_SCENE_MERGE_STOP=off   → legacy 0.3 + no stopword (back-compat)
   */
  private findOrCreateShardCluster(content: string, query: string, shardId: string): string[] {
    const scenes = this.store.getShardClusters();
    const matched: string[] = [];

    // Legacy mode — 기존 동작 그대로 유지 (AB 비교·rollback 용)
    if (!this.sceneMergeStopOn) {
      const queryTokens = this.tokenize(query + ' ' + content.slice(0, 200));
      let bestScene: ShardCluster | null = null;
      let bestScore = 0;
      for (const scene of scenes) {
        const sceneTokens = new Set(this.tokenize(scene.summary));
        let overlap = 0;
        for (const t of queryTokens) if (sceneTokens.has(t)) overlap++;
        const score = queryTokens.length > 0 ? overlap / queryTokens.length : 0;
        if (score > bestScore && score > 0.3) {
          bestScore = score;
          bestScene = scene;
        }
      }
      if (bestScene) {
        matched.push(bestScene.id);
        return matched;
      }
    } else {
      // ── New mode (P1'-A) ────────────────────────────────
      const queryTopicTokens = this.extractTopicTokens(
        query + ' ' + content.slice(0, 200)
      );

      // 유효 토픽 토큰이 너무 적으면 무조건 새 scene — "I'm, looking, for..." 만 남은 경우.
      if (queryTopicTokens.size >= this.sceneMergeMinTokens) {
        let bestScene: ShardCluster | null = null;
        let bestScore = 0;
        for (const scene of scenes) {
          if (scene.shardIds.length >= this.sceneMergeMaxShards) continue;
          const sceneTopicTokens = this.extractTopicTokens(scene.summary);
          if (sceneTopicTokens.size === 0) continue;
          let overlap = 0;
          for (const t of queryTopicTokens) {
            if (sceneTopicTokens.has(t)) overlap++;
          }
          const score = overlap / queryTopicTokens.size;
          if (score >= this.sceneMergeThreshold && score > bestScore) {
            bestScore = score;
            bestScene = scene;
          }
        }
        if (bestScene) {
          matched.push(bestScene.id);
          return matched;
        }
      }
    }

    // 전략 2: 새 scene 생성
    const summary = query.length > 0
      ? query
      : content.slice(0, 120);

    // 거리/구 추론 (shardToStreet, shardToDomain에서 - 아직 매핑 전이면 빈 값)
    // ⚠️  P1'-A 시점에는 이 맵이 비어있음 (rebuildSpatial 이전). P1'-B 에서 사후 주입.
    const street = this.shardToStreet.get(shardId);
    const district = this.shardToDomain.get(shardId);

    const newScene: ShardCluster = {
      id: `scene-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      summary,
      street,
      district,
      shardIds: [shardId],
      spatialNodeIds: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    this.store.addShardCluster(newScene);
    matched.push(newScene.id);

    return matched;
  }

  /** stopword 제거 후 남은 고유 토픽 토큰 집합. scene merge 결정 전용. */
  private extractTopicTokens(text: string): Set<string> {
    const out = new Set<string>();
    for (const t of this.tokenize(text)) {
      if (SpatialMemoryEngine.SCENE_MERGE_STOPWORDS.has(t)) continue;
      if (/^\d+$/.test(t)) continue;           // 순수 숫자 제외 (연·월·일 은 topic signal 약함)
      if (t.length < 3) continue;               // 짧은 noise 제거 ("ok", "hi" 등)
      out.add(t);
    }
    return out;
  }

  /** 단순 토크나이저 (BM25와 동일 로직 재사용) */
  private tokenize(text: string): string[] {
    return text
      .toLowerCase()
      .replace(/[^\w\sㄱ-ㅎ가-힣]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 1);
  }

  /**
   * 기억 저장 (v0.4 — 텍스트 먼지 분해 + 주소 배치).
   *
   * 파이프라인:
   *   1. 텍스트 → 의미 단위 청크로 분해
   *   2. 각 청크에 도메인 추론 + embedding 좌표 배치
   *   3. 청크를 GraphNode로 저장 (주소 필드 포함)
   *   4. 인접 청크 간 엣지 생성
   *   5. 원본 텍스트를 shard로 보존 (청크 노드에 앵커링)
   *   6. BM25 인덱스 갱신
   *
   * 반환: { shard, chunkNodeIds }
   */
  async storeMemoryChunked(
    content: string,
    query: string
  ): Promise<{ shard: Shard; chunkNodeIds: string[] }> {
    // 1. 텍스트 분해
    //    bulkMode = true 인 경우 chunkSync 사용 (문장별 embedding 생략)
    //    세션당 50문장 × 150ms = 7.5s 의 병목을 제거. 품질 약간 하락 수용.
    //    전체 인제스트 후 embedding 인덱스는 수동 rebuildIndex로 한꺼번에 재구축됨.
    let chunks;
    if (this._bulkMode) {
      chunks = chunkSync(content);
    } else {
      try {
        chunks = await chunkWithEmbedding(content);
      } catch {
        chunks = chunkSync(content);
      }
    }

    if (chunks.length === 0) {
      // 청크가 없으면 레거시 방식 fallback
      const shard = this.storeMemory(content, query);
      return { shard, chunkNodeIds: [] };
    }

    // 1.5 Plan D (2026-04-19) — chunk 단위 SpatialContext 결정 + 공간 주도 배치.
    //   Plan C v2 계승: chunk 마다 LLM 1-shot 호출 (캐시로 반복 무료).
    //   확장: 시 이름뿐 아니라 {city, district, character} 까지 받음 → placement 에
    //         city 영역 + district 방향 힌트 전달, DistrictUnit.character 에 주입.
    //   Scene 은 LLM 이 이름 짓지 않음 — edge + 자기장 계산 결과 (Plan E).
    //   default 'keyword' 는 chunk.domain (기존 chunkWithEmbedding 결과) 그대로.
    const domainMode = process.env.DOSI_DOMAIN_INFERENCE ?? 'keyword';
    // 각 chunk 의 LLM 맥락 — 병렬 수집, index 정렬 유지.
    // 2026-04-25 · 'embedding' 모드 추가 — LLM 호출 없이 DomainRegistry 직접 사용.
    //   keyword/embedding 모드는 LLM ctx 수집 단계 skip (chunk 루프 내부에서 embedding 으로 처리).
    const chunkContexts: Array<SpatialContext | null> = new Array(chunks.length).fill(null);
    if (domainMode !== 'keyword' && domainMode !== 'embedding') {
      const contextResults = await Promise.all(
        chunks.map((chunk) =>
          inferSpatialContext(chunk.text).catch(() => null)
        )
      );
      for (let i = 0; i < chunks.length; i++) {
        const ctx = contextResults[i];
        if (ctx && ctx.city && ctx.city !== 'general') {
          chunks[i].domain = ctx.city;
          chunkContexts[i] = ctx;
        }
      }
      if (process.env.DOSI_DEBUG) {
        const preview = chunkContexts
          .map((c, i) => (c ? `[${i}] ${c.city}/${c.district}` : `[${i}] keyword(${chunks[i].domain})`))
          .join(' · ');
        console.error(`[dosi-domain] chunks: ${preview}`);
      }
    }

    // 2. shard 생성 (원본 보존)
    const shardId = `shard-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const recent = this.store.getRecentShards(3);

    // 3. 각 청크 → GraphNode
    //    existingNodes: 인제스트 중 "현재까지 배치된 노드" 로컬 뷰.
    //    ⚠ store.getNodes() 는 내부 배열 레퍼런스를 반환. 여기서 push 하면 store 에 이중으로
    //    들어가므로 slice() 로 방어적 복사 (2026-04-19 Plan D 검증 중 발견된 2x 중복 버그 수정).
    const chunkNodeIds: string[] = [];
    const existingNodes = this.store.getNodes().slice();

    for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
      const chunk = chunks[cIdx];
      const nodeId = `dust-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      // Node label: stopword 제거 + content word 상위 추출 (Phase 1 cleanup).
      // BM25 인덱싱 + cross-shard 엣지 판정 + memberNodeLabels 해석에 모두 쓰임.
      const label = extractNodeLabel(chunk.text);
      // chunk.domain 은 chunker 의 keyword inferDomain (default 'general' fallback 포함)
      // 또는 Plan D 의 LLM ctx.city 로 덮어씌워진 값. embedding 모드는 아래 registry 블록에서
      // 다시 'dom-N' 으로 덮어씀. 따라서 domain 변수는 registry 블록 이후에 capture (line 4154 참조).
      const ctx = chunkContexts[cIdx]; // SpatialContext | null (llm 모드 아니면 null)

      // 1) DomainRegistry 에 등록 — city 영역 중심 획득.
      //    LLM 모드 또는 embedding 모드에서 실행 (keyword 모드는 기존 경로 유지, registry 무관).
      let domainCenter: [number, number] | undefined;
      let domainSpread = 0.05;
      if (domainMode === 'embedding') {
        // 2026-04-25 · embedding 모드 — LLM 없이 cosine threshold + spawn 만으로.
        //   user 비전 (domain-registry.ts docstring): 도메인 수 fixed 아님, 데이터 누적
        //   하며 spawn/merge. 'general' fallback 자체가 발생 불가 (모든 shard 가 어딘가 attach).
        try {
          const emb = await embed(chunk.text.slice(0, 600));
          const result = this.domainRegistry.assign(emb);  // suggestedName 없이 cosine 만
          chunk.domain = result.domainId;  // chunk.domain 을 'dom-N' 으로 덮어씀 (keyword inferDomain 결과 폐기)
          domainCenter = this.domainRegistry.getSpatialCenter(result.domainId);
          domainSpread = this.domainRegistry.getSpatialSpread(result.domainId);
          (chunk as unknown as { _domainId?: string })._domainId = result.domainId;
        } catch {
          // embed 또는 assign 실패 → keyword inferDomain 결과 그대로 (chunk.domain 변경 없음)
        }
      } else if (ctx && domainMode !== 'keyword') {
        try {
          const emb = await embed(chunk.text.slice(0, 600));
          const result = this.domainRegistry.assign(emb, ctx.city);
          domainCenter = this.domainRegistry.getSpatialCenter(result.domainId);
          domainSpread = this.domainRegistry.getSpatialSpread(result.domainId);
          // attachSpatial 은 좌표 결정 후 호출 (뒤)
          (chunk as unknown as { _domainId?: string })._domainId = result.domainId;
        } catch {
          // registry 실패 → 기존 경로로 fallback
        }
      }

      // domain capture — embedding 모드에서 registry 가 chunk.domain 을 'dom-N' 으로 덮어쓴 후 정확.
      const domain = chunk.domain;

      // 2) 좌표 배치 — 모드별 분기.
      let x = 0.5, y = 0.5;
      if (this._bulkMode) {
        // 빠른 경로: 도메인 centroid + jitter (인제스트 후 rebuildSpatial이 주소 재산출)
        const domainNodes = existingNodes.filter((n) => n.domain === domain);
        if (domainNodes.length > 0) {
          x = domainNodes.reduce((s, n) => s + n.x, 0) / domainNodes.length + (Math.random() - 0.5) * 0.06;
          y = domainNodes.reduce((s, n) => s + n.y, 0) / domainNodes.length + (Math.random() - 0.5) * 0.06;
        } else if (domainCenter) {
          x = domainCenter[0] + (Math.random() - 0.5) * 0.06;
          y = domainCenter[1] + (Math.random() - 0.5) * 0.06;
        }
      } else if (ctx && domainMode !== 'keyword') {
        // Plan D: LLM 맥락 주도 배치 — 시 영역 → 구 방향 → cosine 근접.
        //   resolvedDistrictId 는 findOrAdmitDistrictUnit 전 단계라 null.
        //   (향후 개선: 같은 shard 내 동일 llmDistrict 청크 간 즉석 매핑 가능.)
        try {
          [x, y] = await placeBySpatialContext(
            chunk.text,
            ctx.city,
            ctx.district || null,
            null,
            domainCenter,
            domainSpread,
            existingNodes,
            this.embeddingIndex.getVectors()
          );
        } catch {
          // fallback: 도메인 centroid 근처
          const domainNodes = existingNodes.filter((n) => n.domain === domain);
          if (domainNodes.length > 0) {
            x = domainNodes.reduce((s, n) => s + n.x, 0) / domainNodes.length + (Math.random() - 0.5) * 0.06;
            y = domainNodes.reduce((s, n) => s + n.y, 0) / domainNodes.length + (Math.random() - 0.5) * 0.06;
          } else if (domainCenter) {
            x = domainCenter[0] + (Math.random() - 0.5) * 0.06;
            y = domainCenter[1] + (Math.random() - 0.5) * 0.06;
          }
        }
      } else {
        // keyword 모드 — 기존 경로 유지.
        try {
          [x, y] = await placeByEmbedding(
            chunk.text,
            domain,
            existingNodes,
            this.embeddingIndex.getVectors()
          );
        } catch {
          const domainNodes = existingNodes.filter((n) => n.domain === domain);
          if (domainNodes.length > 0) {
            x = domainNodes.reduce((s, n) => s + n.x, 0) / domainNodes.length + (Math.random() - 0.5) * 0.06;
            y = domainNodes.reduce((s, n) => s + n.y, 0) / domainNodes.length + (Math.random() - 0.5) * 0.06;
          }
        }
      }

      // 3) DomainRegistry 좌표 누적 — 도메인 영역이 점차 실제 분포로 조정되도록.
      const domainIdOnChunk = (chunk as unknown as { _domainId?: string })._domainId;
      if (domainIdOnChunk) {
        const cx = +Math.max(0.02, Math.min(0.98, x));
        const cy = +Math.max(0.02, Math.min(0.98, y));
        this.domainRegistry.attachSpatial(domainIdOnChunk, cx, cy);
      }

      const node: GraphNode = {
        id: nodeId,
        label,
        domain,
        x: +Math.max(0.02, Math.min(0.98, x)).toFixed(3),
        y: +Math.max(0.02, Math.min(0.98, y)).toFixed(3),
        narrative: chunk.text,
        sourceShardId: shardId,
        chunkIndex: chunk.index,
        createdAt: Date.now(),
        lastReferencedAt: Date.now(),
      };

      this.store.addNode(node);
      chunkNodeIds.push(nodeId);
      existingNodes.push(node); // 다음 청크의 좌표 배치에 반영
    }

    // 4. 엣지 생성
    //    (a) 같은 shard 내 연속 청크 — 순차 연결
    for (let i = 0; i < chunkNodeIds.length - 1; i++) {
      this.store.addEdge({ source: chunkNodeIds[i], target: chunkNodeIds[i + 1], weight: 1.0 });
    }
    //    (b) 크로스 shard 엣지 — bulkMode에선 skip (O(n²) 병목)
    //        bulk 인제스트 후 별도 배치 패스로 수행 권장 (TODO).
    //        단일 store_memory 호출에선 기존처럼 실행.
    if (!this._bulkMode) {
      const newNodeSet = new Set(chunkNodeIds);
      for (const newId of chunkNodeIds) {
        const newNode = this.store.getNode(newId);
        if (!newNode) continue;
        const newLabel = newNode.label.toLowerCase();
        // 기존 노드 중 라벨이 겹치는 것과 연결
        for (const existing of existingNodes) {
          if (newNodeSet.has(existing.id)) continue;
          const existLabel = existing.label.toLowerCase();
          // 공통 단어 3자 이상이 겹치면 엣지
          const newWords = newLabel.split(/\s+/).filter(w => w.length >= 3);
          const existWords = new Set(existLabel.split(/\s+/).filter(w => w.length >= 3));
          const overlap = newWords.filter(w => existWords.has(w)).length;
          if (overlap >= 1) {
            this.store.addEdge({ source: newId, target: existing.id, weight: 0.5 });
          }
        }
      }
    }

    // 5. 도메인 자동 등록 — chunk 마다 (자연스레 다양한 domain 가능).
    const domains = this.store.getDomains();
    for (const chunk of chunks) {
      if (!domains[chunk.domain]) {
        const PALETTE = ['#bad4ba', '#bac4d4', '#d4caba', '#d4baba', '#d4d0ba'];
        const usedColors = new Set(Object.values(domains).map((d) => d.color));
        const color = PALETTE.find((c) => !usedColors.has(c)) ?? PALETTE[0];
        this.store.setDomain(chunk.domain, { label: chunk.domain, color });
      }
    }

    // 6. Scene 생성 (먼지 분해 → scene, 노드는 공간 인프라일 뿐)
    const anchorClusterIds = this.findOrCreateShardCluster(content, query, shardId);

    // 7. Shard 저장
    //    bulk mode에선 parentShardIds 를 비움 — 서로 무관한 과거 세션들을
    //    "최근 3개 recent" 체인으로 엮으면 dagDescendants가 부풀고 대부분의
    //    shard가 오탐적으로 consolidated=true 처리되어 highResShards가 0이 됨.
    //    실시간 대화용 parent-chain semantics는 bulk 이력 이식엔 부적합.
    const shard: Shard = {
      id: shardId,
      content,
      anchorNodeIds: chunkNodeIds,
      anchorClusterIds,
      query,
      parentShardIds: this._bulkMode ? [] : recent.map((s) => s.id),
      createdAt: Date.now(),
    };
    this.store.addShard(shard);

    // 7.5 DistrictRegistry 훅 (2026-04-18 Phase I · Plan D 2026-04-19) — 저장 시점 능동 배정.
    //      mode='off' 면 no-op. 그 외엔 시(domain) 안 구(DistrictUnit) 결정 후
    //      anchor 노드들의 address.districtId 를 일괄 갱신.
    //   Plan D 확장: LLM 이 준 district/character 힌트를 전달 → 같은 district 이름
    //      반복 시 동일 DistrictUnit 으로 흡수되고, 신규 개설 시 character 가 자연어.
    if (this.districtMode !== 'off') {
      const anchorNodes: GraphNode[] = [];
      for (const nid of chunkNodeIds) {
        const n = this.store.getNode(nid);
        if (n) anchorNodes.push(n);
      }
      // LLM 힌트 = shard 내 가장 많이 나온 district 이름 + 해당 character.
      //   keyword 모드 / null context 면 undefined (기존 경로).
      let llmHint: { district?: string; character?: string } | undefined;
      const districtFreq = new Map<string, { count: number; character: string }>();
      for (const c of chunkContexts) {
        if (!c || !c.district || c.district === 'general') continue;
        const cur = districtFreq.get(c.district);
        if (cur) cur.count++;
        else districtFreq.set(c.district, { count: 1, character: c.character });
      }
      if (districtFreq.size > 0) {
        const top = [...districtFreq.entries()].sort((a, b) => b[1].count - a[1].count)[0];
        llmHint = { district: top[0], character: top[1].character };
      }
      // 2026-04-25 · multi-membership — entity/slot 모드에서 여러 district id 반환.
      const districtIds = this.findOrAdmitDistrictUnits(shard, anchorNodes, llmHint);
      if (districtIds.length > 0) {
        const primary = districtIds[0];
        for (const n of anchorNodes) {
          const addr = n.address ?? { domain: n.domain };
          this.store.updateNodeAddress(n.id, {
            ...addr,
            districtId: primary,
            districtIds: districtIds.slice(),  // 복사
          });
        }
      }
    }

    // scene에 shard 연결
    for (const sceneId of anchorClusterIds) {
      this.store.linkShardToCluster(shardId, sceneId);
    }

    // scene에 공간 노드 기록 (하부 인프라, 추론에는 안 쓰임)
    for (const sceneId of anchorClusterIds) {
      const scene = this.store.getShardCluster(sceneId);
      if (scene) {
        scene.spatialNodeIds.push(...chunkNodeIds);
        scene.updatedAt = Date.now();
        this.store.addShardCluster(scene);
      }
    }

    // 8. BM25 인덱스 갱신 (동기 — 즉시 검색 가능)
    this.rebuildIndexSync();

    // 9. Embedding + 공간 구조 비동기 갱신 (debounce)
    //    새 노드의 embedding, 주소, street 배정.
    this.scheduleRebuild();

    // 10. P2 (2026-04-18): anomaly cache invalidation — 신규 shard 가 24h window 에 진입.
    this.invalidateAnomalyCache();

    return { shard, chunkNodeIds };
  }

  /**
   * Cross-shard 엣지를 효율적으로 배치 구축.
   *
   * Bulk ingest 중엔 세션마다 O(new_chunks × all_existing_nodes) 가 누적돼 O(n²).
   * 이 메서드는 **전체 노드에 대해 인버티드 인덱스 기반 단일 패스**로 동일한 결과 생성:
   *   1. word → nodeIds Map 구축 (O(total_words))
   *   2. 각 word 그룹 내 쌍쌍 조합 → cross-shard 엣지 (source/target 다른 shard 출처일 때만)
   *   3. 중복 제거 후 addEdge
   *
   * 결과 엣지 집합은 기존 naive 알고리즘과 동일. 시간만 대폭 단축.
   * Bulk 인제스트 직후 한 번 호출하면 됨.
   */
  buildCrossShardEdges(): { edgesAdded: number; elapsedMs: number } {
    const t0 = Date.now();
    const nodes = this.store.getNodes();
    // 튜닝 가능 threshold (환경변수로 실험):
    //   DOSI_CROSS_EDGE_WORD_LEN       : 단어 최소 길이 (default 3)
    //   DOSI_CROSS_EDGE_MIN_BUCKET     : 한 word 버킷에 최소 몇 개 노드가 있어야 엣지 생성 (default 2)
    //   DOSI_CROSS_EDGE_SHARD_CAP_RATIO: shard-DF ceiling — 단어가 전체 shard 중 > ratio 에 퍼져있으면 filler drop (default 0.20)
    //   DOSI_CROSS_EDGE_MIN_SHARED     : 두 노드가 공유해야 하는 생존-단어 수 (default 2) — 우연한 한 단어 겹침만으론 엣지 생성 안 함
    //
    // 2026-04-20 (P2-S2 · S6): shard-DF 기반 filler cap + min_shared 도입.
    //   기존 node-DF cap(0.5%) 은 N 에 따라 topic 단어까지 잘라 scale robust 하지 않았다.
    //   (N=5462에선 잘 작동했으나 N=1239 에선 "music"/"coffee" 같은 토픽 단어 drop)
    //   shard-DF ≥ 20% → "many shards 에 퍼진 단어" 만 정확히 filler 로 판정.
    //   실측: "some"=83% / "help"=56% drop, "music"=12% / "app"=17% 유지.
    const MIN_WORD_LEN = parseInt(process.env.DOSI_CROSS_EDGE_WORD_LEN ?? '3', 10);
    const MIN_BUCKET = parseInt(process.env.DOSI_CROSS_EDGE_MIN_BUCKET ?? '2', 10);
    const SHARD_CAP_RATIO = parseFloat(process.env.DOSI_CROSS_EDGE_SHARD_CAP_RATIO ?? '0.20');
    const MIN_SHARED = parseInt(process.env.DOSI_CROSS_EDGE_MIN_SHARED ?? '2', 10);

    // word → set of node ids (라벨 단어 인버티드 인덱스)
    const wordIndex = new Map<string, Set<string>>();
    for (const node of nodes) {
      const words = node.label.toLowerCase().split(/\s+/);
      for (const w of words) {
        if (w.length < MIN_WORD_LEN) continue;
        let bucket = wordIndex.get(w);
        if (!bucket) { bucket = new Set(); wordIndex.set(w, bucket); }
        bucket.add(node.id);
      }
    }
    // node id → source shard id (cross-shard 여부 판정용)
    const nodeShard = new Map<string, string | undefined>();
    for (const n of nodes) nodeShard.set(n.id, n.sourceShardId);

    // 전체 shard 수 (shard-DF cap 기준)
    const allShardIds = new Set<string>();
    for (const sid of nodeShard.values()) {
      if (sid) allShardIds.add(sid);
    }
    const SHARD_CAP = SHARD_CAP_RATIO > 0
      ? Math.max(2, Math.ceil(allShardIds.size * SHARD_CAP_RATIO))
      : Number.POSITIVE_INFINITY;

    // shard-DF cap — 한 단어가 퍼진 shard 수가 cap 이상이면 filler drop
    // + min_bucket floor — bucket 에 최소 노드 수 이하도 drop
    const survivedWords = new Set<string>();
    for (const [w, bucket] of wordIndex) {
      if (bucket.size < MIN_BUCKET) continue;
      // bucket 의 distinct shard 수
      const shardSet = new Set<string>();
      for (const nid of bucket) {
        const sid = nodeShard.get(nid);
        if (sid) shardSet.add(sid);
      }
      if (shardSet.size >= SHARD_CAP) continue; // filler
      survivedWords.add(w);
    }

    // 각 노드별 "생존 단어 집합" 사전 계산 — min_shared 교집합 계산용
    // (bucket 에서 역으로 node→words 만듦, O(total_cap_pairs))
    const nodeSurvivedWords = new Map<string, Set<string>>();
    if (MIN_SHARED > 1) {
      for (const w of survivedWords) {
        const bucket = wordIndex.get(w);
        if (!bucket) continue;
        for (const nid of bucket) {
          let s = nodeSurvivedWords.get(nid);
          if (!s) { s = new Set(); nodeSurvivedWords.set(nid, s); }
          s.add(w);
        }
      }
    }

    // 기존 엣지 집합 (중복 방지)
    const existingEdgeKeys = new Set<string>();
    for (const e of this.store.getEdges()) {
      existingEdgeKeys.add(`${e.source}|${e.target}`);
      existingEdgeKeys.add(`${e.target}|${e.source}`);
    }

    let edgesAdded = 0;
    let droppedByCap = 0;
    let droppedBySharedTotal = 0;
    // 각 word 버킷 내 쌍쌍 — cross-shard 쌍만 엣지
    for (const w of survivedWords) {
      const bucket = wordIndex.get(w)!;
      const arr = Array.from(bucket);
      for (let i = 0; i < arr.length; i++) {
        const aId = arr[i];
        const aShard = nodeShard.get(aId);
        const aWords = MIN_SHARED > 1 ? nodeSurvivedWords.get(aId) : null;
        for (let j = i + 1; j < arr.length; j++) {
          const bId = arr[j];
          const bShard = nodeShard.get(bId);
          // 같은 shard 내 노드끼리는 이미 순차 엣지로 연결됨 — skip
          if (aShard && bShard && aShard === bShard) continue;
          const key = `${aId}|${bId}`;
          if (existingEdgeKeys.has(key)) continue;

          // min_shared 교집합 조건 + shared count 기반 weight 계산
          //   A(linear raw) 공식 채택 — P2-S2b 실증:
          //     w = min(1.0, 0.3 + 0.15 * (shared - MIN_SHARED))
          //   shared=2 → 0.30, 3 → 0.45, 4 → 0.60, 5 → 0.75, 6 → 0.90, 7+ → 1.00
          //   within-shard(=1.0) 가 대개 지배적이되, 강한 cross bridge 는 경쟁 가능.
          let weight = 0.5;
          if (MIN_SHARED > 1 && aWords) {
            const bWords = nodeSurvivedWords.get(bId);
            if (!bWords) { droppedBySharedTotal++; continue; }
            let shared = 0;
            for (const ww of aWords) {
              if (bWords.has(ww)) shared++;
            }
            if (shared < MIN_SHARED) { droppedBySharedTotal++; continue; }
            weight = Math.min(1.0, 0.3 + 0.15 * (shared - MIN_SHARED));
          }

          this.store.addEdge({ source: aId, target: bId, weight });
          existingEdgeKeys.add(key);
          existingEdgeKeys.add(`${bId}|${aId}`);
          edgesAdded++;
        }
      }
    }
    // filler bucket 몇 개 drop 됐는지 (진단용) — shard-DF cap 기준 재계산
    for (const [, bucket] of wordIndex) {
      if (bucket.size < MIN_BUCKET) continue;
      const shardSet = new Set<string>();
      for (const nid of bucket) {
        const sid = nodeShard.get(nid);
        if (sid) shardSet.add(sid);
      }
      if (shardSet.size >= SHARD_CAP) droppedByCap++;
    }
    if (droppedByCap > 0 || droppedBySharedTotal > 0) {
      console.error(`[buildCrossShardEdges] dropped buckets (shard-DF≥${SHARD_CAP}/${allShardIds.size}): ${droppedByCap} · pairs dropped (shared<${MIN_SHARED}): ${droppedBySharedTotal}`);
    }
    return { edgesAdded, elapsedMs: Date.now() - t0 };
  }

  /** 노드 추가 — 새로운 개념/파일을 그래프에 배치. BM25만 즉시 반영, embedding은 rebuildIndex() 호출 시 반영. */
  addNode(
    label: string,
    domain: string,
    narrative?: string,
    nearNodeId?: string,
    skipIndex = false
  ): GraphNode {
    const id = `n-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const nodes = this.store.getNodes();

    // 위치 결정: 근접 노드 지정 시 그 근처, 아니면 같은 도메인 centroid 근처
    let x = 0.5,
      y = 0.5;
    if (nearNodeId) {
      const nearNode = nodes.find((n) => n.id === nearNodeId);
      if (nearNode) {
        x = nearNode.x + (Math.random() - 0.5) * 0.08;
        y = nearNode.y + (Math.random() - 0.5) * 0.08;
      }
    } else {
      const domainNodes = nodes.filter((n) => n.domain === domain);
      if (domainNodes.length > 0) {
        const cx =
          domainNodes.reduce((s, n) => s + n.x, 0) / domainNodes.length;
        const cy =
          domainNodes.reduce((s, n) => s + n.y, 0) / domainNodes.length;
        x = cx + (Math.random() - 0.5) * 0.1;
        y = cy + (Math.random() - 0.5) * 0.1;
      }
    }

    // 좌표 클램프 [0, 1]
    x = Math.max(0.02, Math.min(0.98, x));
    y = Math.max(0.02, Math.min(0.98, y));

    const node: GraphNode = {
      id,
      label,
      domain,
      x: +x.toFixed(3),
      y: +y.toFixed(3),
      narrative,
      createdAt: Date.now(),
      lastReferencedAt: Date.now(),
    };

    this.store.addNode(node);
    // batch=true이면 인덱스 재구축 건너뜀 (인제스트 후 rebuildIndex() 명시 호출)
    if (!skipIndex) {
      this.rebuildIndexSync();
    }
    return node;
  }

  /** 그래프 구조 조회 */
  queryGraph(options?: {
    domain?: string;
    search?: string;
    limit?: number;
  }): {
    nodes: GraphNode[];
    edges: GraphEdge[];
    domains: Record<string, { label: string; color: string }>;
    stats: { nodeCount: number; edgeCount: number; domainCount: number; shardCount: number };
  } {
    let nodes = this.store.getNodes();
    const edges = this.store.getEdges();
    const domains = this.store.getDomains();

    if (options?.domain) {
      nodes = nodes.filter((n) => n.domain === options.domain);
    }
    if (options?.search) {
      const hits = this.bm25.search(options.search, options?.limit ?? 30);
      const hitIds = new Set(hits.map((h) => h.nodeId));
      nodes = nodes.filter((n) => hitIds.has(n.id));
    }
    if (options?.limit) {
      nodes = nodes.slice(0, options.limit);
    }

    return {
      nodes,
      edges,
      domains,
      stats: {
        nodeCount: this.store.getNodes().length,
        edgeCount: edges.length,
        domainCount: Object.keys(domains).length,
        shardCount: this.store.getShards().length,
      },
    };
  }
}
