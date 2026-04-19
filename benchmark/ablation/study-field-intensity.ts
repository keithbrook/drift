#!/usr/bin/env tsx
/**
 * Study-Field-Intensity — 자기장(field) 개념의 first probe.
 *
 * 배경 (ARCHITECTURE §15):
 *   자기장 = 강한 edge 가 주변 node graph 영역에 발휘하는 field.
 *   Scene = field intensity 높은 zone 에서 emergent.
 *
 *   현재 구현은 BM25 summary 기반 scene — field 개념 전혀 반영 안 됨.
 *   이 probe 는 "현재 node graph 에 field 개념을 사후적으로 씌워보면 의미 있는
 *   분포가 나오는가" 를 확인.
 *
 * 측정:
 *   (a) 현재 edge weight 분포 — field 원자재의 "강도 다양성" 확인
 *   (b) Node 별 field intensity 계산 (2-hop decay 기준)
 *   (c) Field intensity 분포가 scene membership 과 일치하는가
 *   (d) 현재 scene 안에서 node 들의 field 강도 variance
 *       - 낮은 variance = scene 이 실제 field zone 과 일치 (좋음)
 *       - 높은 variance = scene 이 field 과 무관하게 형성됨 (현 BM25 방식의 증거)
 *
 * 사용:
 *   npx tsx benchmark/ablation/study-field-intensity.ts --sample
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
  console.log('🧲 Study-Field-Intensity — 자기장 개념 first probe');
  console.log('═══════════════════════════════════════════════════');
  console.log(`  데이터: ${dataFile} · ${sessions.length} 세션\n`);

  const benchDir = join(tmpdir(), `dosi-field-${Date.now()}`);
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
  const edges = engine['store'].getEdges();
  const scenes = engine['store'].getScenes();
  const shards = engine['store'].getShards();

  // shard → scene 매핑
  const shardToScene = new Map<string, string>();
  for (const sc of scenes) for (const sid of sc.shardIds) shardToScene.set(sid, sc.id);

  // node → scene (node 가 속한 shard 의 scene)
  const nodeToScene = new Map<string, string>();
  for (const n of nodes) {
    if (n.sourceShardId) {
      const scId = shardToScene.get(n.sourceShardId);
      if (scId) nodeToScene.set(n.id, scId);
    }
  }

  console.log(`  nodes: ${nodes.length} · edges: ${edges.length} · scenes: ${scenes.length}\n`);

  // ─────────────────────────────────────────────────
  // (a) Edge weight 분포
  // ─────────────────────────────────────────────────
  console.log('═══ (a) Edge weight 분포 ═══');
  const weightBuckets = new Map<string, number>();
  for (const e of edges) {
    const w = e.weight ?? 1.0;
    const key = w.toFixed(1);
    weightBuckets.set(key, (weightBuckets.get(key) ?? 0) + 1);
  }
  const sortedBuckets = [...weightBuckets.entries()].sort((a, b) => parseFloat(b[0]) - parseFloat(a[0]));
  console.log(`| weight | count | % |`);
  console.log(`|---|---|---|`);
  for (const [w, c] of sortedBuckets) {
    console.log(`| ${w} | ${c} | ${(c / edges.length * 100).toFixed(1)}% |`);
  }

  // Inter-scene edges vs intra-scene edges
  let intraSceneEdges = 0, interSceneEdges = 0, noSceneEdges = 0;
  let intraSceneWeight = 0, interSceneWeight = 0;
  for (const e of edges) {
    const scA = nodeToScene.get(e.source);
    const scB = nodeToScene.get(e.target);
    if (!scA || !scB) { noSceneEdges++; continue; }
    const w = e.weight ?? 1.0;
    if (scA === scB) { intraSceneEdges++; intraSceneWeight += w; }
    else { interSceneEdges++; interSceneWeight += w; }
  }
  console.log(`\n  intra-scene edges: ${intraSceneEdges} (avg weight ${(intraSceneWeight/Math.max(1,intraSceneEdges)).toFixed(2)})`);
  console.log(`  inter-scene edges: ${interSceneEdges} (avg weight ${(interSceneWeight/Math.max(1,interSceneEdges)).toFixed(2)})`);
  console.log(`  → inter/intra 비율: ${(interSceneEdges/Math.max(1,intraSceneEdges)).toFixed(2)}`);
  if (interSceneEdges > intraSceneEdges * 2) {
    console.log(`  → inter-scene edge 가 intra 보다 ${(interSceneEdges/intraSceneEdges).toFixed(1)}배 많음 — scene 경계가 edge 밀도로 결정 안 됨`);
  }

  // ─────────────────────────────────────────────────
  // (b) Node 별 field intensity (2-hop decay 0.5)
  // ─────────────────────────────────────────────────
  console.log('\n═══ (b) Node field intensity (2-hop, decay 0.5) ═══');
  const adj = new Map<string, Array<{ nb: string; w: number }>>();
  for (const n of nodes) adj.set(n.id, []);
  for (const e of edges) {
    const w = e.weight ?? 1.0;
    adj.get(e.source)?.push({ nb: e.target, w });
    adj.get(e.target)?.push({ nb: e.source, w });
  }

  const DECAY = 0.5;
  const MAX_HOPS = 2;
  const fieldIntensity = new Map<string, number>();
  for (const n of nodes) {
    // BFS 2-hop, field = Σ (edge_weight × decay^hop)
    const visited = new Map<string, number>();  // nodeId → shortest hop
    visited.set(n.id, 0);
    let frontier: string[] = [n.id];
    let total = 0;
    for (let h = 1; h <= MAX_HOPS; h++) {
      const next: string[] = [];
      for (const cur of frontier) {
        const curHop = visited.get(cur)!;
        for (const { nb, w } of adj.get(cur) ?? []) {
          if (visited.has(nb)) continue;
          visited.set(nb, h);
          total += w * Math.pow(DECAY, h - 1);
          next.push(nb);
        }
      }
      frontier = next;
    }
    fieldIntensity.set(n.id, total);
  }
  const intensities = [...fieldIntensity.values()].sort((a, b) => a - b);
  const pct = (p: number) => intensities[Math.floor(intensities.length * p)] ?? 0;
  console.log(`  min ${intensities[0].toFixed(1)} · p25 ${pct(0.25).toFixed(1)} · median ${pct(0.5).toFixed(1)} · p75 ${pct(0.75).toFixed(1)} · p95 ${pct(0.95).toFixed(1)} · max ${intensities[intensities.length-1].toFixed(1)}`);

  // ─────────────────────────────────────────────────
  // (c) Scene 별 node field intensity — variance 로 scene 가 field zone 인지 확인
  // ─────────────────────────────────────────────────
  console.log('\n═══ (c) Scene 내부 node field intensity 통계 (variance 낮을수록 field zone 가설 부합) ═══');
  console.log('| scene | size(nodes) | mean field | std | CV |');
  console.log('|---|---|---|---|---|');
  const sceneFieldStats: Array<{ sceneId: string; size: number; mean: number; std: number; cv: number }> = [];
  for (const sc of scenes) {
    const sceneNodes = nodes.filter((n) => nodeToScene.get(n.id) === sc.id);
    if (sceneNodes.length < 2) continue;
    const vals = sceneNodes.map((n) => fieldIntensity.get(n.id) ?? 0);
    const mean = vals.reduce((s, v) => s + v, 0) / vals.length;
    const varSum = vals.reduce((s, v) => s + (v - mean) * (v - mean), 0);
    const std = Math.sqrt(varSum / vals.length);
    const cv = mean > 0 ? std / mean : 0; // coefficient of variation
    sceneFieldStats.push({ sceneId: sc.id, size: sceneNodes.length, mean, std, cv });
  }
  sceneFieldStats.sort((a, b) => b.size - a.size);
  for (const s of sceneFieldStats.slice(0, 10)) {
    console.log(`| ${s.sceneId.slice(-12)} | ${s.size} | ${s.mean.toFixed(1)} | ${s.std.toFixed(1)} | ${s.cv.toFixed(2)} |`);
  }

  // CV 평균
  const cvMean = sceneFieldStats.reduce((s, v) => s + v.cv, 0) / Math.max(1, sceneFieldStats.length);
  console.log(`\n  scene CV 평균: ${cvMean.toFixed(2)}`);
  console.log(`  (CV = std/mean, 낮을수록 scene 내부 field 균일 = field zone 가설 부합)`);
  if (cvMean > 0.5) {
    console.log(`  → CV > 0.5: scene 내부 field 가 매우 불균일. **현재 scene 은 field zone 이 아님**. BM25 summary 기반 cluster 와 field map 이 따로 놀고 있다는 증거.`);
  } else if (cvMean > 0.3) {
    console.log(`  → CV 0.3~0.5: scene 와 field 가 부분 정렬.`);
  } else {
    console.log(`  → CV < 0.3: scene 과 field zone 거의 일치. 현재 BM25 scene 이 우연히 field 따라감.`);
  }

  // ─────────────────────────────────────────────────
  // (d) 현재 scene 경계에서 field intensity drop?
  //    같은 scene 인 인접 node vs 다른 scene 인 인접 node 의 edge weight 비교
  // ─────────────────────────────────────────────────
  console.log('\n═══ (d) Scene 경계에서 edge weight drop 여부 ═══');
  let sameSceneWeight = 0, sameSceneCount = 0;
  let diffSceneWeight = 0, diffSceneCount = 0;
  for (const e of edges) {
    const scA = nodeToScene.get(e.source);
    const scB = nodeToScene.get(e.target);
    if (!scA || !scB) continue;
    const w = e.weight ?? 1.0;
    if (scA === scB) { sameSceneWeight += w; sameSceneCount++; }
    else { diffSceneWeight += w; diffSceneCount++; }
  }
  const sameAvg = sameSceneWeight / Math.max(1, sameSceneCount);
  const diffAvg = diffSceneWeight / Math.max(1, diffSceneCount);
  console.log(`  same-scene edge avg weight: ${sameAvg.toFixed(2)}`);
  console.log(`  diff-scene edge avg weight: ${diffAvg.toFixed(2)}`);
  console.log(`  drop ratio: ${(diffAvg/sameAvg).toFixed(2)} (1.0 = drop 없음, < 1.0 = scene 경계에서 약해짐)`);
  if (diffAvg / sameAvg > 0.9) {
    console.log(`  → scene 경계가 edge weight 로 drop 안 만들어짐. 현재 scene 은 field 경계와 무관.`);
  }

  // ─────────────────────────────────────────────────
  // (e) Hot zones — top-10 field intensity nodes 의 scene 분포
  // ─────────────────────────────────────────────────
  console.log('\n═══ (e) Field intensity Top-10 node 와 그들의 scene 분포 ═══');
  const topFieldNodes = [...fieldIntensity.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  for (const [nodeId, intensity] of topFieldNodes) {
    const node = nodes.find((n) => n.id === nodeId);
    const scene = nodeToScene.get(nodeId);
    const sceneSize = scenes.find((s) => s.id === scene)?.shardIds.length ?? 0;
    console.log(`  intensity ${intensity.toFixed(1)} | node "${node?.label?.slice(0, 40) ?? '?'}" | scene ${scene?.slice(-8) ?? '?'} (${sceneSize} shards)`);
  }

  // 저장
  const outputDir = join(import.meta.dirname, '..', 'results', 'diagnose');
  mkdirSync(outputDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const outJson = join(outputDir, `study-field-intensity-${ts}.json`);
  writeFileSync(outJson, JSON.stringify({
    edgeWeightBuckets: Object.fromEntries(weightBuckets),
    intraSceneEdges, interSceneEdges, noSceneEdges,
    sceneCV: cvMean,
    sceneFieldStats,
    boundaryDropRatio: diffAvg / sameAvg,
    topFieldNodes: topFieldNodes.map(([id, v]) => ({
      nodeId: id, intensity: v,
      scene: nodeToScene.get(id),
      label: nodes.find((n) => n.id === id)?.label,
    })),
  }, null, 2));
  console.log(`\n💾 상세 결과: ${outJson}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
