/**
 * Street Discovery — LPA(Label Propagation Algorithm) 기반 유기적 경로 발견.
 *
 * 원본: agent-os/src/lib/street.ts (Q56-a2) 이식.
 *
 * 길(street)은 엣지 + 공동활성으로 발견되는 유기적 커뮤니티.
 * 같은 길에 있으면 강하게 연결 — "자전거" ↔ "치앙마이 라이딩"이
 * 도메인(건강/여행)을 넘어 같은 맥락으로 묶임.
 *
 * 감쇠:
 *   같은 substreet   → 0.85
 *   같은 street      → 0.55
 *   다른 street 1-hop → 0.35
 *   다른 street 2-hop → 0.20
 *   미연결           → 0.10
 */

import type { GraphNode, GraphEdge, StreetMembership } from './types.js';

const MAX_ITERATIONS = 20;
const SUBSTREET_THRESHOLD = 8; // 이 이상이면 재분할

// ── 가중 인접 리스트 ────────────────────────────

type WeightedAdj = Map<string, Map<string, number>>;

function buildWeightedAdj(
  nodes: ReadonlyArray<GraphNode>,
  edges: ReadonlyArray<GraphEdge>
): WeightedAdj {
  const adj: WeightedAdj = new Map();
  for (const n of nodes) adj.set(n.id, new Map());
  for (const e of edges) {
    const w = e.weight ?? 1.0;
    const ea = adj.get(e.source);
    const eb = adj.get(e.target);
    if (ea) ea.set(e.target, (ea.get(e.target) ?? 0) + w);
    if (eb) eb.set(e.source, (eb.get(e.source) ?? 0) + w);
  }
  return adj;
}

// ── LPA 본체 ────────────────────────────────────

/**
 * Label Propagation — 결정론적 (id 오름차순, 동률 시 사전순 라벨).
 */
function labelPropagate(
  nodes: ReadonlyArray<GraphNode>,
  adj: WeightedAdj
): Map<string, string> {
  const labels = new Map<string, string>();
  for (const n of nodes) labels.set(n.id, n.id);

  const sortedIds = [...nodes].map((n) => n.id).sort();

  for (let iter = 0; iter < MAX_ITERATIONS; iter++) {
    let changed = 0;
    for (const id of sortedIds) {
      const neighbors = adj.get(id);
      if (!neighbors || neighbors.size === 0) continue;

      // 이웃별 라벨 투표 (가중)
      const vote = new Map<string, number>();
      for (const [nb, w] of neighbors.entries()) {
        const lbl = labels.get(nb);
        if (lbl === undefined) continue;
        vote.set(lbl, (vote.get(lbl) ?? 0) + w);
      }
      if (vote.size === 0) continue;

      // 최빈 라벨, 동률 시 사전순
      let bestLabel = '';
      let bestWeight = -1;
      for (const lbl of [...vote.keys()].sort()) {
        const w = vote.get(lbl)!;
        if (w > bestWeight) {
          bestWeight = w;
          bestLabel = lbl;
        }
      }

      if (bestLabel && bestLabel !== labels.get(id)) {
        labels.set(id, bestLabel);
        changed++;
      }
    }
    if (changed === 0) break;
  }
  return labels;
}

// ── Public API ──────────────────────────────────

/**
 * 전체 그래프에 대해 스트리트 발견.
 * 반환: nodeId → StreetMembership 맵.
 */
export function discoverStreets(
  nodes: ReadonlyArray<GraphNode>,
  edges: ReadonlyArray<GraphEdge>
): Map<string, StreetMembership> {
  if (nodes.length === 0) return new Map();

  const adj = buildWeightedAdj(nodes, edges);
  const labels = labelPropagate(nodes, adj);

  // 길별 노드 묶기
  const byStreet = new Map<string, string[]>();
  for (const [id, lbl] of labels.entries()) {
    if (!byStreet.has(lbl)) byStreet.set(lbl, []);
    byStreet.get(lbl)!.push(id);
  }
  for (const members of byStreet.values()) members.sort();

  // 큰 길 재분할 → substreet
  const subLabels = new Map<string, string>();
  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  for (const [street, members] of byStreet.entries()) {
    if (members.length <= SUBSTREET_THRESHOLD) {
      for (const id of members) subLabels.set(id, street);
      continue;
    }
    // subgraph LPA (엣지만, 구조적 커뮤니티)
    const memberSet = new Set(members);
    const subAdj: WeightedAdj = new Map();
    for (const id of members) subAdj.set(id, new Map());
    for (const e of edges) {
      if (memberSet.has(e.source) && memberSet.has(e.target)) {
        subAdj.get(e.source)!.set(e.target, 1.0);
        subAdj.get(e.target)!.set(e.source, 1.0);
      }
    }
    const subMembers = members.map((id) => nodeById.get(id)!).filter(Boolean);
    const sub = labelPropagate(subMembers, subAdj);
    for (const id of members) {
      subLabels.set(id, `${street}/${sub.get(id) ?? id}`);
    }
  }

  // StreetMembership 생성
  const out = new Map<string, StreetMembership>();
  for (const [street, members] of byStreet.entries()) {
    members.forEach((id, i) => {
      const neighborsOnStreet = members.filter((m) => m !== id).slice(0, 3);
      out.set(id, {
        street,
        substreet: subLabels.get(id) ?? street,
        position: i + 1,
        neighbors: neighborsOnStreet,
      });
    });
  }

  return out;
}

// ── 스트리트 감쇠 ───────────────────────────────

/** 단순 인접 리스트 (감쇠 hop 계산용). */
export function buildAdjSet(edges: ReadonlyArray<GraphEdge>): Map<string, Set<string>> {
  const adj = new Map<string, Set<string>>();
  for (const e of edges) {
    if (!adj.has(e.source)) adj.set(e.source, new Set());
    if (!adj.has(e.target)) adj.set(e.target, new Set());
    adj.get(e.source)!.add(e.target);
    adj.get(e.target)!.add(e.source);
  }
  return adj;
}

/**
 * 스트리트 기반 감쇠.
 *   같은 substreet   → 0.85
 *   같은 street      → 0.55
 *   다른 street 1-hop → 0.35
 *   다른 street 2-hop → 0.20
 *   미연결           → 0.10
 */
export function streetDecay(
  aId: string,
  bId: string,
  streets: Map<string, StreetMembership>,
  adj?: Map<string, Set<string>>
): number {
  const ma = streets.get(aId);
  const mb = streets.get(bId);
  if (!ma || !mb) return 0.10;
  if (ma.substreet === mb.substreet) return 0.85;
  if (ma.street === mb.street) return 0.55;
  if (!adj) return 0.25;
  const na = adj.get(aId);
  if (na?.has(bId)) return 0.35;
  if (na) {
    for (const n of na) {
      const nn = adj.get(n);
      if (nn?.has(bId)) return 0.20;
    }
  }
  return 0.10;
}
