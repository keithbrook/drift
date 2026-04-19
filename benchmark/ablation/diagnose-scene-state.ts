#!/usr/bin/env tsx
/**
 * Diagnose-Scene-State — 현재 scene 저장층의 상태 측정.
 *
 * 질문:
 *   · 102 세션 인제스트 후 scene 몇 개 생성되는가
 *   · scene 크기 분포 (1:1 인지, 실제 clustering 되는지)
 *   · scene summary 품질 (같은 주제끼리 묶였는가)
 *   · cutoff 변경 효과 (BM25 overlap 0.3 → 0.15/0.1/0.05 sweep)
 *
 * 이 결과가 "scene 이 걸러낸 층 역할 못 한다" 가설 확인 + cutoff 재튜닝 근거.
 *
 * 사용:
 *   npx tsx benchmark/ablation/diagnose-scene-state.ts --sample
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JsonStore } from '../../src/storage.js';
import { SpatialMemoryEngine } from '../../src/engine.js';
import { createAlphaRetriever } from './retrieval-alpha.js';
import { inferDomain } from '../../src/chunker.js';
import type { SessionRecord, QAQuestion } from './types.js';

interface LongMemEvalEntry {
  question_id: string; question_type: string; question: string; answer: unknown;
  haystack_session_ids: string[]; haystack_dates?: string[];
  haystack_sessions: Array<Array<{ role: string; content: string }>>;
  answer_session_ids: string[];
}

function parseLongMemEval(entries: LongMemEvalEntry[]) {
  const sessionMap = new Map<string, SessionRecord>();
  const questions: QAQuestion[] = [];
  for (const e of entries) {
    let gt: string;
    if (typeof e.answer === 'string') gt = e.answer;
    else if (Array.isArray(e.answer)) gt = (e.answer as unknown[]).map(String).join(' | ');
    else gt = e.answer == null ? '' : String(e.answer);
    questions.push({
      id: e.question_id, type: e.question_type, question: e.question,
      groundTruth: gt, expectedSessionIds: e.answer_session_ids ?? [],
    });
    const ids = e.haystack_session_ids ?? [];
    const dates = e.haystack_dates ?? [];
    for (let i = 0; i < ids.length; i++) {
      if (sessionMap.has(ids[i])) continue;
      sessionMap.set(ids[i], {
        sessionId: ids[i], date: dates[i] ?? 'unknown',
        turns: (e.haystack_sessions[i] ?? []).map((t) => ({
          role: t.role === 'assistant' ? 'assistant' : 'user', content: t.content,
        })),
      });
    }
  }
  return { questions, sessions: Array.from(sessionMap.values()) };
}

async function main() {
  const args = process.argv.slice(2);
  const useSample = args.includes('--sample');
  const dataFile = useSample ? 'longmemeval_oracle_50.json' : 'longmemeval_oracle_sample.json';
  const dataPath = join(import.meta.dirname, '..', 'data', dataFile);
  const entries: LongMemEvalEntry[] = JSON.parse(readFileSync(dataPath, 'utf8'));
  const { questions, sessions } = parseLongMemEval(entries);

  console.log('═══════════════════════════════════════════════════');
  console.log('🎬 Diagnose-Scene-State');
  console.log('═══════════════════════════════════════════════════');
  console.log(`  데이터: ${dataFile} · ${questions.length}Q / ${sessions.length}S`);

  // 현재 default (cutoff 0.3) 으로 인제스트
  const benchDir = join(tmpdir(), `dosi-scene-${Date.now()}`);
  mkdirSync(benchDir, { recursive: true });
  writeFileSync(join(benchDir, 'graph.json'), JSON.stringify({ nodes: [], edges: [], domains: {} }));
  writeFileSync(join(benchDir, 'shards.json'), '[]');
  writeFileSync(join(benchDir, 'scenes.json'), '[]');
  const store = new JsonStore(benchDir);
  const engine = new SpatialMemoryEngine(store);
  engine.setDistrictMode('off');
  const retr = await createAlphaRetriever(engine);
  await retr.ingest(sessions);

  const scenes = engine['store'].getScenes();
  const shards = engine['store'].getShards();

  console.log('\n═══ Scene 개수 & 1:1 비율 (default cutoff 0.3) ═══');
  console.log(`  scenes: ${scenes.length} · shards: ${shards.length}`);
  console.log(`  ratio: ${(scenes.length / shards.length).toFixed(3)} (1.0 = 완전 1:1, 낮을수록 묶임)`);

  // scene 크기 분포
  const sizeBucket = new Map<number, number>(); // shardCount → scene 개수
  let multiSceneShards = 0;
  let maxSize = 0;
  const sceneSizes: number[] = [];
  for (const sc of scenes) {
    const size = sc.shardIds.length;
    sceneSizes.push(size);
    sizeBucket.set(size, (sizeBucket.get(size) ?? 0) + 1);
    if (size > 1) multiSceneShards += size;
    if (size > maxSize) maxSize = size;
  }
  sceneSizes.sort((a, b) => a - b);

  console.log('\n═══ Scene 크기 분포 ═══');
  console.log(`| shards in scene | scene 개수 |`);
  console.log(`|---|---|`);
  const sortedSizes = Array.from(sizeBucket.entries()).sort((a, b) => a[0] - b[0]);
  for (const [sz, cnt] of sortedSizes) {
    console.log(`| ${sz} | ${cnt} |`);
  }
  console.log(`  singleton ratio: ${((sizeBucket.get(1) ?? 0) / scenes.length * 100).toFixed(1)}%`);
  console.log(`  median size: ${sceneSizes[Math.floor(sceneSizes.length / 2)]}`);
  console.log(`  max size: ${maxSize}`);

  // scene summary 샘플
  console.log('\n═══ Scene summary 샘플 (크기 큰 순 5 개) ═══');
  const topScenes = [...scenes].sort((a, b) => b.shardIds.length - a.shardIds.length).slice(0, 5);
  for (const sc of topScenes) {
    const summary = sc.summary.length > 80 ? sc.summary.slice(0, 80) + '…' : sc.summary;
    console.log(`  [${sc.shardIds.length} shards] ${summary}`);
  }
  if (maxSize === 1) {
    console.log('  (모든 scene 이 1 shard 만 포함 — 사실상 1:1)');
  }

  // cutoff 를 바꿔 재인제스트 시뮬레이션 (코드 수정 없이, findOrCreateScene 로직 복제)
  console.log('\n═══ Cutoff 재튜닝 시뮬레이션 (코드 독립적 추정) ═══');
  console.log('  가정: shard content + query 의 BM25 overlap 이 cutoff 초과 시 기존 scene 편입');
  const tokenize = (text: string) => text.toLowerCase().replace(/[^\w\s]/g, ' ').split(/\s+/).filter((t) => t.length > 1);
  const cutoffs = [0.3, 0.2, 0.15, 0.1, 0.05, 0.02];
  for (const cutoff of cutoffs) {
    const sceneSim: Array<{ tokens: Set<string>; shardIds: string[] }> = [];
    for (let i = 0; i < sessions.length; i++) {
      const shardId = shards[i]?.id;
      if (!shardId) continue;
      const s = sessions[i];
      const content = s.turns.map((t) => t.content).join(' ').slice(0, 4000);
      const query = s.turns.filter((t) => t.role === 'user').slice(0, 3).map((t) => t.content).join(' ').slice(0, 200);
      const qTokens = tokenize(query + ' ' + content.slice(0, 200));
      let bestIdx = -1, bestScore = 0;
      for (let j = 0; j < sceneSim.length; j++) {
        let overlap = 0;
        for (const t of qTokens) if (sceneSim[j].tokens.has(t)) overlap++;
        const score = qTokens.length > 0 ? overlap / qTokens.length : 0;
        if (score > bestScore && score > cutoff) { bestScore = score; bestIdx = j; }
      }
      if (bestIdx >= 0) {
        sceneSim[bestIdx].shardIds.push(shardId);
        for (const t of qTokens) sceneSim[bestIdx].tokens.add(t);
      } else {
        sceneSim.push({ tokens: new Set(qTokens), shardIds: [shardId] });
      }
    }
    const sizes = sceneSim.map((sc) => sc.shardIds.length).sort((a, b) => b - a);
    const singletons = sizes.filter((s) => s === 1).length;
    const biggest = sizes[0] ?? 0;
    console.log(`  cutoff ${cutoff.toFixed(2)}: scenes ${sceneSim.length} · singletons ${singletons} (${(singletons / sceneSim.length * 100).toFixed(0)}%) · max ${biggest} · top3 ${sizes.slice(0, 3).join('/')}`);
  }

  // 기대 세션 동일 scene 여부 (category별)
  console.log('\n═══ 기대 세션의 scene 동거 여부 (현재 cutoff 0.3) ═══');
  const sessionToShard = new Map<string, string>();
  for (let i = 0; i < sessions.length; i++) {
    if (shards[i]) sessionToShard.set(sessions[i].sessionId, shards[i].id);
  }
  const shardToScene = new Map<string, string>();
  for (const sc of scenes) {
    for (const sid of sc.shardIds) shardToScene.set(sid, sc.id);
  }
  console.log(`| category | multi-expected N | same-scene% | span scenes avg |`);
  console.log(`|---|---|---|---|`);
  const byCat = new Map<string, QAQuestion[]>();
  for (const q of questions) {
    if (!byCat.has(q.type)) byCat.set(q.type, []);
    byCat.get(q.type)!.push(q);
  }
  for (const [cat, qs] of [...byCat.entries()].sort()) {
    const multi = qs.filter((q) => q.expectedSessionIds.length >= 2);
    if (multi.length === 0) { console.log(`| ${cat} | 0 | — | — |`); continue; }
    let same = 0, spanSum = 0;
    for (const q of multi) {
      const scSet = new Set<string>();
      for (const sid of q.expectedSessionIds) {
        const shId = sessionToShard.get(sid);
        const sc = shId ? shardToScene.get(shId) : undefined;
        if (sc) scSet.add(sc);
      }
      if (scSet.size === 1) same++;
      spanSum += scSet.size;
    }
    console.log(`| ${cat} | ${multi.length} | ${(same / multi.length * 100).toFixed(1)}% | ${(spanSum / multi.length).toFixed(2)} |`);
  }

  // 저장
  const outputDir = join(import.meta.dirname, '..', 'results', 'diagnose');
  mkdirSync(outputDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const outJson = join(outputDir, `scene-state-${ts}.json`);
  writeFileSync(outJson, JSON.stringify({
    defaultCutoff: { scenes: scenes.length, shards: shards.length, sizeBucket: [...sizeBucket.entries()] },
    topScenes: topScenes.map((sc) => ({ id: sc.id, size: sc.shardIds.length, summary: sc.summary })),
  }, null, 2));
  console.log(`\n💾 상세 결과: ${outJson}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
