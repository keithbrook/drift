#!/usr/bin/env tsx
/**
 * DOSI 공간 매핑 진단 — storeMemoryChunked (먼지 분해) 경로 검증.
 *
 * 핵심 검증:
 *   ① storeMemoryChunked → 노드 자동 생성되는가
 *   ② rebuildSpatial → LPA street 발견되는가
 *   ③ shard→street, shard→district 매핑되는가
 *   ④ resolveContext → spatialHints, domainMix 작동하는가
 *   ⑤ spatial rerank이 순서 변화를 만드는가
 *
 * 사용법: npx tsx benchmark/diagnose-spatial.ts
 */

import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JsonStore } from '../src/storage.js';
import { SpatialMemoryEngine } from '../src/engine.js';

const DATA_DIR = join(tmpdir(), `dosi-diag-${Date.now()}`);
const store = new JsonStore(DATA_DIR);
const engine = new SpatialMemoryEngine(store);

async function main() {
  console.log('=== DOSI 공간 매핑 진단 (먼지 분해 경로) ===\n');

  // 1. 테스트 데이터 — 3개 도메인, 5개 shard
  const testData = [
    {
      content: 'I started training for a marathon last month. My knee has been hurting during long runs. The physical therapist recommended stretching exercises and ice packs after each session.',
      query: 'marathon training knee injury',
    },
    {
      content: 'The new React project uses TypeScript and Next.js. We deployed to Vercel with serverless functions. The API endpoints handle authentication and data fetching.',
      query: 'react typescript nextjs deployment',
    },
    {
      content: 'I am planning a trip to Japan in spring. Cherry blossom season starts in late March. Tokyo and Kyoto are on the itinerary. Need to book hotels early.',
      query: 'japan travel cherry blossom',
    },
    {
      content: 'My marathon training plan includes interval sessions twice a week. Recovery runs help build endurance. The running club meets every Saturday morning at the park.',
      query: 'marathon interval training recovery',
    },
    {
      content: 'We migrated the React frontend to Next.js App Router. Server components reduced the bundle size by 40%. The deployment pipeline uses GitHub Actions and Vercel.',
      query: 'nextjs app router migration',
    },
  ];

  // 2. 먼지 분해 인제스트 (storeMemoryChunked)
  console.log('① 먼지 분해 인제스트 (storeMemoryChunked)...');
  for (const { content, query } of testData) {
    const { shard, chunkNodeIds } = await engine.storeMemoryChunked(content, query);
    console.log(`  shard: ${shard.id.slice(0, 20)} → ${chunkNodeIds.length}개 노드 생성`);
  }

  const nodeCount = store.getNodes().length;
  const shardCount = store.getShards().length;
  const edgeCount = store.getEdges().length;
  const sceneCount = store.getScenes().length;
  console.log(`\n  📊 총계: 노드 ${nodeCount}개, shard ${shardCount}개, 엣지 ${edgeCount}개, scene ${sceneCount}개`);

  if (nodeCount === 0) {
    console.log('  ❌ 노드 생성 실패 — 먼지 분해 점검 필요');
    return;
  }
  console.log('  ✅ 노드 자동 생성 작동');

  // 3. 노드 도메인 분포
  console.log('\n② 노드 도메인 분포:');
  const domainCount = new Map<string, number>();
  for (const n of store.getNodes()) {
    domainCount.set(n.domain, (domainCount.get(n.domain) ?? 0) + 1);
  }
  for (const [domain, count] of domainCount) {
    console.log(`  ${domain}: ${count}개`);
  }
  const domainDiversity = domainCount.size;
  if (domainDiversity > 1) {
    console.log(`  ✅ 도메인 다양성: ${domainDiversity}개 도메인`);
  } else {
    console.log(`  ⚠️ 단일 도메인 — inferDomain 점검 필요`);
  }

  // 4. Shard anchorNodeIds 확인
  console.log('\n③ Shard → Node 앵커링:');
  for (const s of store.getShards()) {
    console.log(`  ${s.id.slice(0, 20)}: anchors=${s.anchorNodeIds.length}개, scenes=${(s.anchorSceneIds ?? []).length}개`);
  }

  // 5. Embedding + 공간 구조 재구축
  console.log('\n④ Embedding + 공간 구조 재구축...');
  await engine.rebuildIndex();
  await engine.rebuildSpatial();

  // 6. 공간 매핑 검증 — health 쿼리
  console.log('\n⑤ 공간 매핑 검증:');

  const q1 = await engine.resolveContext('marathon training knee');
  console.log(`  쿼리: "marathon training knee"`);
  console.log(`  relevantShards: ${q1.relevantShards.length}개`);
  console.log(`  domainMix: ${JSON.stringify(q1.domainMix)}`);
  console.log(`  activeStreets: ${q1.spatialHints?.activeStreets?.length ?? 0}개`);
  console.log(`  activeDistricts: ${q1.spatialHints?.activeDistricts?.length ?? 0}개`);
  console.log(`  dispersion: ${q1.spatialHints?.dispersion ?? 'none'}`);

  if (q1.spatialHints?.activeStreets && q1.spatialHints.activeStreets.length > 0) {
    console.log(`  ✅ shardToStreet 작동!`);
    for (const st of q1.spatialHints.activeStreets) {
      // G1 · 원시 streetId는 내부 ID. 사람 확인용으로 멤버 라벨 + count만 표시.
      const labels = st.memberNodeLabels.length > 0 ? `[${st.memberNodeLabels.join(', ')}]` : '(라벨 미생성)';
      console.log(`    - ${labels}: ${st.shardCount} shards, density ${st.density.toFixed(3)}`);
    }
  } else {
    console.log(`  ❌ shardToStreet 비어있음`);
  }

  const domainKeys = Object.keys(q1.domainMix);
  if (domainKeys.length > 1 || (domainKeys.length === 1 && domainKeys[0] !== 'general')) {
    console.log(`  ✅ domainMix 다양성 확인`);
  } else {
    console.log(`  ⚠️ domainMix: ${JSON.stringify(q1.domainMix)}`);
  }

  // 7. Cross-domain 쿼리
  const q2 = await engine.resolveContext('trip planning and work project deployment');
  console.log(`\n  쿼리: "trip planning and work project deployment"`);
  console.log(`  relevantShards: ${q2.relevantShards.length}개`);
  console.log(`  domainMix: ${JSON.stringify(q2.domainMix)}`);
  console.log(`  dispersion: ${q2.spatialHints?.dispersion ?? 'none'}`);
  console.log(`  gapContext: ${q2.spatialHints?.gapContext?.length ?? 0}개`);
  console.log(`  magneticContext: ${q2.spatialHints?.magneticContext?.length ?? 0}개`);

  // 8. Spatial Rerank vs Pure Shard
  console.log('\n⑥ Spatial Rerank vs Pure Shard:');
  const pure = await engine.searchShardsOnly('marathon training knee', 5);
  const spatial = await engine.searchShardsWithSpatialRerank('marathon training knee', 5);

  console.log(`  Pure:    ${pure.map(h => h.score.toFixed(3)).join(', ')}`);
  console.log(`  Spatial: ${spatial.map(h => h.score.toFixed(3)).join(', ')}`);

  const pureOrder = pure.map(h => h.shardId);
  const spatialOrder = spatial.map(h => h.shardId);
  const orderChanged = JSON.stringify(pureOrder) !== JSON.stringify(spatialOrder);
  console.log(`  순서 변화: ${orderChanged ? '✅ 있음' : '⚠️ 없음'}`);

  if (orderChanged) {
    // 어떤 shard가 올라가고 내려갔는지
    for (let i = 0; i < Math.min(pureOrder.length, spatialOrder.length); i++) {
      if (pureOrder[i] !== spatialOrder[i]) {
        console.log(`    #${i + 1} 변화: ${pureOrder[i].slice(0, 15)} → ${spatialOrder[i].slice(0, 15)}`);
      }
    }
  }

  // 9. Scene Prompt 미리보기
  console.log('\n⑦ Scene Prompt 미리보기:');
  console.log('---');
  console.log(q1.scenePrompt.slice(0, 600));
  console.log('---');

  // 10. 종합 진단
  console.log('\n=== 종합 진단 ===');
  const checks = [
    { name: '노드 생성', ok: nodeCount > 0 },
    { name: '도메인 다양성', ok: domainDiversity > 1 },
    { name: 'shard→node 앵커링', ok: store.getShards().every(s => s.anchorNodeIds.length > 0) },
    { name: 'shardToStreet', ok: (q1.spatialHints?.activeStreets?.length ?? 0) > 0 },
    { name: 'domainMix', ok: domainKeys.length > 0 },
    { name: 'spatial rerank 효과', ok: orderChanged },
  ];
  for (const c of checks) {
    console.log(`  ${c.ok ? '✅' : '❌'} ${c.name}`);
  }
  const passed = checks.filter(c => c.ok).length;
  console.log(`\n  ${passed}/${checks.length} 통과`);
}

main().catch(console.error);
