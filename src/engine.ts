/**
 * Drift 공간 기억 엔진 — 경험을 도시처럼 배치하고 유영하며 맥락을 해상한다.
 *
 * 파이프라인:
 *   쿼리 → BM25 매칭 → 공간 근접 확산 → domain_mix 계산 → scene prompt 생성
 *
 * 브라우저 종속 없음. 순수 계산.
 */

import type {
  GraphNode,
  GraphEdge,
  Shard,
  ResolvedContext,
  Domain,
} from './types.js';
import { JsonStore } from './storage.js';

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
 * 공간 근접 확산 — 매칭된 노드 주변의 노드도 낮은 가중으로 추가.
 * spreading activation 단순 버전.
 */
function spatialSpread(
  anchors: Array<{ nodeId: string; score: number }>,
  allNodes: GraphNode[],
  edges: GraphEdge[],
  radius = 0.15,
  decayFactor = 0.4
): Array<{ nodeId: string; score: number }> {
  const scoreMap = new Map<string, number>();
  for (const a of anchors) scoreMap.set(a.nodeId, a.score);

  const nodeMap = new Map(allNodes.map((n) => [n.id, n]));

  // 1) 거리 기반 전파
  for (const anchor of anchors) {
    const anchorNode = nodeMap.get(anchor.nodeId);
    if (!anchorNode) continue;
    for (const n of allNodes) {
      if (scoreMap.has(n.id)) continue;
      const dist = euclidean(
        [anchorNode.x, anchorNode.y],
        [n.x, n.y]
      );
      if (dist < radius) {
        const spreadScore = anchor.score * decayFactor * (1 - dist / radius);
        const existing = scoreMap.get(n.id) ?? 0;
        scoreMap.set(n.id, Math.max(existing, spreadScore));
      }
    }
  }

  // 2) 엣지 기반 전파 (연결된 노드 boost)
  for (const anchor of anchors) {
    for (const edge of edges) {
      let neighbor: string | null = null;
      if (edge.source === anchor.nodeId) neighbor = edge.target;
      if (edge.target === anchor.nodeId) neighbor = edge.source;
      if (neighbor && !anchors.some((a) => a.nodeId === neighbor)) {
        const existing = scoreMap.get(neighbor) ?? 0;
        scoreMap.set(
          neighbor,
          Math.max(existing, anchor.score * decayFactor * 0.8)
        );
      }
    }
  }

  return [...scoreMap.entries()]
    .map(([nodeId, score]) => ({ nodeId, score }))
    .sort((a, b) => b.score - a.score);
}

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

export class SpatialMemoryEngine {
  private store: JsonStore;
  private bm25 = new BM25Index();

  constructor(store: JsonStore) {
    this.store = store;
    this.rebuildIndex();
  }

  /** BM25 인덱스 재구축 — 노드 추가/삭제 후 호출 */
  rebuildIndex(): void {
    this.bm25.build(this.store.getNodes());
  }

  /**
   * 핵심 도구 — 쿼리 기반 맥락 해상.
   *
   * 파이프라인:
   * 1. BM25로 관련 노드 매칭
   * 2. 공간 근접 확산 (주변 노드 자동 포함)
   * 3. domain mix 계산 (centroid → 도메인 중심 역거리)
   * 4. 관련 shard 탐색 (노드 겹침 + recency)
   * 5. scene prompt 생성
   */
  resolveContext(query: string, topK = 15): ResolvedContext {
    const nodes = this.store.getNodes();
    const edges = this.store.getEdges();
    const domains = this.store.getDomains();

    // 1. BM25 매칭
    const bm25Hits = this.bm25.search(query, topK);

    // 2. 공간 근접 확산
    const spread = spatialSpread(bm25Hits, nodes, edges);
    const topNodes = spread.slice(0, topK);

    // 노드 데이터 병합
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const matchedNodes: Array<GraphNode & { score: number }> = [];
    for (const hit of topNodes) {
      const node = nodeMap.get(hit.nodeId);
      if (node) {
        matchedNodes.push({ ...node, score: hit.score });
        // 참조 시각 갱신
        this.store.touchNode(node.id);
      }
    }

    // 3. centroid + domain mix
    let centroid: [number, number] | null = null;
    let domainMix: Record<string, number> = {};
    if (matchedNodes.length > 0) {
      let wx = 0,
        wy = 0,
        wsum = 0;
      for (const n of matchedNodes) {
        wx += n.score * n.x;
        wy += n.score * n.y;
        wsum += n.score;
      }
      centroid = [+(wx / wsum).toFixed(3), +(wy / wsum).toFixed(3)];
      const centers = computeDomainCenters(nodes);
      domainMix = computeDomainMix(centroid, centers);
    }

    // 4. shard 탐색
    const matchedNodeIds = new Set(matchedNodes.map((n) => n.id));
    const relevantShards = findRelevantShards(
      matchedNodeIds,
      this.store.getShards()
    );

    // 5. scene prompt
    const scenePrompt = buildScenePrompt(
      matchedNodes,
      domainMix,
      centroid,
      relevantShards,
      domains
    );

    return {
      matchedNodes,
      relevantShards,
      scenePrompt,
      domainMix,
      centroid,
    };
  }

  /** 기억 저장 — 대화 결과를 shard로 앵커링 */
  storeMemory(
    content: string,
    query: string,
    anchorNodeIds?: string[]
  ): Shard {
    // 앵커 노드가 없으면 쿼리 기반으로 자동 매칭
    let anchors = anchorNodeIds ?? [];
    if (anchors.length === 0) {
      const hits = this.bm25.search(query, 5, 0.1);
      anchors = hits.map((h) => h.nodeId);
    }

    // 최근 shard를 부모로 연결 (DAG)
    const recent = this.store.getRecentShards(3);
    const parentShardIds = recent.map((s) => s.id);

    const shard: Shard = {
      id: `shard-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      content,
      anchorNodeIds: anchors,
      query,
      parentShardIds,
      createdAt: Date.now(),
    };

    this.store.addShard(shard);
    return shard;
  }

  /** 노드 추가 — 새로운 개념/파일을 그래프에 배치 */
  addNode(
    label: string,
    domain: string,
    narrative?: string,
    nearNodeId?: string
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
    this.rebuildIndex();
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
