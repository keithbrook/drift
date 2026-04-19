#!/usr/bin/env tsx
/**
 * Study-Field-Pilot (F1) — IDF 가중 edge + weighted LPA 로 field-based scene 형성 probe.
 *
 * 목적 (ARCHITECTURE §15 자기장 개념 first 실현 시도):
 *   1. Edge weight 재설계 — IDF 가중으로 continuous 강도
 *   2. Weighted LPA 로 field community 형성
 *   3. 기존 BM25 scene 과 비교 — coherence, size distribution, Component 1 해체 여부
 *
 * F1 결과에 따라 Phase IV 진입 판단.
 *
 * 사용:
 *   npx tsx benchmark/ablation/study-field-pilot.ts --sample
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JsonStore } from '../../src/storage.js';
import { SpatialMemoryEngine } from '../../src/engine.js';
import { createAlphaRetriever } from './retrieval-alpha.js';
import type { SessionRecord } from './types.js';

interface LongMemEvalEntry {
  haystack_session_ids: string[]; haystack_dates?: string[];
  haystack_sessions: Array<Array<{ role: string; content: string }>>;
}

const STOP = new Set(['the','and','for','with','that','this','are','was','were','have','has','you','your','but','from','can','will','would','could','should','some','any','all','what','when','where','how','why','user','assistant','about','like','just','think','want','need','going','know','time','make','made','help','more','than','also','them','they','there','here','into','each','very','well','only','such','most','many','much','been','being','other','sure','really','great','good','thanks','yes','feel','said','say','see','take','look','find','work','try','use','using','used','get','got','gets','one','two','way','back','come','even','down','then']);

function tokenize(label: string): string[] {
  return label.toLowerCase()
    .split(/[\s.,!?;:()\[\]{}'"\-_/]+/)
    .filter((w) => w.length >= 3 && !STOP.has(w));
}

async function main() {
  const args = process.argv.slice(2);
  const useSample = args.includes('--sample');
  const dataFile = useSample ? 'longmemeval_oracle_50.json' : 'longmemeval_oracle_sample.json';
  const dataPath = join(import.meta.dirname, '..', 'data', dataFile);
  const entries: LongMemEvalEntry[] = JSON.parse(readFileSync(dataPath, 'utf8'));

  const sessionMap = new Map<string, SessionRecord>();
  for (const e of entries) {
    const ids = e.haystack_session_ids ?? [];
    const dates = e.haystack_dates ?? [];
    for (let i = 0; i < ids.length; i++) {
      if (sessionMap.has(ids[i])) continue;
      sessionMap.set(ids[i], {
        sessionId: ids[i], date: dates[i] ?? 'unknown',
        turns: (e.haystack_sessions[i] ?? []).map((t) => ({ role: t.role === 'assistant' ? 'assistant' : 'user', content: t.content })),
      });
    }
  }
  const sessions = Array.from(sessionMap.values());

  console.log('═══════════════════════════════════════════════════');
  console.log('🧲 Study-Field-Pilot (F1) — IDF 가중 edge + weighted LPA');
  console.log('═══════════════════════════════════════════════════');
  console.log(`  데이터: ${dataFile} · ${sessions.length} 세션\n`);

  const benchDir = join(tmpdir(), `dosi-field-pilot-${Date.now()}`);
  mkdirSync(benchDir, { recursive: true });
  writeFileSync(join(benchDir, 'graph.json'), JSON.stringify({ nodes: [], edges: [], domains: {} }));
  writeFileSync(join(benchDir, 'shards.json'), '[]');
  writeFileSync(join(benchDir, 'scenes.json'), '[]');
  const store = new JsonStore(benchDir);
  const engine = new SpatialMemoryEngine(store);
  engine.setDistrictMode('off');
  const retr = await createAlphaRetriever(engine);
  await retr.ingest(sessions);

  const nodes = engine['store'].getNodes();
  const shards = engine['store'].getShards();
  const scenes = engine['store'].getScenes();

  // shard → scene 매핑
  const shardToScene = new Map<string, string>();
  for (const sc of scenes) for (const sid of sc.shardIds) shardToScene.set(sid, sc.id);

  console.log(`  nodes: ${nodes.length} · existing scenes: ${scenes.length}\n`);

  // ─────────────────────────────────────────────────
  // Step 1: Token IDF 계산
  //   document = node (label 기반)
  // ─────────────────────────────────────────────────
  console.log('═══ Step 1: Token IDF 계산 ═══');
  const N = nodes.length;
  const nodeTokens = new Map<string, Set<string>>();
  const df = new Map<string, number>();
  for (const n of nodes) {
    const tokens = new Set(tokenize(n.label));
    nodeTokens.set(n.id, tokens);
    for (const t of tokens) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const idf = new Map<string, number>();
  for (const [t, f] of df) idf.set(t, Math.log(N / f));

  console.log(`  unique tokens: ${df.size}`);
  console.log(`  top common (DF 높음, low IDF): ${[...df.entries()].sort((a,b)=>b[1]-a[1]).slice(0,5).map(([t,f])=>`${t}(DF ${f})`).join(', ')}`);
  console.log(`  top rare (DF 낮음, high IDF): ${[...df.entries()].filter(([_,f]) => f >= 2).sort((a,b)=>a[1]-b[1]).slice(0,5).map(([t,f])=>`${t}(DF ${f}, IDF ${idf.get(t)!.toFixed(2)})`).join(', ')}`);

  // ─────────────────────────────────────────────────
  // Step 2: IDF 가중 edge 재구성
  //   각 token 이 여러 node 에 등장 → 그 node 쌍들 사이에 IDF(token) 추가
  //   최종 edge_weight = Σ IDF(shared_tokens)
  // ─────────────────────────────────────────────────
  console.log('\n═══ Step 2: IDF 가중 edge 재구성 ═══');
  const MIN_DF = 2;   // token 최소 df (너무 드물면 제외)
  const MAX_DF = Math.floor(N * 0.4); // 너무 흔한 token 제외 (40% 이상 node 에 등장)
  const validTokens = new Set<string>();
  for (const [t, f] of df) if (f >= MIN_DF && f <= MAX_DF) validTokens.add(t);
  console.log(`  valid tokens (DF ${MIN_DF}~${MAX_DF}): ${validTokens.size} / ${df.size}`);

  // token → nodes
  const tokenNodes = new Map<string, string[]>();
  for (const t of validTokens) tokenNodes.set(t, []);
  for (const [nodeId, tokens] of nodeTokens) {
    for (const t of tokens) if (validTokens.has(t)) tokenNodes.get(t)!.push(nodeId);
  }

  // edge weights: pairwise
  const edgeWeights = new Map<string, number>(); // "a|b" (a < b) → weight
  for (const [t, nodeIds] of tokenNodes) {
    const w = idf.get(t)!;
    // pair 조합 (상한 50 nodes/token — 초대형 token 은 O(n²) 방지)
    const cap = Math.min(nodeIds.length, 50);
    for (let i = 0; i < cap; i++) {
      for (let j = i + 1; j < cap; j++) {
        const a = nodeIds[i] < nodeIds[j] ? nodeIds[i] : nodeIds[j];
        const b = nodeIds[i] < nodeIds[j] ? nodeIds[j] : nodeIds[i];
        const key = `${a}|${b}`;
        edgeWeights.set(key, (edgeWeights.get(key) ?? 0) + w);
      }
    }
  }

  // 통계
  const weights = [...edgeWeights.values()].sort((a, b) => a - b);
  const pct = (p: number) => weights[Math.floor(weights.length * p)] ?? 0;
  console.log(`  edges: ${edgeWeights.size}`);
  console.log(`  weight: min ${weights[0].toFixed(2)} · p25 ${pct(0.25).toFixed(2)} · median ${pct(0.5).toFixed(2)} · p75 ${pct(0.75).toFixed(2)} · p95 ${pct(0.95).toFixed(2)} · max ${weights[weights.length-1].toFixed(2)}`);

  // adjacency list
  const adj = new Map<string, Array<{ nb: string; w: number }>>();
  for (const n of nodes) adj.set(n.id, []);
  for (const [key, w] of edgeWeights) {
    const [a, b] = key.split('|');
    adj.get(a)?.push({ nb: b, w });
    adj.get(b)?.push({ nb: a, w });
  }

  // ─────────────────────────────────────────────────
  // Step 3: Weighted LPA
  //   각 node 의 label 을 이웃의 weighted majority 로 갱신
  //   차별점: edge weight 가 dense 일수록 label propagation 이 강함
  //   weak edge (상투어 공유) 는 propagation 기여 약함
  // ─────────────────────────────────────────────────
  console.log('\n═══ Step 3: Weighted LPA ═══');
  const MAX_ITER = 30;
  const labels = new Map<string, string>();
  for (const n of nodes) labels.set(n.id, n.id);

  const sortedIds = nodes.map((n) => n.id).sort();
  for (let iter = 0; iter < MAX_ITER; iter++) {
    let changed = 0;
    for (const nid of sortedIds) {
      const neighbors = adj.get(nid);
      if (!neighbors || neighbors.length === 0) continue;
      // 이웃 label 별 weighted sum
      const vote = new Map<string, number>();
      for (const { nb, w } of neighbors) {
        const lbl = labels.get(nb)!;
        vote.set(lbl, (vote.get(lbl) ?? 0) + w);
      }
      // 최대 vote 의 label (동률시 사전순)
      let bestLbl = '';
      let bestW = -1;
      for (const [lbl, w] of [...vote.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        if (w > bestW) { bestW = w; bestLbl = lbl; }
      }
      if (bestLbl && bestLbl !== labels.get(nid)) {
        labels.set(nid, bestLbl);
        changed++;
      }
    }
    if (iter < 5 || iter === MAX_ITER - 1) {
      console.log(`  iter ${iter + 1}: changed ${changed}`);
    }
    if (changed === 0) break;
  }

  // community 별 node 묶기
  const communities = new Map<string, string[]>();
  for (const [nid, lbl] of labels) {
    if (!communities.has(lbl)) communities.set(lbl, []);
    communities.get(lbl)!.push(nid);
  }

  const commSizes = [...communities.values()].map((c) => c.length).sort((a, b) => b - a);
  console.log(`\n  communities: ${communities.size}`);
  console.log(`  top-10 sizes: ${commSizes.slice(0, 10).join(', ')}`);
  console.log(`  singletons: ${commSizes.filter((s) => s === 1).length}`);

  // ─────────────────────────────────────────────────
  // Step 4: BM25 scene 과 비교
  //   각 node 가 속한 BM25 scene vs Louvain-ish community 일치도
  // ─────────────────────────────────────────────────
  console.log('\n═══ Step 4: BM25 scene vs field community 비교 ═══');
  // node → BM25 scene
  const nodeToBm25Scene = new Map<string, string>();
  for (const n of nodes) {
    if (n.sourceShardId) {
      const scId = shardToScene.get(n.sourceShardId);
      if (scId) nodeToBm25Scene.set(n.id, scId);
    }
  }

  // node → field community
  const nodeToField = labels;

  // Contingency: BM25 scene X × field community Y → node 수
  //   BM25 scene 이 field community 에 얼마나 "clean" 하게 mapping 되는가?
  const bm25SceneList = [...new Set(nodeToBm25Scene.values())];
  const fieldCommList = [...new Set(nodeToField.values())];

  // Each BM25 scene: how fragmented across field communities?
  console.log('\n| BM25 scene | size | #field communities | largest in a single comm |');
  console.log('|---|---|---|---|');
  const bm25Scenes = [...scenes].sort((a, b) => b.shardIds.length - a.shardIds.length);
  for (const sc of bm25Scenes.slice(0, 8)) {
    const sceneNodes = nodes.filter((n) => nodeToBm25Scene.get(n.id) === sc.id);
    if (sceneNodes.length === 0) continue;
    const commCount = new Map<string, number>();
    for (const n of sceneNodes) {
      const c = nodeToField.get(n.id)!;
      commCount.set(c, (commCount.get(c) ?? 0) + 1);
    }
    const top = [...commCount.values()].sort((a, b) => b - a)[0];
    console.log(`| ${sc.id.slice(-8)} | ${sceneNodes.length} | ${commCount.size} | ${top} (${(top/sceneNodes.length*100).toFixed(0)}%) |`);
  }

  // Reverse: field communities → BM25 scenes
  console.log('\n| field comm | size | #BM25 scenes | largest in a single scene |');
  console.log('|---|---|---|---|');
  const sortedComms = [...communities.entries()].sort((a, b) => b[1].length - a[1].length);
  for (const [commId, memberIds] of sortedComms.slice(0, 8)) {
    const sceneCount = new Map<string, number>();
    for (const nid of memberIds) {
      const sc = nodeToBm25Scene.get(nid);
      if (sc) sceneCount.set(sc, (sceneCount.get(sc) ?? 0) + 1);
    }
    const top = sceneCount.size > 0 ? [...sceneCount.values()].sort((a, b) => b - a)[0] : 0;
    console.log(`| ${commId.slice(-8)} | ${memberIds.length} | ${sceneCount.size} | ${top} (${(top/memberIds.length*100).toFixed(0)}%) |`);
  }

  // ─────────────────────────────────────────────────
  // Step 5: 샘플 community 의 실제 내용
  // ─────────────────────────────────────────────────
  console.log('\n═══ Step 5: 큰 community 5 개 샘플 내용 ═══');
  for (const [commId, memberIds] of sortedComms.slice(0, 5)) {
    // 가장 많이 등장하는 token 5 개
    const tokenFreq = new Map<string, number>();
    for (const nid of memberIds) {
      for (const t of nodeTokens.get(nid) ?? new Set()) {
        if (!validTokens.has(t)) continue;
        tokenFreq.set(t, (tokenFreq.get(t) ?? 0) + 1);
      }
    }
    const topTokens = [...tokenFreq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([t, f]) => `${t}(${f})`).join('·');
    // community 소속 shard / scene
    const shardSet = new Set<string>();
    const sceneSet = new Set<string>();
    for (const nid of memberIds) {
      const node = nodes.find((n) => n.id === nid);
      if (node?.sourceShardId) {
        shardSet.add(node.sourceShardId);
        const sc = shardToScene.get(node.sourceShardId);
        if (sc) sceneSet.add(sc);
      }
    }
    console.log(`\n  community ${commId.slice(-10)} (${memberIds.length} nodes, ${shardSet.size} shards, ${sceneSet.size} BM25 scenes)`);
    console.log(`    top tokens: ${topTokens}`);
    // scene summary 샘플
    const sceneSample = [...sceneSet].slice(0, 3).map((scId) => {
      const sc = scenes.find((s) => s.id === scId);
      return sc ? sc.summary.slice(0, 45).replace(/\s+/g, ' ') : '?';
    });
    for (const s of sceneSample) console.log(`      · ${s}…`);
  }

  // 저장
  const outputDir = join(import.meta.dirname, '..', 'results', 'diagnose');
  mkdirSync(outputDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const outJson = join(outputDir, `study-field-pilot-${ts}.json`);
  writeFileSync(outJson, JSON.stringify({
    tokenCount: df.size,
    validTokenCount: validTokens.size,
    edgeCount: edgeWeights.size,
    weightStats: { min: weights[0], median: pct(0.5), p95: pct(0.95), max: weights[weights.length - 1] },
    communityCount: communities.size,
    communitySizes: commSizes,
    bm25SceneToField: bm25Scenes.slice(0, 8).map((sc) => {
      const sceneNodes = nodes.filter((n) => nodeToBm25Scene.get(n.id) === sc.id);
      const commCount = new Map<string, number>();
      for (const n of sceneNodes) {
        const c = nodeToField.get(n.id)!;
        commCount.set(c, (commCount.get(c) ?? 0) + 1);
      }
      return { sceneId: sc.id, size: sceneNodes.length, fieldCommCount: commCount.size };
    }),
  }, null, 2));
  console.log(`\n💾 상세 결과: ${outJson}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
