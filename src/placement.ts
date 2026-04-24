/**
 * Placement — embedding 유사도 기반 좌표 배치 + 동(Dong) 클러스터링.
 *
 * 새 청크가 들어오면:
 *   1. embedding 벡터 계산
 *   2. 기존 노드와 cosine similarity → 가장 유사한 노드 근처 배치
 *   3. 동(Dong) = embedding 클러스터 자동 결정
 *
 * Plan D (2026-04-19): `placeBySpatialContext` 추가. LLM 이 준 city/district 로
 * 먼저 공간 영역 (시→구 sub-region) 을 좁히고, 그 안에서만 cosine-best neighbor
 * 근처에 배치. 기존 `placeByEmbedding` 은 keyword 모드 fallback 으로 유지.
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

/**
 * Plan D (2026-04-19) — LLM 맥락 주도 배치.
 *
 * User 의 구조 모델:
 *   "노드 배치가 시·구(영역) + 길이름(엣지) 을 이루도록. 배치만으로 맥락 연결이 읽혀야."
 *
 * 알고리즘:
 *   1. 시(city) 영역 anchor — `domainCenter`. 없으면 중앙.
 *   2. 구(district) sub-region 탐색 — 같은 domain + 같은 districtId 노드들의 centroid.
 *      없으면 city center 주변에서 district 이름 해시로 각도 편향 (새 district 는
 *      서로 다른 각도에 배치 → 자연 분산).
 *   3. sub-region 안에서 cosine-best neighbor 근처. sub-region spread 안으로 clamp.
 *
 * 원칙 3 (공간=보너스) 존중: cosine 을 main signal 로 유지. 시·구는 그 search 를
 * 좁히는 공간 필터 — 완전히 cosine 만으로 할 때보다 "같은 맥락끼리" 응집시킴.
 */
export async function placeBySpatialContext(
  chunkText: string,
  city: string,
  llmDistrict: string | null,
  resolvedDistrictId: string | null,
  domainCenter: [number, number] | undefined,
  domainSpread: number,
  existingNodes: GraphNode[],
  existingEmbeddings: Map<string, Float32Array>
): Promise<[number, number]> {
  // Anchor 없음 = 첫 node → domain center 또는 중앙.
  if (existingNodes.length === 0) {
    const c = domainCenter ?? [0.5, 0.5];
    return [clamp(c[0] + jitter()), clamp(c[1] + jitter())];
  }

  const cityCenter: [number, number] = domainCenter ?? [0.5, 0.5];
  const cityRadius = Math.max(0.04, domainSpread);

  // ── 2단계: 같은 시 + 같은 구 노드 sub-region 추출 ──
  //   · resolvedDistrictId 가 있으면 그 id 와 일치하는 node.address.districtId 로 필터.
  //   · 없으면 (신규 구) sameDistrict 는 빈 배열 → llmDistrict 이름 해시로 각도 편향.
  const sameCity = existingNodes.filter((n) => n.domain === city);
  const sameDistrict = resolvedDistrictId
    ? sameCity.filter((n) => n.address?.districtId === resolvedDistrictId)
    : [];

  // subCenter 와 subSpread 결정:
  //   · same-district 노드 있음 → 그 centroid + stdev
  //   · 없음 → cityCenter + district 이름 해시로 각도 편향 (새 구는 서로 다른 방향)
  let subCenter: [number, number];
  let subSpread: number;
  if (sameDistrict.length > 0) {
    subCenter = centroid(sameDistrict);
    subSpread = Math.max(0.025, 0.6 * stdevRadius(sameDistrict, subCenter));
  } else {
    const angle = llmDistrict ? hashAngle(llmDistrict) : Math.random() * Math.PI * 2;
    const r = 0.35 * cityRadius;
    subCenter = [
      clamp(cityCenter[0] + r * Math.cos(angle)),
      clamp(cityCenter[1] + r * Math.sin(angle)),
    ];
    subSpread = 0.03;
  }

  // ── 3단계: sub-region 안에서 cosine-best neighbor ──
  const chunkVec = await embed(chunkText).catch(() => null);
  if (!chunkVec) {
    return [clamp(subCenter[0] + randSigned(subSpread)), clamp(subCenter[1] + randSigned(subSpread))];
  }

  // 우선 same-district 안에서 탐색. 없으면 same-city. 그래도 없으면 전체.
  const searchPool =
    sameDistrict.length > 0 ? sameDistrict : sameCity.length > 0 ? sameCity : existingNodes;

  let best: GraphNode | null = null;
  let bestSim = -1;
  for (const n of searchPool) {
    const v = existingEmbeddings.get(n.id);
    if (!v) continue;
    const s = cosineSimilarity(chunkVec, v);
    if (s > bestSim) {
      bestSim = s;
      best = n;
    }
  }

  if (best) {
    // best 가 subCenter 에서 너무 멀리 (subSpread × 2.5 초과) 있으면
    // subCenter 근처에만 두고 best 는 무시 — 공간 응집 우선.
    const dx = best.x - subCenter[0];
    const dy = best.y - subCenter[1];
    const distToCenter = Math.sqrt(dx * dx + dy * dy);
    if (distToCenter <= subSpread * 2.5) {
      // best 근처, spread × 0.4 반경으로 perturb
      const px = best.x + randSigned(subSpread * 0.4);
      const py = best.y + randSigned(subSpread * 0.4);
      return [clamp(px), clamp(py)];
    }
  }

  return [clamp(subCenter[0] + randSigned(subSpread)), clamp(subCenter[1] + randSigned(subSpread))];
}

function centroid(nodes: GraphNode[]): [number, number] {
  let sx = 0, sy = 0;
  for (const n of nodes) { sx += n.x; sy += n.y; }
  return [sx / nodes.length, sy / nodes.length];
}

function stdevRadius(nodes: GraphNode[], center: [number, number]): number {
  if (nodes.length < 2) return 0.03;
  let sum = 0;
  for (const n of nodes) {
    const dx = n.x - center[0];
    const dy = n.y - center[1];
    sum += dx * dx + dy * dy;
  }
  return Math.sqrt(sum / nodes.length);
}

/** 문자열 → 안정적 [0, 2π) 각도 (djb2). district 이름이 같으면 같은 방향. */
function hashAngle(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) + h + s.charCodeAt(i)) & 0xffffffff;
  }
  return ((h >>> 0) % 10000) / 10000 * Math.PI * 2;
}

function randSigned(spread: number): number {
  return (Math.random() - 0.5) * spread * 2;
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
