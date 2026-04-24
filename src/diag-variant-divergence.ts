/**
 * Variant Divergence 진단 (2026-04-20).
 *
 * ── 배경 ──────────────────────────────────────────────
 *   P0 (token budget cap 제거) 이후에도 4 variant (baseline / sceneOn /
 *   sceneOn+anchor / anchor) 의 r@5/10/50 이 완전 동일. 원인이
 *     (i)  scene 활성화는 variant 별로 다르지만 rerank 가 BGE 에 눌려 동일해지는가
 *     (ii) scene 활성화 자체가 같음 (propagation/handoff 실효 없음)
 *     (iii) 벤치 해상도 부족 — LongMemEval 답이 전부 seed 안에 있어 propagation 필요 없음
 *   중 어느 것인지 확정.
 *
 * ── scene 을 세 layer 로 분해해서 본다 ───────────────
 *   scene = node 집합 + edge 집합 + 주소체계.  세 layer 를 분리해서 관측.
 *
 *   Layer A (멤버십)       — scene 이 품은 node 를 후보 pool 에 넣는 일.
 *     관측: activated scene 의 (scene.spatialNodeIds ∪ shard 의 sourceShardId→nodes)
 *           집합과 실제 retrieved 노드 집합 비교.
 *
 *   Layer B (edge extension) — scene 밖 노드라도 edge 로 이어지면 끌어오는 일.
 *     관측: retrieved 노드 중 activatedScene 범위 밖이면서, activatedScene 노드에서
 *           1-hop edge 로 도달 가능한 노드 수. 0 이면 edge traversal 미작동.
 *
 *   Layer C (spatial extension) — 주소상 이웃 scene 을 자기장으로 끌어오는 일.
 *     관측: activatedClusters 의 주소(district · street) 분포가 variant 간 다른가.
 *           같으면 자기장 pull 이 variant 와 무관하게 동일 동작.
 *
 * ── 출력 ──────────────────────────────────────────────
 *   variant 쌍별 Jaccard (seedClusters · activatedClusters · retrievedShards · districts · streets)
 *   layer A/B/C 별 "죽어있음" 진단 + 근거 수치
 *
 * ── 실행 ──────────────────────────────────────────────
 *   unset DOSI_DOMAIN_INFERENCE
 *   npx tsx src/diag-variant-divergence.ts \
 *     --persist /tmp/dosi-scale-10k-keyword-1776650617207-83993 \
 *     --sample 50 \
 *     --out benchmark/results/diagnose/variant-divergence.json
 *
 *   전체 323Q:  --sample 0 (= 전체)
 */

import fs from 'node:fs';
import path from 'node:path';
import type { GraphEdge, GraphNode, ShardCluster, Shard } from './types.js';

interface Args {
  persist: string;
  data: string;
  scale: '1k' | '10k' | '50k' | '100k';
  topK: number;
  sample: number;
  out?: string;
}
function parseArgs(): Args {
  const argv = process.argv.slice(2);
  const get = (k: string, d?: string): string | undefined => {
    const i = argv.indexOf(k);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
  };
  const persist = get('--persist');
  if (!persist) throw new Error('--persist 필수');
  return {
    persist,
    data: get('--data', 'benchmark/data/longmemeval_s_cleaned.json')!,
    scale: (get('--scale', '10k')! as Args['scale']),
    topK: parseInt(get('--topk', '50')!, 10),
    sample: parseInt(get('--sample', '50')!, 10),  // 0 = 전체
    out: get('--out'),
  };
}

const SCALE_TO_SESSIONS: Record<Args['scale'], number> = {
  '1k': 65,
  '10k': 640,
  '50k': 3200,
  '100k': 6400,
};

const VARIANTS: Array<{
  label: string;
  includeSceneShards: boolean;
  handoffMode: 'all' | 'anchor' | 'beta' | 'gamma';
}> = [
  { label: 'baseline',       includeSceneShards: false, handoffMode: 'all' },
  { label: 'sceneOn',        includeSceneShards: true,  handoffMode: 'all' },
  { label: 'sceneOn+anchor', includeSceneShards: true,  handoffMode: 'anchor' },
  { label: 'anchor',         includeSceneShards: false, handoffMode: 'anchor' },
];

