#!/usr/bin/env tsx
/**
 * 구체 질문 1개를 넣어 resolveContext + searchShardsOnly 결과를 자세히 찍어본다.
 */

import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JsonStore } from '../../src/storage.js';
import { SpatialMemoryEngine } from '../../src/engine.js';
import { createAlphaRetriever } from './retrieval-alpha.js';
import type { SessionRecord } from './types.js';

interface Entry {
  question_id: string; question_type: string; question: string; answer: unknown;
  haystack_session_ids: string[]; haystack_dates?: string[];
  haystack_sessions: Array<Array<{ role: string; content: string }>>;
  answer_session_ids: string[];
}

async function main() {
  const dataPath = join(import.meta.dirname, '..', 'data', 'longmemeval_oracle_50.json');
  const entries: Entry[] = JSON.parse(readFileSync(dataPath, 'utf8'));

  // 특정 질문 선택 — 차의 첫 서비스 문제
  const target = entries.find((e) => e.question_id === 'gpt4_2655b836');
  if (!target) { console.error('target question not found'); process.exit(1); }
  console.log('Target Q:', target.question);
  console.log('Expected sessions:', target.answer_session_ids);
  console.log('Ground truth:', target.answer);

  const sessionMap = new Map<string, SessionRecord>();
  for (const e of entries) {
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

  // 정답 세션이 있는지 확인
  for (const sid of target.answer_session_ids) {
    const s = sessionMap.get(sid);
    console.log(`  expected session ${sid}: ${s ? 'FOUND, turns=' + s.turns.length + ', first user="' + s.turns.find((t) => t.role === 'user')?.content?.slice(0, 80) + '"' : 'MISSING'}`);
  }

  const benchDir = join(tmpdir(), `dosi-probe-${Date.now()}`);
  mkdirSync(benchDir, { recursive: true });
  writeFileSync(join(benchDir, 'graph.json'), JSON.stringify({ nodes: [], edges: [], domains: {} }));
  writeFileSync(join(benchDir, 'shards.json'), '[]');
  writeFileSync(join(benchDir, 'scenes.json'), '[]');
  const store = new JsonStore(benchDir);
  const engine = new SpatialMemoryEngine(store);
  const retr = await createAlphaRetriever(engine);
  await retr.ingest(sessions);

  console.log('\n=== searchShardsOnly (raw) ===');
  const raw = await engine.searchShardsOnly(target.question, 10);
  console.log(`raw hits: ${raw.length}`);
  for (const h of raw.slice(0, 5)) {
    const shard = store.getShards().find((s) => s.id === h.shardId);
    console.log(`  score=${h.score.toFixed(3)} shardId=${h.shardId.slice(0,30)} content="${shard?.content.slice(0, 80)}"`);
  }

  console.log('\n=== resolveContext ===');
  const ctx = await engine.resolveContext(target.question, 15);
  console.log(`relevantShards: ${ctx.relevantShards.length}`);
  for (const s of ctx.relevantShards.slice(0, 5)) {
    console.log(`  id=${s.id.slice(0,30)} content="${s.content.slice(0, 100)}"`);
  }

  console.log('\n=== alpha retriever retrieve ===');
  const alphaResult = await retr.retrieve({
    id: target.question_id, type: target.question_type, question: target.question,
    groundTruth: String(target.answer), expectedSessionIds: target.answer_session_ids,
  }, 5);
  console.log(`hits: ${alphaResult.hits.length}`);
  for (const h of alphaResult.hits) {
    const isExpected = target.answer_session_ids.includes(h.sessionId);
    console.log(`  ${isExpected ? '★' : ' '} sessionId=${h.sessionId} score=${h.score.toFixed(3)} shardIds=${h.dosiShardIds.length}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
