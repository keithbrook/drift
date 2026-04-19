/**
 * Placement — embedding 유사도 기반 좌표 배치 + 동(Dong) 클러스터링.
 *
 * 새 청크가 들어오면:
 *   1. embedding 벡터 계산
 *   2. 기존 노드와 cosine similarity → 가장 유사한 노드 근처 배치
 *   3. 동(Dong) = embedding 클러스터 자동 결정
 */

import type { GraphNode } from './types.js';
import { embed, cosineSimilarity } from './embedding.js';

// ── 좌표 배치 ───────────────────────────────────

/**
 * 새 청크의 좌표를 결정.
 * - 기존 노드가 없으면 (0.5, 0.5) 근처 랜덤
 * - 기존 노드가 있으면 가장 유사한 노드 근처 배치
 * - 같은 도메인 노드 우선 고려
 */
export async function placeByEmbedding(
  chunkText: string,
  domain: string,
  existingNodes: GraphNode[],
  existingEmbeddings: Map<string, Float32Array>
): Promise<[number, number]> {
  if (existingNodes.length === 0) {
    return [0.5 + jitter(), 0.5 + jitter()];
  }

  const chunkVec = await embed(chunkText);

  // 기존 노드와 유사도 계산
  let bestSim = -1;
  let bestNode: GraphNode | null = null;

  for (const node of existingNodes) {
    const vec = existingEmbeddings.get(node.id);
    if (!vec) continue;
    const sim = cosineSimilarity(chunkVec, vec);
    // 같은 도메인이면 살짝 부스트
    const boosted = node.domain === domain ? sim * 1.1 : sim;
    if (boosted > bestSim) {
      bestSim = boosted;
      bestNode = node;
    }
  }

  if (bestNode) {
    // 가장 유사한 노드 근처에 배치 (유사도에 비례해서 가까이)
    const proximity = Math.min(bestSim, 1.0);
    const spread = 0.02 + (1 - proximity) * 0.08; // 유사할수록 가까이
    const x = clamp(bestNode.x + (Math.random() - 0.5) * spread);
    const y = clamp(bestNode.y + (Math.random() - 0.5) * spread);
    return [+x.toFixed(3), +y.toFixed(3)];
  }

  // 같은 도메인 노드의 centroid 근처
  const domainNodes = existingNodes.filter((n) => n.domain === domain);
  if (domainNodes.length > 0) {
    const cx = domainNodes.reduce((s, n) => s + n.x, 0) / domainNodes.length;
    const cy = domainNodes.reduce((s, n) => s + n.y, 0) / domainNodes.length;
    return [clamp(cx + jitter()), clamp(cy + jitter())];
  }

  return [0.5 + jitter(), 0.5 + jitter()];
}

// ── 동(Dong) 클러스터링 ─────────────────────────

/**
 * 전체 노드를 embedding 유사도 기반으로 클러스터링 → 동(Dong) 배정.
 *
 * 간단한 그리디 클러스터링:
 *   1. embedding 벡터가 있는 노드만 대상
 *   2. 첫 노드부터 시작, 유사도 > threshold이면 같은 동
 *   3. 아닌 새 동 생성
 *
 * 반환: nodeId → dongId 맵.
 */
export function clusterToDong(
  nodes: GraphNode[],
  embeddings: Map<string, Float32Array>,
  threshold = 0.45
): Map<string, string> {
  const dongMap = new Map<string, string>();
  const clusters: Array<{ centroid: Float32Array; members: string[]; id: string }> = [];

  // 도메인별로 클러스터링 (같은 구 내에서만 동 생성)
  const byDomain = new Map<string, GraphNode[]>();
  for (const n of nodes) {
    if (!byDomain.has(n.domain)) byDomain.set(n.domain, []);
    byDomain.get(n.domain)!.push(n);
  }

  let dongCounter = 0;
  for (const [domain, domainNodes] of byDomain) {
    const domainClusters: typeof clusters = [];

    for (const node of domainNodes) {
      const vec = embeddings.get(node.id);
      if (!vec) {
        dongMap.set(node.id, 'none');
        continue;
      }

      // 기존 클러스터와 비교
      let bestCluster: (typeof domainClusters)[0] | null = null;
      let bestSim = -1;
      for (const c of domainClusters) {
        const sim = cosineSimilarity(vec, c.centroid);
        if (sim > bestSim) {
          bestSim = sim;
          bestCluster = c;
        }
      }

      if (bestCluster && bestSim >= threshold) {
        // 기존 클러스터에 추가
        bestCluster.members.push(node.id);
        // centroid 업데이트 (이동 평균)
        const n = bestCluster.members.length;
        for (let i = 0; i < bestCluster.centroid.length; i++) {
          bestCluster.centroid[i] = bestCluster.centroid[i] * ((n - 1) / n) + vec[i] / n;
        }
        dongMap.set(node.id, bestCluster.id);
      } else {
        // 새 클러스터 생성
        const dongId = `${domain}-dong-${++dongCounter}`;
        domainClusters.push({
          centroid: new Float32Array(vec),
          members: [node.id],
          id: dongId,
        });
        dongMap.set(node.id, dongId);
      }
    }
  }

  return dongMap;
}

// ── Helpers ─────────────────────────────────────

function jitter(): number {
  return (Math.random() - 0.5) * 0.06;
}

function clamp(v: number, min = 0.02, max = 0.98): number {
  return +Math.max(min, Math.min(max, v)).toFixed(3);
}