// ── LongMemEval 로더 (질문만 필요) ────────────────────
interface LMEQuestion {
  id: string;
  type: string;
  question: string;
  expectedSessionIds: string[];
}
function loadQuestions(dataPath: string, targetSessionCount: number): LMEQuestion[] {
  const abs = path.isAbsolute(dataPath) ? dataPath : path.resolve(process.cwd(), dataPath);
  const raw = JSON.parse(fs.readFileSync(abs, 'utf8')) as Array<{
    question_id: string;
    question_type: string;
    question: string;
    haystack_session_ids: string[];
    answer_session_ids: string[];
  }>;
  // session 서브셋 (test-retrieval-scale.ts 와 동일 로직으로 subset 구성)
  const sessionSet = new Set<string>();
  outer1:
  for (const e of raw) {
    for (const ans of e.answer_session_ids ?? []) {
      if (sessionSet.has(ans)) continue;
      if (e.haystack_session_ids.includes(ans)) sessionSet.add(ans);
      if (sessionSet.size >= targetSessionCount) break outer1;
    }
  }
  outer2:
  for (const e of raw) {
    for (const sid of e.haystack_session_ids) {
      if (sessionSet.has(sid)) continue;
      sessionSet.add(sid);
      if (sessionSet.size >= targetSessionCount) break outer2;
    }
  }
  const qs: LMEQuestion[] = [];
  for (const e of raw) {
    const expected = (e.answer_session_ids ?? []).filter((sid) => sessionSet.has(sid));
    if (expected.length === 0) continue;
    qs.push({
      id: e.question_id,
      type: e.question_type,
      question: e.question,
      expectedSessionIds: expected,
    });
  }
  return qs;
}

// ── 집합 유틸 ─────────────────────────────────────────
function jaccard<T>(a: Set<T>, b: Set<T>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}
function symDiffSize<T>(a: Set<T>, b: Set<T>): number {
  let d = 0;
  for (const x of a) if (!b.has(x)) d++;
  for (const x of b) if (!a.has(x)) d++;
  return d;
}

// ── 각 variant 결과 1 record ──────────────────────────
interface PerVariant {
  seedClusters: Set<string>;
  activatedClusters: Set<string>;
  retrievedShards: Set<string>;
  retrievedNodes: Set<string>;        // shard 의 sourceShardId 로 묶인 node 들
  activatedClusterNodes: Set<string>;   // activatedClusters 가 품은 node 전체
  edgeExtendedNodes: Set<string>;     // retrieved 중 activatedClusterNodes 밖
  edgeReachableCount: number;         // edgeExtended 중 1-hop edge 로 activated 노드에서 갈 수 있는 수
  districts: Set<string>;             // activatedClusters 의 district 분포
  streets: Set<string>;               // activatedClusters 의 street 분포
}

interface PerQueryRecord {
  qid: string;
  q: string;
  qType: string;
  variants: Record<string, PerVariant>;
  pairs: Record<string, {
    seedJaccard: number;
    activatedJaccard: number;
    shardJaccard: number;
    districtJaccard: number;
    streetJaccard: number;
  }>;
}

