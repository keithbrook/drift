/**
 * Phase III · Citation smoke test (2026-04-18).
 *
 * 검증:
 *   · ResolvedContext.citations 배열 채워짐
 *   · [scene#N:shard#M] 마커 prompt 에 삽입됨
 *   · 같은 scene 의 shard 가 같은 N 을 받음
 *   · seed / query_match reason 분류 동작
 *
 * sandbox 에서 sharp 없어서 embedding 실패는 정상 — BM25 fallback 으로 검증.
 */

import { JsonStore } from './storage.js';
import { SpatialMemoryEngine } from './engine.js';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const dir = mkdtempSync(join(tmpdir(), 'dosi-cite-'));
const store = new JsonStore(dir);
store.setDomain('여행', { label: '여행', color: '#bad4ba' });
store.setDomain('건강', { label: '건강', color: '#bac4d4' });
store.setDomain('업무', { label: '업무', color: '#d4caba' });
store.saveNow();

const engine = new SpatialMemoryEngine(store);
await engine.rebuildIndex();

// 여러 주제의 shard 심기 — scene 이 의미있게 형성되도록.
// 같은 topic 의 shard 가 다수 있어야 findOrCreateScene BM25 overlap 0.3 를 넘음.
const fixtures: Array<{ content: string; query: string }> = [
  // 여행 scene 후보 (치앙마이 자전거)
  { content: '치앙마이 Old City 주변 자전거 대여점은 1일 100바트. Mae Sa 루트가 초보자용.', query: '치앙마이 자전거 대여' },
  { content: '치앙마이 자전거 투어 — 도이수텝까지 업힐 14km. 새벽 5시 출발 권장.', query: '치앙마이 자전거 도이수텝' },
  { content: '치앙마이 자전거 사고 시 Lanna Hospital 이 가장 가깝다. 응급비 사전 확보.', query: '치앙마이 자전거 병원' },

  // 건강 scene 후보 (무릎 통증)
  { content: '무릎 통증은 PT 에서 IT band tightness 로 진단. foam rolling + clam shell exercise.', query: '무릎 통증 PT' },
  { content: '무릎 뒤쪽 통증은 대퇴이두근 유착 가능성. PT 가 deep tissue 마사지 처방.', query: '무릎 뒤쪽 통증' },
  { content: '마라톤 훈련 중 무릎 통증 재발 — 주간 거리 30% 감량 후 2주 관찰.', query: '마라톤 무릎 통증' },

  // 업무 scene 후보 (MCP 서버)
  { content: 'DOSI MCP 서버는 resolve_context / store_memory / add_node / query_graph / add_edge 도구 제공.', query: 'DOSI MCP 도구' },
  { content: 'MCP 서버 세션 라이프사이클: resetSession 은 clearActiveContext 와 별도 동작.', query: 'MCP 세션 라이프사이클' },
];

console.log('[smoke] storing', fixtures.length, 'shards (bulk mode)...');
// HANDOFF §8 Part A #3: 개별 storeMemoryChunked 는 parentShardIds = recent 3 체인 때문에
// dagDescendants 누적되어 consolidated=true 폭증 → highResShards=0 원인. bulk 모드로 회피.
engine.setBulkMode(true);
for (const f of fixtures) {
  await engine.storeMemoryChunked(f.content, f.query);
}
engine.setBulkMode(false);
await engine.rebuildIndex();
await engine.rebuildSpatial();

// 검증 1: scene 이 만들어졌는지
const scenes = store.getShardClusters();
console.log(`[smoke] scenes formed: ${scenes.length}`);
for (const s of scenes) {
  console.log(`  - ${s.id} (${s.shardIds.length} shards): ${s.summary.slice(0, 60)}`);
}

// 검증 2: 치앙마이 쿼리 → citations 채워짐 확인
console.log('\n[smoke] resolveContext("치앙마이 자전거")...');
const ctx = await engine.resolveContext('치앙마이 자전거');
console.log(`relevantShards: ${ctx.relevantShards.length}`);
console.log(`citations: ${ctx.citations?.length ?? 0}`);
for (const c of ctx.citations ?? []) {
  console.log(`  scene#${c.sceneMarker} [${c.reason}] ${c.domain ?? '(no domain)'} — ${c.sceneSummary.slice(0, 50)}`);
  for (const s of c.shards) {
    console.log(`    scene#${c.sceneMarker}:shard#${s.shardMarker} (score=${s.score.toFixed(3)}) ${s.preview.slice(0, 60)}`);
  }
}

