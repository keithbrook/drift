/**
 * Drift 공유 타입.
 */

export type Domain = string;

export interface GraphNode {
  id: string;
  label: string;
  domain: Domain;
  x: number; // 정규화 [0..1]
  y: number;
  narrative?: string;
  createdAt?: number;
  lastReferencedAt?: number;
}

export interface GraphEdge {
  source: string;
  target: string;
}

export interface Shard {
  id: string;
  content: string;
  /** 이 shard가 생성될 때 매칭/참조된 노드 id 목록 */
  anchorNodeIds: string[];
  /** shard 생성 시의 쿼리/명령 */
  query: string;
  /** 부모 shard id 목록 (DAG) */
  parentShardIds: string[];
  createdAt: number;
}

export interface MemoryGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  domains: Record<string, { label: string; color: string }>;
}

export interface ResolvedContext {
  /** 매칭된 노드 (score 순) */
  matchedNodes: Array<GraphNode & { score: number }>;
  /** 관련 과거 shard */
  relevantShards: Shard[];
  /** 생성된 scene prompt */
  scenePrompt: string;
  /** domain mix 분석 */
  domainMix: Record<string, number>;
  /** centroid 좌표 */
  centroid: [number, number] | null;
}
