#!/usr/bin/env tsx
/** 한 질문에 대해 P0 / P1 / P2β prompt 를 실제로 렌더해 샘플로 보기. */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JsonStore } from '../../src/storage.js';
import { SpatialMemoryEngine } from '../../src/engine.js';
import { createAlphaRetriever } from './retrieval-alpha.js';
import { defaultPromptBuilder } from './prompt-variants.js';
import type { SessionRecord } from './types.js';

async function main() {
  const dataPath = join(import.meta.dirname, '..', 'data', 'longmemeval_oracle_50.json');
  const entries: any[] = JSON.parse(readFileSync(dataPath, 'utf8'));
  const target = entries.find((e) => e.question_type === 'single-session-preference') ?? entries[0];
  console.log('Q type:', target.question_type, '·', target.question);
  console.log('GT:', target.answer);
  console.log('');

  const sessionMap = new Map<string, SessionRecord>();
  for (const e of entries) {
    const ids = e.haystack_session_ids ?? [];
    const dates = e.haystack_dates ?? [];
    const haystacks = e.haystack_sessions ?? [];
    for (let i = 0; i < ids.length; i++) {
      if (sessionMap.has(ids[i])) continue;
      sessionMap.set(ids[i], {
        sessionId: ids[i], date: dates[i] ?? 'unknown',
        turns: (haystacks[i] ?? []).map((t: any) => ({ role: t.role === 'assistant' ? 'assistant' : 'user', content: t.content })),
      });
    }
  }
  const sessions = Array.from(sessionMap.values());

  const benchDir = join(tmpdir(), `dosi-sample-${Date.now()}`);
  mkdirSync(benchDir, { recursive: true });
  writeFileSync(join(benchDir, 'graph.json'), JSON.stringify({ nodes: [], edges: [], domains: {} }));
  writeFileSync(join(benchDir, 'shards.json'), '[]');
  writeFileSync(join(benchDir, 'scenes.json'), '[]');
  const mode = (process.env.DOSI_DISTRICT_MODE as 'off' | 'similarity' | 'urban_plan') ?? 'urban_plan';
  const store = new JsonStore(benchDir);
  const engine = new SpatialMemoryEngine(store);
  engine.setDistrictMode(mode);
  console.log(`DistrictMode: ${mode}`);
  const retr = await createAlphaRetriever(engine);
  await retr.ingest(sessions);

  const result = await retr.retrieve({
    id: target.question_id, type: target.question_type,
    question: target.question,
    groundTruth: String(target.answer),
    expectedSessionIds: target.answer_session_ids,
  }, 5);

  console.log('=== SpatialHint.activeStreets[0] ===');
  const top = result.scenePromptInternal?.spatialHints.activeStreets[0];
  console.log('streetId:', top?.streetId?.slice(0, 30));
  console.log('memberNodeLabels:', top?.memberNodeLabels);
  console.log('');
  console.log('=== SpatialHint.activeDistrictUnits ===');
  for (const u of result.scenePromptInternal?.spatialHints.activeDistrictUnits ?? []) {
    console.log(` · ${u.districtId} (domain=${u.domain}, stability=${u.characterStability.toFixed(2)}, shards=${u.shardCount})`);
    console.log(`   character: ${u.character}`);
  }
  console.log('');

  const sessionsById = new Map(sessions.map((s) => [s.sessionId, s]));
  const ctx = {
    question: { id: target.question_id, type: target.question_type, question: target.question, groundTruth: String(target.answer), expectedSessionIds: target.answer_session_ids },
    hits: result.hits, sessionsById,
    scenePromptInternal: result.scenePromptInternal,
    sceneSummaries: result.sceneSummaries, maxContextTokens: 4000,
  };

  console.log('=== P2β prompt (Memory Context 일부) ===');
  const p2b = defaultPromptBuilder.build('P2_beta', ctx);
  const header = p2b.user.split('### Question')[0];
  console.log(header.slice(0, 1500));
  console.log('...');
  console.log('(total tokens:', p2b.tokenEstimate, ')');
}

main().catch((e) => { console.error(e); process.exit(1); });
