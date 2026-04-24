#!/usr/bin/env tsx
/**
 * Study-Field-Embedding (F2) — shard-pair BGE cosine edge + threshold clustering.
 *
 * ARCHITECTURE §15.8 F1 pilot 재시도:
 *   F1 실패 원인 = "IDF 가중 + weighted LPA 로 부족, embedding similarity edge 필요"
 *   2026-04-19 Stage 1 (C) 로 BGE-large-en-v1.5 backbone 확보 → F2 재시도 가능.
 *
 * 접근:
 *   1. 각 shard 를 BGE 로 embedding → 1024 dim vector
 *   2. shard-pair cosine similarity 매트릭스
 *   3. threshold sweep (cos ≥ 0.30 · 0.40 · 0.50 · 0.60 · 0.70)
 *   4. connected components (threshold 이상 edge 로만)
 *   5. 기존 BM25 scene vs embedding scene 비교
 *
 * 평가:
 *   - scene 수 분포 (BM25 22 scene 대비 embedding 은 얼마나?)
 *   - intra-scene coherence (같은 scene 내 shard 평균 cos)
 *   - inter-scene separation (scene 간 평균 cos)
 *   - 기존 BM25 scene 의 Component 1 (93/102 shards) 해소 여부
 *
 * 사용:
 *   npx tsx benchmark/ablation/study-field-embedding.ts --sample
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JsonStore } from '../../src/storage.js';
import { SpatialMemoryEngine } from '../../src/engine.js';
import { createAlphaRetriever } from './retrieval-alpha.js';
import { embed, cosineSimilarity, getActiveEmbeddingModel } from '../../src/embedding.js';
import type { SessionRecord } from './types.js';

interface LongMemEvalEntry {
  haystack_session_ids: string[];
  haystack_dates?: string[];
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
        sessionId: ids[i],
        date: dates[i] ?? 'unknown',
        turns: (e.haystack_sessions[i] ?? []).map((t) => ({
          role: t.role === 'assistant' ? 'assistant' : 'user',
          content: t.content,
        })),
      });
    }
  }
  const sessions = Array.from(sessionMap.values());

  console.log('═══════════════════════════════════════════════════');
  console.log('🧲 Study-Field-Embedding (F2) — BGE-based scene formation');
  console.log('═══════════════════════════════════════════════════');
  console.log(`  데이터: ${dataFile} · ${sessions.length} 세션`);

  const benchDir = join(tmpdir(), `dosi-field-emb-${Date.now()}`);
  mkdirSync(benchDir, { recursive: true });
  writeFileSync(join(benchDir, 'graph.json'), JSON.stringify({ nodes: [], edges: [], domains: {} }));
  writeFileSync(join(benchDir, 'shards.json'), '[]');
  writeFileSync(join(benchDir, 'scenes.json'), '[]');
  const store = new JsonStore(benchDir);
  const engine = new SpatialMemoryEngine(store);
  engine.setDistrictMode('off');
  const retr = await createAlphaRetriever(engine);
  await retr.ingest(sessions);

  const shards = engine['store'].getShards();
  const bm25Scenes = engine['store'].getScenes();
  const shardToBm25Scene = new Map<string, string>();
  for (const sc of bm25Scenes) for (const sid of sc.shardIds) shardToBm25Scene.set(sid, sc.id);

  console.log(`  · 현재 embedding 모델: ${getActiveEmbeddingModel() || '(로드 전)'}`);
  console.log(`  · shards: ${shards.length} · BM25 scenes: ${bm25Scenes.length}`);

  // 1. shard embedding 생성 (content 로)
  console.log('\n─ shard 임베딩 중 (BGE) ─');
  const t0 = Date.now();
  const shardVecs = new Map<string, Float32Array>();
  for (let i = 0; i < shards.length; i++) {
    const s = shards[i];
    // content 첫 1500자 (embedding token cap 512 내외)
    const text = s.content.slice(0, 1500);
    const vec = await embed(text);
    shardVecs.set(s.id, vec);
    if ((i + 1) % 20 === 0) {
      console.log(`  ${i + 1}/${shards.length} (${(Date.now() - t0) / 1000}s)`);
    }
  }
  console.log(`  ✓ ${shards.length}개 shard 임베딩 완료 · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(`  · 모델: ${getActiveEmbeddingModel()}`);

  // 2. pair-wise cosine 매트릭스 (상삼각만)
  console.log('\n─ pair-wise cosine 계산 ─');
  const pairs: Array<{ a: string; b: string; cos: number }> = [];
  for (let i = 0; i < shards.length; i++) {
    for (let j = i + 1; j < shards.length; j++) {
      const vA = shardVecs.get(shards[i].id)!;
      const vB = shardVecs.get(shards[j].id)!;
      pairs.push({ a: shards[i].id, b: shards[j].id, cos: cosineSimilarity(vA, vB) });
    }
  }
  pairs.sort((a, b) => b.cos - a.cos);
  console.log(`  ✓ ${pairs.length} pair 계산 · top cosine: ${pairs[0]?.cos.toFixed(3)} · bottom: ${pairs[pairs.length - 1]?.cos.toFixed(3)}`);

  // cosine 분포 요약
  const bucketize = (v: number) => Math.floor(v * 10) / 10;
  const bucketCount = new Map<number, number>();
  for (const p of pairs) {
    const b = bucketize(p.cos);
    bucketCount.set(b, (bucketCount.get(b) ?? 0) + 1);
  }
  console.log('\n  cosine 분포 (bucketed):');
  for (let b = 9; b >= 0; b--) {
    const v = b / 10;
    const count = bucketCount.get(v) ?? 0;
    const bar = '█'.repeat(Math.min(50, Math.floor(count / 20)));
    console.log(`    ≥ ${v.toFixed(1)} : ${count.toString().padStart(5)} ${bar}`);
  }

  // 3. threshold sweep — 각 threshold 에서 connected components 계산
  const thresholds = [0.30, 0.40, 0.50, 0.60, 0.70, 0.80];
  console.log('\n═══ Threshold sweep · cosine ≥ τ 인 edge 로 community 형성 ═══');
  console.log(`| τ    | edges | components | largest | singletons |`);
  console.log(`|---|---|---|---|---|`);

  const results: Array<{
    threshold: number;
    edges: number;
    components: number;
    largest: number;
    singletons: number;
    assignments: Map<string, number>;
  }> = [];

  for (const τ of thresholds) {
    // Union-Find
    const parent = new Map<string, string>();
    for (const s of shards) parent.set(s.id, s.id);
    const find = (x: string): string => {
      let r = x;
      while (parent.get(r) !== r) r = parent.get(r)!;
      // path compression
      let cur = x;
      while (parent.get(cur) !== r) {
        const next = parent.get(cur)!;
        parent.set(cur, r);
        cur = next;
      }
      return r;
    };
    const union = (a: string, b: string) => {
      const ra = find(a), rb = find(b);
      if (ra !== rb) parent.set(ra, rb);
    };
    let edgeCount = 0;
    for (const p of pairs) {
      if (p.cos < τ) break; // pairs 는 내림차순
      union(p.a, p.b);
      edgeCount++;
    }
    const sizes = new Map<string, number>();
    const assignment = new Map<string, number>();
    const rootToIdx = new Map<string, number>();
    let nextIdx = 0;
    for (const s of shards) {
      const r = find(s.id);
      sizes.set(r, (sizes.get(r) ?? 0) + 1);
      if (!rootToIdx.has(r)) {
        rootToIdx.set(r, nextIdx++);
      }
      assignment.set(s.id, rootToIdx.get(r)!);
    }
    const sizeArr = Array.from(sizes.values()).sort((a, b) => b - a);
    const singletons = sizeArr.filter((s) => s === 1).length;
    const largest = sizeArr[0] ?? 0;
    results.push({
      threshold: τ,
      edges: edgeCount,
      components: sizes.size,
      largest,
      singletons,
      assignments: assignment,
    });
    console.log(`| ${τ.toFixed(2)} | ${edgeCount.toString().padStart(5)} | ${sizes.size.toString().padStart(10)} | ${largest.toString().padStart(7)} | ${singletons.toString().padStart(10)} |`);
  }

  // 4. 비교 — 각 threshold 의 scene 과 BM25 scene 의 overlap 분석
  console.log('\n═══ BM25 vs Embedding scene — 가장 유망한 threshold 분석 ═══');
  // sweet spot: singletons 적고, largest < 30, components 사이즈 고른 것
  const sweet = results.find((r) => r.largest < 30 && r.singletons < shards.length * 0.5) ?? results[2];
  console.log(`\n선택 threshold: ${sweet.threshold} (components=${sweet.components}, largest=${sweet.largest}, singletons=${sweet.singletons})`);

  // coherence 비교 — 같은 embedding cluster 내 평균 cosine vs 전체 평균
  const allCos = pairs.reduce((s, p) => s + p.cos, 0) / pairs.length;
  console.log(`  · 전체 평균 cosine: ${allCos.toFixed(3)}`);

  let intraSum = 0, intraCount = 0;
  let interSum = 0, interCount = 0;
  for (const p of pairs) {
    const ca = sweet.assignments.get(p.a);
    const cb = sweet.assignments.get(p.b);
    if (ca === cb) { intraSum += p.cos; intraCount++; }
    else { interSum += p.cos; interCount++; }
  }
  const intraAvg = intraCount > 0 ? intraSum / intraCount : 0;
  const interAvg = interCount > 0 ? interSum / interCount : 0;
  console.log(`  · embedding cluster · intra-cluster 평균 cos: ${intraAvg.toFixed(3)} (${intraCount} pair)`);
  console.log(`  · embedding cluster · inter-cluster 평균 cos: ${interAvg.toFixed(3)} (${interCount} pair)`);
  console.log(`  · separation ratio (intra/inter): ${(intraAvg / Math.max(interAvg, 1e-6)).toFixed(2)}  ← 높을수록 clustering 품질 ↑`);

  // BM25 scene 도 같은 방식으로
  let bm25IntraSum = 0, bm25IntraCount = 0;
  let bm25InterSum = 0, bm25InterCount = 0;
  for (const p of pairs) {
    const sa = shardToBm25Scene.get(p.a);
    const sb = shardToBm25Scene.get(p.b);
    if (!sa || !sb) continue;
    if (sa === sb) { bm25IntraSum += p.cos; bm25IntraCount++; }
    else { bm25InterSum += p.cos; bm25InterCount++; }
  }
  const bm25IntraAvg = bm25IntraCount > 0 ? bm25IntraSum / bm25IntraCount : 0;
  const bm25InterAvg = bm25InterCount > 0 ? bm25InterSum / bm25InterCount : 0;
  console.log(`\n  · BM25 scene · intra 평균 cos: ${bm25IntraAvg.toFixed(3)} (${bm25IntraCount} pair)`);
  console.log(`  · BM25 scene · inter 평균 cos: ${bm25InterAvg.toFixed(3)} (${bm25InterCount} pair)`);
  console.log(`  · BM25 separation ratio: ${(bm25IntraAvg / Math.max(bm25InterAvg, 1e-6)).toFixed(2)}`);

  console.log('\n═══ 결론 ═══');
  if (intraAvg / Math.max(interAvg, 1e-6) > bm25IntraAvg / Math.max(bm25InterAvg, 1e-6)) {
    console.log(`  ✅ Embedding clustering 이 BM25 scene 보다 응집도 ↑ — Phase IV 로 진입 가치.`);
    console.log(`      (embedding intra/inter = ${(intraAvg / interAvg).toFixed(2)} vs BM25 = ${(bm25IntraAvg / bm25InterAvg).toFixed(2)})`);
  } else {
    console.log(`  ⚠ Embedding clustering 이 BM25 대비 개선 없음 — BM25 baseline 유지.`);
  }

  // 결과 저장
  const resultsDir = join(import.meta.dirname, '..', 'results', 'study');
  mkdirSync(resultsDir, { recursive: true });
  const outPath = join(resultsDir, `field-embedding-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(outPath, JSON.stringify({
    embeddingModel: getActiveEmbeddingModel(),
    dataFile,
    shardCount: shards.length,
    bm25SceneCount: bm25Scenes.length,
    pairCount: pairs.length,
    cosineDistribution: Object.fromEntries(bucketCount),
    thresholdSweep: results.map((r) => ({
      threshold: r.threshold,
      edges: r.edges,
      components: r.components,
      largest: r.largest,
      singletons: r.singletons,
    })),
    sweetSpot: {
      threshold: sweet.threshold,
      intraAvgCos: intraAvg,
      interAvgCos: interAvg,
      separationRatio: intraAvg / Math.max(interAvg, 1e-6),
    },
    bm25Baseline: {
      intraAvgCos: bm25IntraAvg,
      interAvgCos: bm25InterAvg,
      separationRatio: bm25IntraAvg / Math.max(bm25InterAvg, 1e-6),
    },
  }, null, 2));
  console.log(`\n💾 결과 저장: ${outPath}`);
}

main().catch((e) => {
  console.error('❌ 실행 실패:', e);
  process.exit(1);
});
