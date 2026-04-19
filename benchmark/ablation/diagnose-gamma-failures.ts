#!/usr/bin/env tsx
/**
 * Diagnose-Gamma-Failures — γ (scene scope + query-rerank) 의 효과 분해.
 *
 * 질문:
 *   (1) γ 가 개선한 질문들은 어떤 패턴인가?
 *   (2) γ 가 regress 시킨 질문 (있다면) 은 왜 그런가?
 *   (3) 여전히 실패한 질문은 구조적으로 왜 안 풀리는가?
 *       (expected scene 이 scope 안에 있었는가? 없었으면 BM25 가 seed 에서 scene 을 못 찾은 것.)
 *
 * 사용:
 *   npx tsx benchmark/ablation/diagnose-gamma-failures.ts --sample --topk 5
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JsonStore } from '../../src/storage.js';
import { SpatialMemoryEngine } from '../../src/engine.js';
import { createAlphaRetriever } from './retrieval-alpha.js';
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
        turns: (e.haystack_sessions[i] ?? []).map((t) => ({ role: t.role === 'assistant' ? 'assistant' : 'user', content: t.content })),
      });
    }
  }
  return { questions, sessions: Array.from(sessionMap.values()) };
}

async function main() {
  const args = process.argv.slice(2);
  const useSample = args.includes('--sample');
  const topKArg = args.indexOf('--topk');
  const topK = topKArg >= 0 ? parseInt(args[topKArg + 1], 10) : 5;

  const dataFile = useSample ? 'longmemeval_oracle_50.json' : 'longmemeval_oracle_sample.json';
  const dataPath = join(import.meta.dirname, '..', 'data', dataFile);
  const entries: LongMemEvalEntry[] = JSON.parse(readFileSync(dataPath, 'utf8'));
  const { questions, sessions } = parseLongMemEval(entries);

  console.log('═══════════════════════════════════════════════════');
  console.log('🔎 Diagnose-Gamma-Failures');
  console.log('═══════════════════════════════════════════════════');
  console.log(`  데이터: ${dataFile} · ${questions.length}Q / ${sessions.length}S · topK ${topK}`);

  // 한 엔진에서 handoff 모드만 토글
  const benchDir = join(tmpdir(), `dosi-gamma-fail-${Date.now()}`);
  mkdirSync(benchDir, { recursive: true });
  writeFileSync(join(benchDir, 'graph.json'), JSON.stringify({ nodes: [], edges: [], domains: {} }));
  writeFileSync(join(benchDir, 'shards.json'), '[]');
  writeFileSync(join(benchDir, 'scenes.json'), '[]');
  const store = new JsonStore(benchDir);
  const engine = new SpatialMemoryEngine(store);
  engine.setDistrictMode('off');
  engine.setScenePropagation('off');

  const retrAll = await createAlphaRetriever(engine, { name: 'all', handoffMode: 'all' });
  await retrAll.ingest(sessions);

  const retrGamma = await createAlphaRetriever(engine, { name: 'gamma', handoffMode: 'gamma' });
  // ingest 는 idempotent 로 skip (엔진에 이미 shard 있음)
  await retrGamma.ingest(sessions);

  // sessionId → shardId 매핑 복원
  const shards = engine['store'].getShards();
  const sessionToShard = new Map<string, string>();
  for (let i = 0; i < sessions.length; i++) {
    if (shards[i]) sessionToShard.set(sessions[i].sessionId, shards[i].id);
  }
  const shardToSession = new Map<string, string>();
  for (const [sid, shid] of sessionToShard) shardToSession.set(shid, sid);

  // scene 매핑 (shard → scene)
  const allScenes = engine['store'].getScenes();
  const shardToScene = new Map<string, string>();
  for (const sc of allScenes) for (const sid of sc.shardIds) shardToScene.set(sid, sc.id);

  interface PerQ {
    qid: string; qtype: string;
    expected: string[];
    retrievedAll: string[]; retrievedGamma: string[];
    hit5All: boolean; hit5Gamma: boolean;
    rank1All: string | null; rank1Gamma: string | null;
    expectedScenes: string[];
    allSeedScenes: string[];
    gammaScope: string[]; // activated scenes scope
  }

  const results: PerQ[] = [];
  for (const q of questions) {
    const [resAll, resGamma] = await Promise.all([
      retrAll.retrieve(q, topK),
      retrGamma.retrieve(q, topK),
    ]);
    const expectedSet = new Set(q.expectedSessionIds);
    const allHits = resAll.hits.map((h) => h.sessionId);
    const gammaHits = resGamma.hits.map((h) => h.sessionId);

    // expected 의 scene 들
    const expectedScenes = q.expectedSessionIds
      .map((sid) => shardToScene.get(sessionToShard.get(sid) ?? '') ?? '')
      .filter((s) => s !== '');

    // all 의 seed 가 활성화한 scene (top-5 retrieved 의 anchor scene)
    const allSeedScenes = new Set<string>();
    for (const h of allHits) {
      const shId = sessionToShard.get(h);
      const scId = shId ? shardToScene.get(shId) : undefined;
      if (scId) allSeedScenes.add(scId);
    }

    // γ 경우 scope = 동일 로직 (scene propagation off 상태에선 seed scene 이 곧 scope)
    const gammaScope = new Set<string>(allSeedScenes);

    results.push({
      qid: q.id, qtype: q.type,
      expected: q.expectedSessionIds,
      retrievedAll: allHits, retrievedGamma: gammaHits,
      hit5All: allHits.some((s) => expectedSet.has(s)),
      hit5Gamma: gammaHits.some((s) => expectedSet.has(s)),
      rank1All: allHits[0] ?? null, rank1Gamma: gammaHits[0] ?? null,
      expectedScenes,
      allSeedScenes: Array.from(allSeedScenes),
      gammaScope: Array.from(gammaScope),
    });
  }

  // 분류
  const improved = results.filter((r) => !r.hit5All && r.hit5Gamma);
  const regressed = results.filter((r) => r.hit5All && !r.hit5Gamma);
  const bothHit = results.filter((r) => r.hit5All && r.hit5Gamma);
  const bothMiss = results.filter((r) => !r.hit5All && !r.hit5Gamma);
  const rank1Changed = results.filter((r) => r.rank1All !== r.rank1Gamma);

  console.log('\n═══ hit@5 변화 분류 ═══');
  console.log(`| classification | count |`);
  console.log(`|---|---|`);
  console.log(`| both hit (둘 다 성공) | ${bothHit.length} |`);
  console.log(`| improved (γ 만 성공) | ${improved.length} |`);
  console.log(`| regressed (all 만 성공) | ${regressed.length} |`);
  console.log(`| both miss (둘 다 실패) | ${bothMiss.length} |`);
  console.log(`| (rank-1 만 바뀐 q) | ${rank1Changed.length} |`);

  // Improved 상세
  if (improved.length > 0) {
    console.log('\n═══ γ 가 새로 푼 질문들 (improved) ═══');
    for (const r of improved) {
      console.log(`  [${r.qtype}] ${r.qid}`);
      console.log(`    expected sessions: ${r.expected.slice(0, 3).join(', ')}${r.expected.length > 3 ? ' …' : ''}`);
      console.log(`    expected scenes:   ${r.expectedScenes.slice(0, 3).join(', ')}`);
      console.log(`    all retrieved:     ${r.retrievedAll.slice(0, 3).join(', ')}`);
      console.log(`    γ retrieved:       ${r.retrievedGamma.slice(0, 3).join(', ')}`);
    }
  }

  // Regressed 상세
  if (regressed.length > 0) {
    console.log('\n═══ γ 가 놓친 질문들 (regressed) ═══');
    for (const r of regressed) {
      console.log(`  [${r.qtype}] ${r.qid}`);
      console.log(`    expected: ${r.expected.slice(0, 3).join(', ')}`);
      console.log(`    all 이 찾은 것: ${r.retrievedAll.slice(0, 3).join(', ')}`);
      console.log(`    γ 가 찾은 것:  ${r.retrievedGamma.slice(0, 3).join(', ')}`);
    }
  }

  // Rank-1 만 바뀐 경우 (hit@5 동일이지만 순위 개선 = MRR 기여)
  console.log('\n═══ rank-1 순위 변화 (hit@5 동일, MRR 만 바뀜) ═══');
  console.log(`  총 ${rank1Changed.length} 건`);
  const rank1HitAll = rank1Changed.filter((r) => r.expected.includes(r.rank1All ?? '')).length;
  const rank1HitGamma = rank1Changed.filter((r) => r.expected.includes(r.rank1Gamma ?? '')).length;
  console.log(`  rank-1 expected hit: all=${rank1HitAll}, γ=${rank1HitGamma}`);

  // Both miss — 구조 분석
  if (bothMiss.length > 0) {
    console.log('\n═══ 두 모드 모두 실패 — 구조 분석 ═══');
    for (const r of bothMiss) {
      const expInScope = r.expectedScenes.some((s) => r.gammaScope.includes(s));
      console.log(`  [${r.qtype}] ${r.qid}`);
      console.log(`    expected scenes in γ scope? ${expInScope ? 'YES (retrieval 이 순위 낮음)' : 'NO (seed 가 엉뚱한 scene 감지)'}`);
      console.log(`    expected: ${r.expected.slice(0, 3).join(', ')}`);
      console.log(`    retrieved: ${r.retrievedAll.slice(0, 3).join(', ')}`);
    }

    // 집계
    const expInScopeCount = bothMiss.filter((r) => r.expectedScenes.some((s) => r.gammaScope.includes(s))).length;
    const expOutScopeCount = bothMiss.length - expInScopeCount;
    console.log(`\n  집계: both miss ${bothMiss.length} 중 `);
    console.log(`    · expected scene ∈ γ scope (reachable, BM25 가 순위 낮음): ${expInScopeCount}`);
    console.log(`    · expected scene ∉ γ scope (unreachable, seed scene 자체 miss): ${expOutScopeCount}`);
  }

  // 저장
  const outputDir = join(import.meta.dirname, '..', 'results', 'diagnose');
  mkdirSync(outputDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const outJson = join(outputDir, `gamma-failures-${ts}.json`);
  writeFileSync(outJson, JSON.stringify({ improved, regressed, bothMiss, rank1Changed }, null, 2));
  console.log(`\n💾 상세 결과: ${outJson}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
