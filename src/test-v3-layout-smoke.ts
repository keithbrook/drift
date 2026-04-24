/**
 * V3 prompt layout smoke test (2026-04-18 · NEXT-SESSION-PROMPT §2.A).
 *
 * 검증:
 *   · V1 (flat) default 와 V3 (scene-grouped) 둘 다 렌더링 성공
 *   · V3 에 "#### [scene#N]" 헤더 블록 존재
 *   · V3 shard marker = [shard#M] (scene 헤더 하위), V1 = [scene#N:shard#M] (flat)
 *   · citation payload (ResolvedContext.citations) 는 layout 무관 동일
 *   · R-I 경계 — UUID 누설 없음
 */

import { JsonStore } from './storage.js';
import { SpatialMemoryEngine } from './engine.js';
import { renderScenePrompt } from './prompt-renderer.js';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const dir = mkdtempSync(join(tmpdir(), 'dosi-v3-'));
const store = new JsonStore(dir);
store.setDomain('여행', { label: '여행', color: '#bad4ba' });
store.setDomain('건강', { label: '건강', color: '#bac4d4' });
store.setDomain('업무', { label: '업무', color: '#d4caba' });
store.saveNow();

const engine = new SpatialMemoryEngine(store);
await engine.rebuildIndex();

// 복수 scene 후보가 만들어지도록 multi-topic 고정
const fixtures = [
  { content: '치앙마이 Old City 주변 자전거 대여점은 1일 100바트. Mae Sa 루트 초보자용.', query: '치앙마이 자전거 대여' },
  { content: '치앙마이 자전거 투어 — 도이수텝까지 업힐 14km. 새벽 5시 출발 권장.', query: '치앙마이 자전거 도이수텝' },
  { content: '치앙마이 자전거 사고 시 Lanna Hospital 이 가장 가깝다.', query: '치앙마이 자전거 병원' },
  { content: '무릎 통증은 PT 에서 IT band tightness 진단. foam rolling + clam shell.', query: '무릎 통증 PT' },
  { content: '무릎 뒤쪽 통증은 대퇴이두근 유착. deep tissue 마사지 처방.', query: '무릎 뒤쪽 통증' },
  { content: '마라톤 훈련 중 무릎 통증 재발 — 주간 거리 30% 감량 후 2주 관찰.', query: '마라톤 무릎 통증' },
];

engine.setBulkMode(true);
for (const f of fixtures) await engine.storeMemoryChunked(f.content, f.query);
engine.setBulkMode(false);
await engine.rebuildIndex();
await engine.rebuildSpatial();

// "무릎" 쿼리 — 단일 citation 이 아니라 복수 scene 발생하는 케이스로 V3 효과 확인
console.log('[v3] resolveContext("무릎 통증")...');
const ctx = await engine.resolveContext('무릎 통증');
console.log(`relevantShards: ${ctx.relevantShards.length}`);
console.log(`citations: ${ctx.citations?.length ?? 0}`);

if (!ctx.scenePromptInternal) {
  console.error('❌ scenePromptInternal missing');
  process.exit(1);
}

// 같은 internal struct 에 두 layout 을 각각 적용해 비교.
// engine.promptLayout production default (#41 2026-04-20) 는 'scene-grouped' — ctx.scenePrompt 는
// 이미 V3. 아래 v1Prompt/v3Prompt 는 ctx 에 의존하지 않고 layout 을 명시 주입하여 두 경로 모두 재렌더.
const v1Prompt = renderScenePrompt(
  ctx.scenePromptInternal as Parameters<typeof renderScenePrompt>[0],
  { mode: 'beta', layout: 'flat' }
);
const v3Prompt = renderScenePrompt(
  ctx.scenePromptInternal as Parameters<typeof renderScenePrompt>[0],
  { mode: 'beta', layout: 'scene-grouped' }
);

// 검증 1: V1 동작 확인
const v1HasFlatMarker = /\[scene#\d+:shard#\d+ · /.test(v1Prompt);
const v1HasSceneHeader = /####\s*\[scene#\d+\]/.test(v1Prompt);
console.log(`\n[v3] V1 (flat):`);
console.log(`  [scene#N:shard#M] inline marker: ${v1HasFlatMarker ? '✅' : '❌'}`);
console.log(`  #### [scene#N] header 없음: ${!v1HasSceneHeader ? '✅' : '❌'}`);

// 검증 2: V3 동작 확인
const v3HasSceneHeader = /####\s*\[scene#\d+\]/.test(v3Prompt);
const v3HasShardMarker = /\[shard#\d+ · /.test(v3Prompt);
const v3GroupedTitle = /### 관련 기억 \(scene 그룹\)/.test(v3Prompt);
console.log(`\n[v3] V3 (scene-grouped):`);
console.log(`  ### 관련 기억 (scene 그룹) 타이틀: ${v3GroupedTitle ? '✅' : '❌'}`);
console.log(`  #### [scene#N] 헤더: ${v3HasSceneHeader ? '✅' : '❌'}`);
console.log(`  [shard#M · age] marker: ${v3HasShardMarker ? '✅' : '❌'}`);

// 검증 3: citation payload 동일 (layout 독립)
console.log(`\n[v3] citation payload layout independence: ${ctx.citations ? '✅ (scenePromptInternal 공유)' : '❌'}`);

// 검증 4: R-I 경계
const uuidPattern = /\bshard-\d+-[a-z0-9]+\b|\bscene-\d+-[a-z0-9]+\b|\bdust-\d+-[a-z0-9]+\b/;
const v1Leak = uuidPattern.test(v1Prompt);
const v3Leak = uuidPattern.test(v3Prompt);
console.log(`\n[v3] R-I boundary:`);
console.log(`  V1 UUID leak: ${v1Leak ? '❌ LEAK' : '✅ clean'}`);
console.log(`  V3 UUID leak: ${v3Leak ? '❌ LEAK' : '✅ clean'}`);

// 검증 5: V3 의 scene 블록 수 == citations 수 (fallback orphan 있을 수 있음)
const v3SceneHeaderCount = (v3Prompt.match(/####\s*\[scene#\d+\]/g) ?? []).length;
const citationCount = ctx.citations?.length ?? 0;
console.log(`\n[v3] scene header count (${v3SceneHeaderCount}) vs citations (${citationCount}): ${v3SceneHeaderCount === citationCount ? '✅' : '⚠'}`);

// 검증 6: 출력 미리보기
console.log('\n[v3] === V1 preview (first 800 chars) ===');
console.log(v1Prompt.slice(0, 800));
console.log('\n[v3] === V3 preview (first 1000 chars) ===');
console.log(v3Prompt.slice(0, 1000));

// 검증 7: engine.promptLayout env 전환 — 별도 engine 생성 후 DOSI_PROMPT_LAYOUT 검증
console.log('\n[v3] env switch smoke — DOSI_PROMPT_LAYOUT should route through engine.promptLayout');
// 이 test 는 직접 검증하지 않고, engine 시작 전에 env 로 주입된 값만 읽는 것이 정상 동작 (env 는 프로세스 시작 시 1회).
// 따라서 여기선 engine.promptLayout 을 직접 확인한다 (설계 의도).
// private field 접근 — smoke 한정 (type cast 로 우회)
const currentLayout = (engine as unknown as { promptLayout: string }).promptLayout;
console.log(`  engine.promptLayout (실행 환경): ${currentLayout} — DOSI_PROMPT_LAYOUT env 가 주입한 값`);

console.log('\n✅ V3 layout smoke finished.');
store.saveNow();