// 검증 3: prompt 에 마커 삽입됐는지
const hasMarker = /\[scene#\d+:shard#\d+ · /.test(ctx.scenePrompt);
console.log(`\n[smoke] scenePrompt contains [scene#N:shard#M] marker: ${hasMarker ? '✅' : '❌'}`);
const hasIndex = /### 인용 색인/.test(ctx.scenePrompt);
console.log(`[smoke] scenePrompt contains 인용 색인 block: ${hasIndex ? '✅' : '❌'}`);

// 검증 4: 다른 쿼리 — 건강 도메인
console.log('\n[smoke] resolveContext("무릎 통증")...');
const ctx2 = await engine.resolveContext('무릎 통증');
console.log(`citations: ${ctx2.citations?.length ?? 0}`);
for (const c of ctx2.citations ?? []) {
  console.log(`  scene#${c.sceneMarker} [${c.reason}] — ${c.sceneSummary.slice(0, 50)}`);
}

// 검증 5: 같은 scene 의 shard 는 같은 N 사용 (marker 일관성)
console.log('\n[smoke] marker consistency check...');
let consistent = true;
const sceneIdToMarker = new Map<string, number>();
for (const c of ctx.citations ?? []) {
  if (sceneIdToMarker.has(c.sceneId)) {
    console.log(`  ❌ duplicate sceneId mapped to multiple markers: ${c.sceneId}`);
    consistent = false;
  }
  sceneIdToMarker.set(c.sceneId, c.sceneMarker);
}
console.log(`marker consistency: ${consistent ? '✅' : '❌'}`);

// 검증 6: prompt 일부 출력
console.log('\n[smoke] === scenePrompt preview (first 1500 chars) ===');
console.log(ctx.scenePrompt.slice(0, 1500));

// 검증 7: cite_memory 상응 로직 (store 직접 조회로 emulate)
//   MCP tool 내부 동작을 engine/store 레벨에서 재현 — 실제 인용 재조회 가능성 확인.
console.log('\n[smoke] cite_memory emulation...');
const firstCitation = ctx.citations?.[0];
if (!firstCitation) {
  console.log('  ❌ no citation to cite');
} else {
  const firstShardRef = firstCitation.shards[0];
  const cited = store.getShards().find((s) => s.id === firstShardRef.shardId);
  const scene = store.getShardCluster(firstCitation.sceneId);
  const sceneShards = store.getShardsForCluster(firstCitation.sceneId);
  console.log(`  [scene#${firstCitation.sceneMarker}:shard#${firstShardRef.shardMarker}] lookup:`);
  console.log(`    shard found: ${cited ? '✅' : '❌'} — ${cited?.content.slice(0, 50)}`);
  console.log(`    scene found: ${scene ? '✅' : '❌'} — ${scene?.summary}`);
  console.log(`    scene shards (${sceneShards.length}):`);
  for (const s of sceneShards) {
    console.log(`      · ${s.id.slice(0, 30)} — ${s.content.slice(0, 40)}`);
  }
}

// 검증 8: R-I 경계 — prompt 에 내부 UUID (shard-/scene-/dust-) 가 노출되면 안 됨
console.log('\n[smoke] R-I boundary check...');
const uuidLeak = /\bshard-\d+-[a-z0-9]+\b|\bscene-\d+-[a-z0-9]+\b|\bdust-\d+-[a-z0-9]+\b/.test(ctx.scenePrompt);
console.log(`  prompt 내 내부 UUID 누설: ${uuidLeak ? '❌ LEAK' : '✅ clean'}`);

// 검증 9: Query rewriter stub 동작 — heuristic mode union path
console.log('\n[smoke] query rewriter heuristic smoke...');
const { heuristicRewriter } = await import('./query-rewriter.js');
const variants = await heuristicRewriter.rewrite('치앙마이의 자전거');
console.log(`  rewrite("치앙마이의 자전거") → ${variants.length} variants:`);
for (const v of variants) console.log(`    · ${v}`);
// searchShardsOnlyMulti 실제 호출 — union 후에도 citation 파이프라인 정상 작동하는지
const multiCtx = await (engine as unknown as {
  searchShardsOnlyMulti: (qs: string[], k: number) => Promise<unknown[]>;
}).searchShardsOnlyMulti(variants, 10);
console.log(`  searchShardsOnlyMulti(${variants.length} variants) → ${multiCtx.length} shards`);

console.log('\n✅ Smoke test finished.');
store.saveNow();
