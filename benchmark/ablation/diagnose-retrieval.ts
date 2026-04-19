#!/usr/bin/env tsx
/**
 * α retriever 진단 — ingest 후 각 질문에 대해 retrieval 결과와 prompt 크기만 측정.
 * API 호출 없음 — 검색 품질만 빠르게 확인.
 */

import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JsonStore } from '../../src/storage.js';
import { SpatialMemoryEngine } from '../../src/engine.js';
import { createAlphaRetriever } from './retrieval-alpha.js';
import { defaultPromptBuilder } from './prompt-variants.js';
import type { QAQuestion, SessionRecord } from './types.js';

interface Entry {
  question_id: string; question_type: string; question: string; answer: unknown;
  haystack_session_ids: string[]; haystack_dates?: string[];
  haystack_sessions: Array<Array<{ role: string; content: string }>>;
  answer_session_ids: string[];
}

async function main() {
  const args = process.argv.slice(2);
  const useSample = args.includes('--sample');
  const dataFile = useSample ? 'longmemeval_oracle_50.json' : 'longmemeval_oracle_sample.json';
  const dataPath = join(import.meta.dirname, '..', 'data', dataFile);
  const entries: Entry[] = JSON.parse(readFileSync(dataPath, 'utf8'));

  const questions: QAQuestion[] = [];
  const sessionMap = new Map<string, SessionRecord>();
  for (const e of entries) {
    let gt: string;
    if (typeof e.answer === 'string') gt = e.answer;
    else if (Array.isArray(e.answer)) gt = (e.answer as unknown[]).map(String).join(' | ');
    else if (e.answer == null) gt = '';
    else gt = String(e.answer);
    questions.push({
      id: e.question_id, type: e.question_type, question: e.question,
      groundTruth: gt, expectedSessionIds: e.answer_session_ids ?? [],
    });
    const ids = e.haystack_session_ids ?? [];
    const dates = e.haystack_dates ?? [];
    const haystacks = e.haystack_sessions ?? [];
    for (let i = 0; i < ids.length; i++) {
      if (sessionMap.has(ids[i])) continue;
      sessionMap.set(ids[i], {
        sessionId: ids[i], date: dates[i] ?? 'unknown',
        turns: (haystacks[i] ?? []).map((t) => ({ role: t.role === 'assistant' ? 'assistant' : 'user', content: t.content })),
      });
    }
  }
  const sessions = Array.from(sessionMap.values());
  console.log(`${questions.length}개 질문, ${sessions.length}개 세션`);

  const benchDir = join(tmpdir(), `dosi-diag-retr-${Date.now()}`);
  mkdirSync(benchDir, { recursive: true });
  writeFileSync(join(benchDir, 'graph.json'), JSON.stringify({ nodes: [], edges: [], domains: {} }));
  writeFileSync(join(benchDir, 'shards.json'), '[]');
  writeFileSync(join(benchDir, 'scenes.json'), '[]');
  const store = new JsonStore(benchDir);
  const engine = new SpatialMemoryEngine(store);

  console.log('\n=== Phase 1 ingest ===');
  const t0 = Date.now();
  const retr = await createAlphaRetriever(engine);
  await retr.ingest(sessions);
  console.log(`ingest 완료: ${((Date.now()-t0)/1000).toFixed(1)}s`);

  console.log('\n=== Phase 2 retrieval 진단 ===');
  const sessionsById = new Map(sessions.map((s) => [s.sessionId, s]));
  const stats = {
    totalQuestions: 0,
    zeroHits: 0,
    hitsAvg: 0,
    expectedCoverage: 0, // retrieved sessions 중 expected 포함 개수
    p0TokAvg: 0, p0TokMin: Infinity, p0TokMax: 0,
    p2bTokAvg: 0,
  };
  let totalHits = 0;
  let totalCovered = 0;
  let totalP0 = 0, totalP2 = 0;

  for (const q of questions) {
    stats.totalQuestions++;
    const result = await retr.retrieve(q, 5);
    totalHits += result.hits.length;
    if (result.hits.length === 0) stats.zeroHits++;

    // expected session ID 포함 체크
    const retrievedIds = new Set(result.hits.map((h) => h.sessionId));
    const covered = q.expectedSessionIds.filter((id) => retrievedIds.has(id)).length;
    totalCovered += covered;

    // prompt 크기 측정
    const ctx = {
      question: q, hits: result.hits, sessionsById,
      scenePromptInternal: result.scenePromptInternal,
      sceneSummaries: result.sceneSummaries, maxContextTokens: 4000,
    };
    const p0 = defaultPromptBuilder.build('P0', ctx);
    const p2b = defaultPromptBuilder.build('P2_beta', ctx);
    totalP0 += p0.tokenEstimate;
    totalP2 += p2b.tokenEstimate;
    stats.p0TokMin = Math.min(stats.p0TokMin, p0.tokenEstimate);
    stats.p0TokMax = Math.max(stats.p0TokMax, p0.tokenEstimate);
  }

  stats.hitsAvg = totalHits / stats.totalQuestions;
  stats.expectedCoverage = totalCovered / stats.totalQuestions;
  stats.p0TokAvg = totalP0 / stats.totalQuestions;
  stats.p2bTokAvg = totalP2 / stats.totalQuestions;

  console.log(`\n=== 결과 ===`);
  console.log(`질문 수        : ${stats.totalQuestions}`);
  console.log(`hits 0인 경우  : ${stats.zeroHits}  (${(100*stats.zeroHits/stats.totalQuestions).toFixed(1)}%)`);
  console.log(`평균 hits/q    : ${stats.hitsAvg.toFixed(2)}`);
  console.log(`expected 포함율 : ${stats.expectedCoverage.toFixed(2)} (평균 expected 세션이 retrieved에 들어간 개수)`);
  console.log(``);
  console.log(`P0 token 평균   : ${stats.p0TokAvg.toFixed(0)}  (min=${stats.p0TokMin}, max=${stats.p0TokMax})`);
  console.log(`P2β token 평균  : ${stats.p2bTokAvg.toFixed(0)}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
