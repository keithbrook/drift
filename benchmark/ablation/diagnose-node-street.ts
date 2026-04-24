#!/usr/bin/env tsx
/**
 * diagnose-node-street (2026-04-19) — L0 (node) · L3 (street) 층 상태 점검.
 *
 * spatial-health 가 L1-L6 을 훑고, 이 스크립트는 L0 (node 좌표·edge) · L3 (LPA)
 * 세부 진단. 목표: 주소체계 계층 재정렬 시 "노드/거리 가 구분·관리 되는가" 검증.
 *
 * 측정:
 *   N1. Node 수 · chunk 수 매칭
 *   N2. Node 좌표 분포 — 단일 점 몰림 vs 영역 분산
 *   N3. Node domain 분포 — chunk.domain 따라가나
 *   N4. Edge 구축 — cross-shard edge 수 · node degree 분포
 *   S1. LPA street 수 · 최대 컴포넌트 크기
 *   S2. Street 내부 vs 외부 edge 비율 (연결성)
 *   S3. 1 덩이 수렴 원인 가설 — adjacency 평균 degree · 평균 edge weight
 *
 * 사용:
 *   npx tsx benchmark/ablation/diagnose-node-street.ts --sample
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { JsonStore } from '../../src/storage.js';
import { SpatialMemoryEngine } from '../../src/engine.js';
import { createAlphaRetriever } from './retrieval-alpha.js';
import type { SessionRecord, QAQuestion } from './types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

interface LongMemEvalEntry {
  question_id: string;
  question_type: string;
  question: string;
  answer: unknown;
  haystack_session_ids: string[];
  haystack_sessions: Array<Array<{ role: string; content: string; has_answer?: boolean }>>;
  answer_session_ids: string[];
}

function parseLongMemEval(entries: LongMemEvalEntry[]) {
  const questions: QAQuestion[] = [];
  const sessionMap = new Map<string, SessionRecord>();
  for (const e of entries) {
    let gt = '';
    if (typeof e.answer === 'string') gt = e.answer;
    else if (e.answer != null) gt = String(e.answer);
    questions.push({
      id: e.question_id, type: e.question_type, question: e.question,
      groundTruth: gt, expectedSessionIds: e.answer_session_ids ?? [],
    });
    e.haystack_session_ids.forEach((sid, i) => {
      if (!sessionMap.has(sid)) {
        sessionMap.set(sid, {
          id: sid, date: '',
          turns: e.haystack_sessions[i].map((t) => ({ role: t.role as 'user' | 'assistant', content: t.content })),
        });
      }
    });
  }
  return { questions, sessions: [...sessionMap.values()] };
}

async function main() {
  const args = process.argv.slice(2);
  const sample = args.includes('--sample');
  const dataPath = sample
    ? join(__dirname, '../data/longmemeval_oracle_50.json')
    : join(__dirname, '../data/longmemeval_oracle_200.json');
  const raw = JSON.parse(readFileSync(dataPath, 'utf-8')) as LongMemEvalEntry[];
  const { questions, sessions } = parseLongMemEval(raw);
  console.error(`📥 ${questions.length}Q / ${sessions.length} 세션`);

  const benchDir = join(tmpdir(), `dosi-node-street-${Date.now()}`);
  process.env.DOSI_DATA_DIR = benchDir;
  const store = new JsonStore(benchDir);
  const engine = new SpatialMemoryEngine(store);
  const retr = await createAlphaRetriever(engine, { handoffMode: 'gamma' });
  await retr.ingest(sessions);

  const nodes = store.getNodes();
  const edges = store.getEdges();
  const shards = store.getShards();

  console.log('\n══════════════════════════════════════════════════');
  console.log('  L0 · Node 층 진단');
  console.log('══════════════════════════════════════════════════');
  console.log(`node=${nodes.length} · edge=${edges.length} · shard=${shards.length}`);

  // ── N1. 수 매칭 ──
  const chunkNodeIds = nodes.filter((n) => n.sourceShardId != null);
  console.log(`\n── N1. chunk node 수 ──`);
  console.log(`  total nodes     : ${nodes.length}`);
  console.log(`  chunk-origin    : ${chunkNodeIds.length} (${((chunkNodeIds.length / nodes.length) * 100).toFixed(0)}%)`);
  console.log(`  non-chunk (수동): ${nodes.length - chunkNodeIds.length}`);

  // ── N2. 좌표 분포 ──
  console.log(`\n── N2. Node 좌표 분포 ──`);
  const xs = nodes.map((n) => n.x);
  const ys = nodes.map((n) => n.y);
  const xMin = Math.min(...xs), xMax = Math.max(...xs);
  const yMin = Math.min(...ys), yMax = Math.max(...ys);
  console.log(`  x range : [${xMin.toFixed(3)}, ${xMax.toFixed(3)}] · spread ${(xMax - xMin).toFixed(3)}`);
  console.log(`  y range : [${yMin.toFixed(3)}, ${yMax.toFixed(3)}] · spread ${(yMax - yMin).toFixed(3)}`);
  // 영역 분할 — 0.1 단위 bucket
  const buckets = new Map<string, number>();
  for (const n of nodes) {
    const bx = Math.floor(n.x * 10);
    const by = Math.floor(n.y * 10);
    const k = `${bx},${by}`;
    buckets.set(k, (buckets.get(k) ?? 0) + 1);
  }
  const bucketSizes = [...buckets.values()].sort((a, b) => b - a);
  console.log(`  grid (10x10 = 100 bucket) 중 실제 채워진: ${buckets.size}`);
  console.log(`  top-5 bucket 크기 : ${bucketSizes.slice(0, 5).join(', ')}`);
  const topBucketRatio = bucketSizes[0] / nodes.length;
  console.log(`  max bucket 점유   : ${(topBucketRatio * 100).toFixed(1)}% ${topBucketRatio > 0.3 ? '⚠ 한 점 몰림' : '✓ 분산'}`);

  // ── N3. Node domain 분포 ──
  console.log(`\n── N3. Node domain 분포 (상위 15) ──`);
  const nodeDomainCount = new Map<string, number>();
  for (const n of nodes) {
    nodeDomainCount.set(n.domain, (nodeDomainCount.get(n.domain) ?? 0) + 1);
  }
  const sortedDomains = [...nodeDomainCount.entries()].sort((a, b) => b[1] - a[1]);
  for (const [d, c] of sortedDomains.slice(0, 15)) {
    console.log(`  ${d.padEnd(25)} ${c.toString().padStart(5)} nodes (${((c / nodes.length) * 100).toFixed(1)}%)`);
  }
  if (sortedDomains.length > 15) console.log(`  ... ${sortedDomains.length - 15} more`);
  console.log(`  총 domain 수: ${sortedDomains.length}`);

  // ── N4. Edge 분포 ──
  console.log(`\n── N4. Edge 구조 ──`);
  const degreeMap = new Map<string, number>();
  for (const e of edges) {
    degreeMap.set(e.source, (degreeMap.get(e.source) ?? 0) + 1);
    degreeMap.set(e.target, (degreeMap.get(e.target) ?? 0) + 1);
  }
  const degrees = [...degreeMap.values()].sort((a, b) => b - a);
  const avgDegree = degrees.reduce((s, n) => s + n, 0) / Math.max(1, degrees.length);
  const medianDegree = degrees[Math.floor(degrees.length / 2)] ?? 0;
  const isolated = nodes.length - degrees.length;
  console.log(`  평균 degree  : ${avgDegree.toFixed(1)}`);
  console.log(`  median degree: ${medianDegree}`);
  console.log(`  top-5 degree : ${degrees.slice(0, 5).join(', ')}`);
  console.log(`  isolated node: ${isolated}`);
  console.log(`  edges/node   : ${(edges.length / Math.max(1, nodes.length)).toFixed(2)}`);

  console.log('\n══════════════════════════════════════════════════');
  console.log('  L3 · Street (LPA) 층 진단');
  console.log('══════════════════════════════════════════════════');

  const eng = engine as unknown as {
    shardToStreet: ReadonlyMap<string, string>;
    streetAdj: ReadonlyMap<string, Set<string>>;
    streets: ReadonlyMap<string, { street: string; substreet: string; position: number; neighbors: string[] }>;
  };

  // Node → street 집계
  const nodeStreetCount = new Map<string, number>();
  for (const [, mem] of eng.streets) {
    nodeStreetCount.set(mem.street, (nodeStreetCount.get(mem.street) ?? 0) + 1);
  }
  const streetSizes = [...nodeStreetCount.values()].sort((a, b) => b - a);
  const totalInStreets = streetSizes.reduce((s, n) => s + n, 0);

  console.log(`── S1. Street 개수 + 최대 덩어리 ──`);
  console.log(`  총 street 수     : ${nodeStreetCount.size}`);
  console.log(`  LPA 덮는 node    : ${totalInStreets}/${nodes.length}`);
  console.log(`  최대 street size : ${streetSizes[0] ?? 0}`);
  if (streetSizes.length > 0) {
    console.log(`  최대 street 비율 : ${((streetSizes[0] / totalInStreets) * 100).toFixed(1)}% ${streetSizes[0] / totalInStreets > 0.7 ? '⚠ 1 덩이 수렴' : '✓ 분할'}`);
  }
  console.log(`  top-5 street size: ${streetSizes.slice(0, 5).join(', ')}`);

  // 인접도
  console.log(`\n── S2. Street 인접 edges ──`);
  let adjEdgeCount = 0;
  for (const [, neighbors] of eng.streetAdj) adjEdgeCount += neighbors.size;
  console.log(`  street 인접 edges (방향 포함): ${adjEdgeCount}`);
  console.log(`  street 인접 edges (무방향)   : ${adjEdgeCount / 2}`);

  // ── S3. 1 덩이 수렴 원인 분석 (edge density) ──
  console.log(`\n── S3. LPA 1 덩이 수렴 원인 분석 ──`);
  const avgEdgeWeight = edges.reduce((s, e) => s + (e.weight ?? 1), 0) / Math.max(1, edges.length);
  console.log(`  평균 edge weight  : ${avgEdgeWeight.toFixed(2)}`);
  const weight1 = edges.filter((e) => (e.weight ?? 1) === 1.0).length;
  const weightHalf = edges.filter((e) => (e.weight ?? 1) === 0.5).length;
  console.log(`  weight=1.0 edges  : ${weight1} (${((weight1 / edges.length) * 100).toFixed(1)}%)`);
  console.log(`  weight=0.5 edges  : ${weightHalf} (${((weightHalf / edges.length) * 100).toFixed(1)}%)`);
  // cross-shard edge: source, target 의 sourceShardId 다름
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  let crossShard = 0, sameShard = 0;
  for (const e of edges) {
    const ns = nodeById.get(e.source);
    const nt = nodeById.get(e.target);
    if (!ns || !nt) continue;
    if (ns.sourceShardId === nt.sourceShardId) sameShard++;
    else crossShard++;
  }
  console.log(`  same-shard edges  : ${sameShard} (${((sameShard / edges.length) * 100).toFixed(1)}%)`);
  console.log(`  cross-shard edges : ${crossShard} (${((crossShard / edges.length) * 100).toFixed(1)}%)`);
  console.log();
  const crossShardRatio = crossShard / Math.max(1, edges.length);
  if (crossShardRatio > 0.7) {
    console.log(`  🔴 진단: cross-shard edge 비율 ${(crossShardRatio * 100).toFixed(0)}% 가 과도.`);
    console.log(`     label 단어 overlap 3자 이상 ≥ 1 기준이 너무 느슨 → 모든 node 가 연결.`);
    console.log(`     LPA 는 연결된 노드들을 한 label 로 수렴 → 1 덩이.`);
    console.log(`     개선 방향: cross-shard edge 기준 강화 (예: 2개 이상 공통 word, IDF 가중) 또는`);
    console.log(`               LPA 대신 Louvain (weight-aware community detection).`);
  }

  // ── 저장 ──
  const outDir = join(__dirname, '../results/node-street');
  mkdirSync(outDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const result = {
    timestamp: new Date().toISOString(),
    env: {
      DOSI_EMBEDDING_MODEL: process.env.DOSI_EMBEDDING_MODEL ?? '(default)',
      DOSI_DOMAIN_INFERENCE: process.env.DOSI_DOMAIN_INFERENCE ?? 'keyword',
    },
    counts: { nodes: nodes.length, edges: edges.length, shards: shards.length },
    L0_node: {
      chunkOrigin: chunkNodeIds.length,
      coordinate: { xRange: [xMin, xMax], yRange: [yMin, yMax], bucketCoverage: buckets.size, topBucketRatio },
      domainDistribution: Object.fromEntries(sortedDomains),
      edgeDegree: { avg: avgDegree, median: medianDegree, top5: degrees.slice(0, 5), isolated },
      crossShardEdgeRatio: crossShardRatio,
    },
    L3_street: {
      count: nodeStreetCount.size,
      topSize: streetSizes[0] ?? 0,
      topSizeRatio: streetSizes.length > 0 ? streetSizes[0] / totalInStreets : 0,
      distribution: streetSizes,
      adjEdges: adjEdgeCount,
    },
    diagnosis: {
      lpa1Clump: streetSizes[0] / totalInStreets > 0.7,
      lpaCause: crossShardRatio > 0.7 ? 'cross-shard edge 과도' : '기타',
    },
  };
  const outPath = join(outDir, `node-street-${ts}.json`);
  writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf-8');
  console.log(`\n💾 저장: ${outPath}`);
}

main().catch((e) => {
  console.error('실패:', e);
  process.exit(1);
});
