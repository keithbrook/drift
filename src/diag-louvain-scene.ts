/**
 * Louvain Scene Gate (2026-04-20).
 *
 * 목적: P2 (scene retrieval 재설계) S0 gate check.
 *      현재 graph.json 위에 Louvain 을 돌려 community partition 을
 *      얻을 수 있는지 empirical 하게 확인. 1 덩이로 수렴하면 v2 자체가 죽음.
 *
 * Pass 조건 (하나라도 통과하면 S1~S4 착수):
 *   · largest community ≤ 30%
 *   · #communities ≥ 20
 *   · (선택) resolution γ 올려서 통과하면 γ 기록
 *
 * 시도:
 *   A. 전체 graph · γ=1.0
 *   B. weight>=1.0 edge 만 (pseudo-bridge 제거) · γ=1.0
 *   C. A 에서 γ=1.5, 2.0 sweep
 *   D. B 에서 γ=1.5 sweep
 *
 * 사용법:
 *   npx tsx src/diag-louvain-scene.ts \
 *     --persist /tmp/dosi-scale-1k-keyword-1776620934644-32
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Graph from 'graphology';
import louvain from 'graphology-communities-louvain';

interface GraphNode {
  id: string;
  label?: string;
  domain?: string;
  sourceShardId?: string;
}
interface GraphEdge {
  source: string;
  target: string;
  weight?: number;
}
interface GraphFile {
  nodes: GraphNode[];
  edges: GraphEdge[];
}
interface Shard {
  id: string;
  content?: string;
  query?: string;
}

function parseArgs(): { persist: string } {
  const get = (flag: string): string | undefined => {
    const i = process.argv.indexOf(flag);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const persist = get('--persist');
  if (!persist) throw new Error('--persist 필수');
  return { persist };
}

function buildGraph(gf: GraphFile, minWeight: number): Graph {
  const g = new Graph({ type: 'undirected', multi: false });
  const nodeSet = new Set(gf.nodes.map((n) => n.id));
  for (const n of gf.nodes) g.addNode(n.id);
  let added = 0;
  let skipped = 0;
  for (const e of gf.edges) {
    if (!nodeSet.has(e.source) || !nodeSet.has(e.target)) {
      skipped++;
      continue;
    }
    if (e.source === e.target) continue;
    const w = e.weight ?? 1.0;
    if (w < minWeight) continue;
    if (g.hasEdge(e.source, e.target)) {
      // 병합 (undirected, no multi): 누적
      const cur = g.getEdgeAttribute(e.source, e.target, 'weight') ?? 0;
      g.setEdgeAttribute(e.source, e.target, 'weight', cur + w);
    } else {
      g.addEdge(e.source, e.target, { weight: w });
      added++;
    }
  }
  console.log(`  graph: nodes=${g.order} edges=${g.size} (skipped=${skipped} pairs merged/dup)`);
  return g;
}

function runLouvain(g: Graph, resolution: number): Record<string, number> {
  // graphology-communities-louvain: returns Record<nodeId, community>
  // weighted + resolution 지원
  return louvain(g, { resolution, getEdgeWeight: 'weight' });
}

function distribution(
  partition: Record<string, number>
): { sizes: number[]; numCommunities: number; largestShare: number } {
  const sizes = new Map<number, number>();
  for (const c of Object.values(partition)) {
    sizes.set(c, (sizes.get(c) ?? 0) + 1);
  }
  const arr = Array.from(sizes.values()).sort((a, b) => b - a);
  const total = arr.reduce((a, b) => a + b, 0);
  return {
    sizes: arr,
    numCommunities: arr.length,
    largestShare: arr[0] / total,
  };
}

function fmt(d: { sizes: number[]; numCommunities: number; largestShare: number }): string {
  const top = d.sizes.slice(0, 10).join(',');
  const sum = d.sizes.reduce((a, b) => a + b, 0);
  let cum = 0;
  let k50 = 0,
    k80 = 0;
  for (let i = 0; i < d.sizes.length; i++) {
    cum += d.sizes[i];
    if (k50 === 0 && cum >= sum * 0.5) k50 = i + 1;
    if (k80 === 0 && cum >= sum * 0.8) k80 = i + 1;
  }
  return [
    `#communities=${d.numCommunities}`,
    `largest=${d.sizes[0]}(${(d.largestShare * 100).toFixed(1)}%)`,
    `top-10 sizes=[${top}]`,
    `top-${k50}/50% · top-${k80}/80%`,
  ].join(' · ');
}

function judge(
  d: { sizes: number[]; numCommunities: number; largestShare: number },
  label: string
): boolean {
  const pass = d.largestShare <= 0.3 && d.numCommunities >= 20;
  console.log(`  ${pass ? '✅' : '❌'} ${label}: ${fmt(d)}`);
  return pass;
}

function sampleTopCommunities(
  partition: Record<string, number>,
  nodes: GraphNode[],
  shards: Shard[],
  k = 3
): void {
  const nodeById = new Map(nodes.map((n) => [n.id, n] as const));
  const shardById = new Map(shards.map((s) => [s.id, s] as const));
  // per-community node lists
  const byCom = new Map<number, string[]>();
  for (const [nid, com] of Object.entries(partition)) {
    if (!byCom.has(com)) byCom.set(com, []);
    byCom.get(com)!.push(nid);
  }
  const sorted = Array.from(byCom.entries())
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, k);
  console.log('');
  console.log(`  ── top-${k} communities sample ────────────────────────────`);
  for (const [com, nids] of sorted) {
    console.log(`  · community ${com} · ${nids.length} nodes`);
    // sample 5 nodes
    const domains = new Map<string, number>();
    const shardContents: string[] = [];
    for (const nid of nids.slice(0, 20)) {
      const n = nodeById.get(nid);
      if (!n) continue;
      const d = n.domain ?? '(none)';
      domains.set(d, (domains.get(d) ?? 0) + 1);
      if (n.sourceShardId && shardContents.length < 3) {
        const sh = shardById.get(n.sourceShardId);
        if (sh) {
          const c = (sh.content ?? '').slice(0, 100).replace(/\s+/g, ' ');
          shardContents.push(c);
        }
      }
    }
    const topDom = Array.from(domains.entries()).sort((a, b) => b[1] - a[1]).slice(0, 3);
    console.log(`      domains(sample): ${topDom.map(([d, c]) => `${d}:${c}`).join(', ')}`);
    for (const c of shardContents) console.log(`      content: "${c}"`);
  }
}

function main(): void {
  const { persist } = parseArgs();
  console.log('═══ Louvain Scene Gate ═══');
  console.log(`  persist = ${persist}`);
  console.log('');
  const gf: GraphFile = JSON.parse(readFileSync(join(persist, 'graph.json'), 'utf-8'));
  const shards: Shard[] = JSON.parse(readFileSync(join(persist, 'shards.json'), 'utf-8'));
  console.log(`  input: nodes=${gf.nodes.length} edges=${gf.edges.length} shards=${shards.length}`);
  console.log('');

  const trials: Array<{ label: string; minWeight: number; resolution: number }> = [
    { label: 'A  · all edges · γ=1.0', minWeight: 0, resolution: 1.0 },
    { label: 'B  · weight≥1 · γ=1.0', minWeight: 1.0, resolution: 1.0 },
    { label: 'A2 · all edges · γ=1.5', minWeight: 0, resolution: 1.5 },
    { label: 'A3 · all edges · γ=2.0', minWeight: 0, resolution: 2.0 },
    { label: 'B2 · weight≥1 · γ=1.5', minWeight: 1.0, resolution: 1.5 },
    { label: 'B3 · weight≥1 · γ=2.0', minWeight: 1.0, resolution: 2.0 },
  ];

  const passResults: Array<{
    label: string;
    partition: Record<string, number>;
    dist: ReturnType<typeof distribution>;
  }> = [];

  for (const t of trials) {
    console.log(`── trial ${t.label} ──`);
    const g = buildGraph(gf, t.minWeight);
    if (g.size === 0) {
      console.log(`  ⚠️  0 edges — skip`);
      continue;
    }
    const start = Date.now();
    const partition = runLouvain(g, t.resolution);
    const ms = Date.now() - start;
    const dist = distribution(partition);
    const pass = judge(dist, `${t.label} (${ms}ms)`);
    if (pass) passResults.push({ label: t.label, partition, dist });
    console.log('');
  }

  console.log('╔═ verdict ══════════════════════════════════');
  if (passResults.length === 0) {
    console.log('║  ❌ no pass — Louvain 으로 분할 불가.');
    console.log('║  → P2 방향 재검토 필요:');
    console.log('║    · edge weight 재설계 (cooc IDF penalize)');
    console.log('║    · 다른 partition 알고리즘 (Leiden · Infomap)');
    console.log('║    · scene 포기하고 shard-centric 최적화만');
    console.log('╚════════════════════════════════════════════');
  } else {
    console.log(`║  ✅ ${passResults.length} trial(s) pass`);
    console.log('╚════════════════════════════════════════════');
    // 각 pass 의 sample 출력 — 어떤 게 '의미 묶음' 인지 사람이 판단
    for (const r of passResults) {
      console.log('');
      console.log(`══ ${r.label} ══`);
      console.log(`  ${fmt(r.dist)}`);
      const shardsPerCom = shards.length / r.dist.numCommunities;
      console.log(`  avg shards/community ≈ ${shardsPerCom.toFixed(1)} · nodes/community ≈ ${(gf.nodes.length / r.dist.numCommunities).toFixed(0)}`);
      // degenerate 판정 — shard 수와 community 수가 같으면 1:1 매핑, 의미 없음
      if (Math.abs(r.dist.numCommunities - shards.length) <= shards.length * 0.1) {
        console.log(`  ⚠️  shards=${shards.length} ≈ communities=${r.dist.numCommunities} — degenerate (shard ID 재명명). skip.`);
        continue;
      }
      sampleTopCommunities(r.partition, gf.nodes, shards, 5);
    }
  }
}

main();
