/**
 * P2-S5 · Street-Scene Coverage Diagnostic (2026-04-20).
 *
 * 목적: materializeStreetScenes 가 만든 scene 의 shardIds 가
 *       miss fixture 의 gold answer shard 를 얼마나 담는가?
 *       → 주소-first retrieval 의 상한선 (recall ceiling) 측정.
 *
 * 동작:
 *   1. --persist 디렉터리의 store 를 재로드
 *   2. test-retrieval-scale 과 동일한 session → shard 매핑 복원
 *   3. 동일한 쿼리 집합 로드 + retrieve 한 번 실행 (got[0])
 *   4. 각 쿼리에 대해:
 *        · expected session → expected shard
 *        · got[0] shard (top-1)
 *        · streetScenes 에서 got[0] 이 속한 scene 찾기
 *        · expected shard 가 같은 scene 에 있는지? (== scene-level hit)
 *   5. 집계:
 *        · scene-hit@1 (got[0] scene 이 expected 를 포함)
 *        · scene-hit-any (expected 가 어떤 scene 에든 있음 — scene 자체 coverage)
 *        · miss 의 원인: scene 불일치 vs scene 자체 누락
 *
 * 사용법:
 *   DOSI_DOMAIN_INFERENCE=keyword npx tsx src/diag-street-scene-coverage.ts \
 *     --persist /tmp/dosi-scale-1k-keyword-s4-1776680660 \
 *     --data benchmark/data/longmemeval_s_cleaned.json \
 *     --scale 1k
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { SpatialMemoryEngine } from './engine.js';
// JsonStore 은 dynamic import (./storage.js 위치) — diag-miss-patterns 패턴 답습

interface Args {
  persist: string;
  data: string;
  scale: '1k' | '10k' | '50k' | '100k';
  topK: number;
}

function parseArgs(): Args {
  const get = (flag: string, def?: string): string | undefined => {
    const i = process.argv.indexOf(flag);
    return i >= 0 ? process.argv[i + 1] : def;
  };
  const persist = get('--persist');
  if (!persist) throw new Error('--persist required');
  const data = get('--data', 'benchmark/data/longmemeval_s_cleaned.json')!;
  const scaleRaw = get('--scale', '1k') ?? '1k';
  const topK = parseInt(get('--topK', '10') ?? '10', 10);
  if (!['1k', '10k', '50k', '100k'].includes(scaleRaw)) {
    throw new Error(`--scale invalid: ${scaleRaw}`);
  }
  return { persist, data, scale: scaleRaw as Args['scale'], topK };
}

const SCALE_TO_SESSIONS: Record<Args['scale'], number> = {
  '1k': 65, '10k': 640, '50k': 3200, '100k': 6400,
};

interface LMESession { sessionId: string; date: string; turns: Array<{ role: string; content: string }> }
interface LMEQuestion { id: string; question: string; expectedSessionIds: string[] }

function loadLongMemEval(dataPath: string, target: number): { sessions: LMESession[]; questions: LMEQuestion[] } {
  const abs = path.isAbsolute(dataPath) ? dataPath : path.resolve(process.cwd(), dataPath);
  const raw = JSON.parse(fs.readFileSync(abs, 'utf8')) as Array<any>;
  const sessionMap = new Map<string, LMESession>();
  outer1:
  for (const entry of raw) {
    const idToIdx = new Map<string, number>();
    for (let i = 0; i < entry.haystack_session_ids.length; i++) idToIdx.set(entry.haystack_session_ids[i], i);
    for (const ansId of entry.answer_session_ids ?? []) {
      if (sessionMap.has(ansId)) continue;
      const idx = idToIdx.get(ansId);
      if (idx === undefined) continue;
      sessionMap.set(ansId, { sessionId: ansId, date: entry.haystack_dates[idx] ?? '', turns: entry.haystack_sessions[idx] ?? [] });
      if (sessionMap.size >= target) break outer1;
    }
  }
  outer2:
  for (const entry of raw) {
    for (let i = 0; i < entry.haystack_session_ids.length; i++) {
      const sid = entry.haystack_session_ids[i];
      if (sessionMap.has(sid)) continue;
      sessionMap.set(sid, { sessionId: sid, date: entry.haystack_dates[i] ?? '', turns: entry.haystack_sessions[i] ?? [] });
      if (sessionMap.size >= target) break outer2;
    }
  }
  const sessions = Array.from(sessionMap.values());
  const sessionIdSet = new Set(sessions.map((s) => s.sessionId));
  const questions: LMEQuestion[] = [];
  for (const entry of raw) {
    const expected = (entry.answer_session_ids ?? []).filter((sid: string) => sessionIdSet.has(sid));
    if (expected.length === 0) continue;
    questions.push({ id: entry.question_id, question: entry.question, expectedSessionIds: expected });
  }
  return { sessions, questions };
}

async function main() {
  const args = parseArgs();
  console.error(`[diag] persist=${args.persist}`);
  console.error(`[diag] loading LongMemEval…`);
  const { sessions, questions } = loadLongMemEval(args.data, SCALE_TO_SESSIONS[args.scale]);
  console.error(`[diag]   sessions=${sessions.length} questions=${questions.length}`);

  // Boot engine in persist mode
  process.env.DOSI_DATA_DIR = path.resolve(args.persist);
  const { JsonStore } = await import('./storage.js');
  const store = new JsonStore(path.resolve(args.persist));
  await (store as any).load?.();
  const engine = new SpatialMemoryEngine(store);
  await (engine as any).rebuildIndex?.();
  await (engine as any).rebuildSpatial?.();

  // session → shard 매핑 복원 (createdAt 순)
  const allShards = store.getShards();
  const sortedShards = [...allShards].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  const sessionToShardId = new Map<string, string>();
  const shardIdToSession = new Map<string, string>();
  for (let i = 0; i < sessions.length && i < sortedShards.length; i++) {
    sessionToShardId.set(sessions[i].sessionId, sortedShards[i].id);
    shardIdToSession.set(sortedShards[i].id, sessions[i].sessionId);
  }
  console.error(`[diag] session↔shard: ${sessionToShardId.size} mapped`);

  // Materialized street scenes (engine 내부 접근)
  const scenes = (engine as any).getAllStreetScenes?.() ?? [];
  console.error(`[diag] street scenes: ${scenes.length}`);
  // shard → scene labels 역인덱스
  const shardToScenes = new Map<string, string[]>();
  for (const sc of scenes) {
    for (const sid of sc.shardIds as Set<string>) {
      const arr = shardToScenes.get(sid) ?? [];
      arr.push(sc.streetLabel);
      shardToScenes.set(sid, arr);
    }
  }
  const shardsCoveredByScene = shardToScenes.size;
  console.error(`[diag] shards covered by scene: ${shardsCoveredByScene}/${allShards.length}`);

  // scene coverage: expected shard 가 어떤 scene 에라도 있는가?
  let sceneCoverageHit = 0;
  let sceneCoverageTotal = 0;
  const uncoveredQIds: string[] = [];
  for (const q of questions) {
    let any = false;
    for (const ansSid of q.expectedSessionIds) {
      const shardId = sessionToShardId.get(ansSid);
      if (!shardId) continue;
      if (shardToScenes.has(shardId)) { any = true; break; }
    }
    sceneCoverageTotal++;
    if (any) sceneCoverageHit++;
    else uncoveredQIds.push(q.id);
  }
  console.log(`\n=== SCENE COVERAGE (expected shard ∈ some scene) ===`);
  console.log(`  hit: ${sceneCoverageHit}/${sceneCoverageTotal} (${(100*sceneCoverageHit/sceneCoverageTotal).toFixed(1)}%)`);
  if (uncoveredQIds.length > 0) {
    console.log(`  uncovered Q ids (${uncoveredQIds.length}): ${uncoveredQIds.slice(0,10).join(', ')}${uncoveredQIds.length > 10 ? '…' : ''}`);
  }

  // scene-level hit: got[0] 의 scene 이 expected 를 포함?
  // retrieve 로 got 을 얻자
  let sceneHit1 = 0;
  let sceneHitAny = 0;
  let retrieveTotal = 0;
  for (const q of questions) {
    const got = await engine.searchShards(q.question, args.topK, { includeSceneShards: false, handoffMode: 'all' });
    const gotShards = got.shards.map((s: any) => s.id);
    if (gotShards.length === 0) continue;
    retrieveTotal++;
    const top1Scenes = new Set(shardToScenes.get(gotShards[0]) ?? []);
    const expectedShards = q.expectedSessionIds.map((sid) => sessionToShardId.get(sid)).filter(Boolean) as string[];
    // scene-hit@1 : top1 의 scene 중 하나가 expected 의 scene 집합과 겹침
    let hit1 = false;
    for (const es of expectedShards) {
      const expScenes = new Set(shardToScenes.get(es) ?? []);
      for (const lbl of top1Scenes) if (expScenes.has(lbl)) { hit1 = true; break; }
      if (hit1) break;
    }
    if (hit1) sceneHit1++;
    // scene-hit-any : top-K 중 어느 하나의 scene 이 expected 와 겹침
    let anyHit = false;
    for (const gs of gotShards) {
      const sc = new Set(shardToScenes.get(gs) ?? []);
      for (const es of expectedShards) {
        const ex = new Set(shardToScenes.get(es) ?? []);
        for (const lbl of sc) if (ex.has(lbl)) { anyHit = true; break; }
        if (anyHit) break;
      }
      if (anyHit) break;
    }
    if (anyHit) sceneHitAny++;
  }
  console.log(`\n=== SCENE-LEVEL HIT (top-K 에서 scene 일치) ===`);
  console.log(`  scene-hit@1  : ${sceneHit1}/${retrieveTotal} (${(100*sceneHit1/retrieveTotal).toFixed(1)}%)`);
  console.log(`  scene-hit@K  : ${sceneHitAny}/${retrieveTotal} (${(100*sceneHitAny/retrieveTotal).toFixed(1)}%)   · topK=${args.topK}`);

  // 요약
  console.log(`\n=== SUMMARY ===`);
  console.log(`  shards=${allShards.length}  scenes=${scenes.length}  covered shards=${shardsCoveredByScene}`);
  console.log(`  scene coverage of gold: ${(100*sceneCoverageHit/sceneCoverageTotal).toFixed(1)}%  ← 주소-first 의 recall ceiling`);
  console.log(`  scene-hit@1            : ${(100*sceneHit1/retrieveTotal).toFixed(1)}%  ← 현재 retrieval 이 scene 을 얼마나 잘 찍는가`);
}

main().catch((e) => { console.error(e); process.exit(1); });