// ── 메인 ──────────────────────────────────────────────
async function main() {
  const args = parseArgs();
  console.log('═══ Variant Divergence Diagnosis ═══');
  console.log(`  persist = ${args.persist}`);
  console.log(`  topK    = ${args.topK}`);
  console.log(`  sample  = ${args.sample || 'all'}`);

  process.env.DOSI_DATA_DIR = path.resolve(args.persist);
  const { JsonStore } = await import('./storage.js');
  const { SpatialMemoryEngine } = await import('./engine.js');
  const store = new JsonStore(path.resolve(args.persist));
  const engine = new SpatialMemoryEngine(store);
  console.log(`\n  엔진 init…`);
  const initT0 = Date.now();
  await engine.rebuildIndex();
  console.log(`  init done · ${((Date.now() - initT0) / 1000).toFixed(0)}s`);

  // ── 인덱스: scene → 품은 node 집합 ───────────────────
  const scenes: ShardCluster[] = store.getShardClusters();
  const allNodes: GraphNode[] = store.getNodes();
  const allShards: Shard[] = store.getShards();
  const allEdges: GraphEdge[] = store.getEdges();
  console.log(`  scenes=${scenes.length} · nodes=${allNodes.length} · shards=${allShards.length} · edges=${allEdges.length}`);

  const shardToNodes = new Map<string, string[]>();
  for (const n of allNodes) {
    if (!n.sourceShardId) continue;
    const arr = shardToNodes.get(n.sourceShardId) ?? [];
    arr.push(n.id);
    shardToNodes.set(n.sourceShardId, arr);
  }
  const sceneById = new Map<string, ShardCluster>();
  for (const s of scenes) sceneById.set(s.id, s);

  // scene → 품은 node 집합: scene.spatialNodeIds ∪ (scene.shardIds 각 shard 의 nodes)
  const sceneNodes = new Map<string, Set<string>>();
  for (const sc of scenes) {
    const set = new Set<string>(sc.spatialNodeIds ?? []);
    for (const shId of sc.shardIds ?? []) {
      const ns = shardToNodes.get(shId);
      if (ns) for (const n of ns) set.add(n);
    }
    sceneNodes.set(sc.id, set);
  }

  // node → 1-hop 이웃
  const nbr = new Map<string, Set<string>>();
  for (const e of allEdges) {
    if (!nbr.has(e.source)) nbr.set(e.source, new Set());
    if (!nbr.has(e.target)) nbr.set(e.target, new Set());
    nbr.get(e.source)!.add(e.target);
    nbr.get(e.target)!.add(e.source);
  }

  // node id → node 레퍼런스 (주소 조회용)
  const nodeById = new Map<string, GraphNode>();
  for (const n of allNodes) nodeById.set(n.id, n);

  // ── 질문 로드 ───────────────────────────────────────
  const all = loadQuestions(args.data, SCALE_TO_SESSIONS[args.scale]);
  const picked = args.sample > 0 ? all.slice(0, args.sample) : all;
  console.log(`  questions = ${picked.length}${args.sample > 0 ? ` (sample of ${all.length})` : ''}`);

  // ── 실측 루프 ────────────────────────────────────────
  const records: PerQueryRecord[] = [];
  const t0 = Date.now();
  for (let qi = 0; qi < picked.length; qi++) {
    const q = picked[qi];
    const variants: Record<string, PerVariant> = {};

    for (const v of VARIANTS) {
      const r = await engine.searchShards(q.question, args.topK, {
        includeSceneShards: v.includeSceneShards,
        handoffMode: v.handoffMode,
      });
      const retrievedShards = new Set(r.shards.map((s) => s.id));
      const retrievedNodes = new Set<string>();
      for (const sid of retrievedShards) {
        const ns = shardToNodes.get(sid);
        if (ns) for (const n of ns) retrievedNodes.add(n);
      }
      const activatedClusterNodes = new Set<string>();
      const districts = new Set<string>();
      const streets = new Set<string>();
      for (const sceneId of r.activatedClusters) {
        const sc = sceneById.get(sceneId);
        if (!sc) continue;
        if (sc.district) districts.add(sc.district);
        if (sc.street) streets.add(sc.street);
        const ns = sceneNodes.get(sceneId);
        if (ns) for (const n of ns) activatedClusterNodes.add(n);
      }
      // edge extension: retrieved 이지만 activatedClusterNodes 밖
      const edgeExtended = new Set<string>();
      for (const n of retrievedNodes) {
        if (!activatedClusterNodes.has(n)) edgeExtended.add(n);
      }
      let edgeReachable = 0;
      for (const n of edgeExtended) {
        const neighbors = nbr.get(n);
        if (!neighbors) continue;
        for (const m of neighbors) {
          if (activatedClusterNodes.has(m)) { edgeReachable++; break; }
        }
      }
      variants[v.label] = {
        seedClusters: new Set(r.seedClusters),
        activatedClusters: new Set(r.activatedClusters),
        retrievedShards,
        retrievedNodes,
        activatedClusterNodes,
        edgeExtendedNodes: edgeExtended,
        edgeReachableCount: edgeReachable,
        districts,
        streets,
      };
    }

    // pair Jaccard (모든 쌍)
    const labels = VARIANTS.map((v) => v.label);
    const pairs: PerQueryRecord['pairs'] = {};
    for (let i = 0; i < labels.length; i++) {
      for (let j = i + 1; j < labels.length; j++) {
        const a = variants[labels[i]];
        const b = variants[labels[j]];
        pairs[`${labels[i]}∥${labels[j]}`] = {
          seedJaccard: jaccard(a.seedClusters, b.seedClusters),
          activatedJaccard: jaccard(a.activatedClusters, b.activatedClusters),
          shardJaccard: jaccard(a.retrievedShards, b.retrievedShards),
          districtJaccard: jaccard(a.districts, b.districts),
          streetJaccard: jaccard(a.streets, b.streets),
        };
      }
    }

    records.push({
      qid: q.id,
      q: q.question,
      qType: q.type,
      variants,
      pairs,
    });

    if ((qi + 1) % 10 === 0 || qi + 1 === picked.length) {
      const el = ((Date.now() - t0) / 1000).toFixed(0);
      process.stderr.write(`\r  [${qi + 1}/${picked.length}] ${el}s`);
    }
  }
  console.log('');

  // ── Layer 별 집계 ────────────────────────────────────
  //   Layer A (멤버십): retrievedNodes 가 activatedClusterNodes 의 부분집합인 비율
  //                     (= scene 이 멤버십으로만 쓰이고 있는 비율)
  //   Layer B (edge):  평균 edgeExtendedNodes 크기, 그 중 reachable 비율
  //   Layer C (spatial): variant 쌍별 district/street Jaccard 평균

  let layerAVariantSum = 0;  // variant × Q 총 수 중 retrievedNodes ⊆ activatedClusterNodes 건수
  let layerAVariantTotal = 0;
  let edgeExtSum = 0;
  let edgeReachableSum = 0;
  let edgeExtQCount = 0;  // retrievedNodes 가 비어있지 않은 Q × variant

  for (const r of records) {
    for (const v of VARIANTS) {
      const pv = r.variants[v.label];
      layerAVariantTotal++;
      if (pv.retrievedNodes.size > 0) {
        let allInside = true;
        for (const n of pv.retrievedNodes) {
          if (!pv.activatedClusterNodes.has(n)) { allInside = false; break; }
        }
        if (allInside) layerAVariantSum++;
        edgeExtQCount++;
        edgeExtSum += pv.edgeExtendedNodes.size;
        edgeReachableSum += pv.edgeReachableCount;
      }
    }
  }
  const layerAMembershipOnlyRate = layerAVariantTotal ? layerAVariantSum / layerAVariantTotal : 0;
  const avgEdgeExtended = edgeExtQCount ? edgeExtSum / edgeExtQCount : 0;
  const avgEdgeReachable = edgeExtQCount ? edgeReachableSum / edgeExtQCount : 0;

  // 쌍별 평균 Jaccard
  const pairLabels = new Set<string>();
  for (const r of records) for (const k of Object.keys(r.pairs)) pairLabels.add(k);
  const pairAgg: Record<string, {
    n: number;
    seedJ: number;
    actJ: number;
    shardJ: number;
    distJ: number;
    streetJ: number;
  }> = {};
  for (const pk of pairLabels) {
    pairAgg[pk] = { n: 0, seedJ: 0, actJ: 0, shardJ: 0, distJ: 0, streetJ: 0 };
  }
  for (const r of records) {
    for (const [pk, v] of Object.entries(r.pairs)) {
      const a = pairAgg[pk];
      a.n++;
      a.seedJ += v.seedJaccard;
      a.actJ += v.activatedJaccard;
      a.shardJ += v.shardJaccard;
      a.distJ += v.districtJaccard;
      a.streetJ += v.streetJaccard;
    }
  }
  for (const pk of Object.keys(pairAgg)) {
    const a = pairAgg[pk];
    if (a.n > 0) {
      a.seedJ /= a.n;
      a.actJ /= a.n;
      a.shardJ /= a.n;
      a.distJ /= a.n;
      a.streetJ /= a.n;
    }
  }

  // ── 출력 ─────────────────────────────────────────────
  console.log(`\n╔══════════════════════════════════════════════════════════════╗`);
  console.log(`║  Variant Divergence · N=${records.length} · topK=${args.topK}${' '.repeat(Math.max(0, 34 - String(records.length).length))}║`);
  console.log(`╠══════════════════════════════════════════════════════════════╣`);
  console.log(`║  pair                   | seedJ | actJ | shardJ| distJ | strJ║`);
  for (const pk of Object.keys(pairAgg)) {
    const a = pairAgg[pk];
    console.log(
      `║  ${pk.padEnd(22)} | ${a.seedJ.toFixed(2).padStart(5)} | ${a.actJ.toFixed(2).padStart(4)} | ${a.shardJ.toFixed(2).padStart(5)} | ${a.distJ.toFixed(2).padStart(5)} | ${a.streetJ.toFixed(2).padStart(3)}║`
    );
  }
  console.log(`╠══════════════════════════════════════════════════════════════╣`);
  console.log(`║  Layer A (멤버십)                                             ║`);
  console.log(`║    retrievedNodes ⊆ activatedClusterNodes 비율 = ${(layerAMembershipOnlyRate * 100).toFixed(1)}%${' '.repeat(Math.max(0, 10))}║`);
  console.log(`║  Layer B (edge extension)                                     ║`);
  console.log(`║    avg edge-extended 노드 수 / Q = ${avgEdgeExtended.toFixed(1).padStart(5)}${' '.repeat(22)}║`);
  console.log(`║    avg edge-reachable 수 / Q    = ${avgEdgeReachable.toFixed(1).padStart(5)}${' '.repeat(22)}║`);
  console.log(`║  Layer C (spatial)                                            ║`);
  console.log(`║    pair district Jaccard = 위 distJ 평균 참조                 ║`);
  console.log(`║    pair street   Jaccard = 위 strJ 평균 참조                  ║`);
  console.log(`╠══════════════════════════════════════════════════════════════╣`);

  // 진단 라인
  const allPairsIdentical = Object.values(pairAgg).every(
    (a) => a.actJ > 0.99 && a.shardJ > 0.99
  );
  const edgeDead = avgEdgeExtended < 0.5;
  const spatialDead = Object.values(pairAgg).every(
    (a) => a.distJ > 0.99 && a.streetJ > 0.99
  );

  console.log(`║  진단                                                         ║`);
  if (allPairsIdentical) {
    console.log(`║   · variant 간 activated/shard 집합 완전 동일 ⇒              ║`);
    console.log(`║     propagation/handoff 이 variant 설정에 반응하지 않음        ║`);
  } else {
    console.log(`║   · variant 간 차이는 존재 — rerank/끝단 문제 가능성          ║`);
  }
  if (layerAMembershipOnlyRate > 0.95) {
    console.log(`║   · retrievedNodes 가 activated scene 안에만 존재 ⇒           ║`);
    console.log(`║     Layer A (멤버십) 만 작동, Layer B 사실상 죽음              ║`);
  }
  if (edgeDead) {
    console.log(`║   · edge-extended 노드 거의 없음 ⇒ Layer B 죽음                ║`);
  } else if (avgEdgeReachable / Math.max(0.01, avgEdgeExtended) < 0.3) {
    console.log(`║   · edge-extended 는 있는데 activated 와 edge 연결 적음 ⇒      ║`);
    console.log(`║     edge traversal 아닌 다른 경로로 들어옴 (재검토 필요)       ║`);
  }
  if (spatialDead) {
    console.log(`║   · district/street 분포가 variant 간 동일 ⇒ Layer C 죽음      ║`);
  }
  console.log(`╚══════════════════════════════════════════════════════════════╝`);

  // ── 파일 저장 ─────────────────────────────────────────
  if (args.out) {
    const outAbs = path.isAbsolute(args.out) ? args.out : path.resolve(process.cwd(), args.out);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    // Set 직렬화
    const serializable = records.map((r) => ({
      qid: r.qid,
      q: r.q,
      qType: r.qType,
      variants: Object.fromEntries(
        Object.entries(r.variants).map(([k, v]) => [
          k,
          {
            seedClusters: [...v.seedClusters],
            activatedClusters: [...v.activatedClusters],
            retrievedShardCount: v.retrievedShards.size,
            retrievedNodeCount: v.retrievedNodes.size,
            activatedSceneNodeCount: v.activatedClusterNodes.size,
            edgeExtendedNodeCount: v.edgeExtendedNodes.size,
            edgeReachableCount: v.edgeReachableCount,
            districts: [...v.districts],
            streets: [...v.streets],
          },
        ])
      ),
      pairs: r.pairs,
    }));
    fs.writeFileSync(
      outAbs,
      JSON.stringify(
        {
          meta: {
            persist: args.persist,
            topK: args.topK,
            sampleSize: records.length,
            totalQuestions: all.length,
          },
          layers: {
            layerAMembershipOnlyRate,
            avgEdgeExtended,
            avgEdgeReachable,
          },
          pairAgg,
          records: serializable,
        },
        null,
        2
      ),
      'utf8'
    );
    console.log(`\n  결과: ${outAbs}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
