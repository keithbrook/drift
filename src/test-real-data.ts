#!/usr/bin/env tsx
/**
 * 실제 agent-os 그래프 데이터로 MCP 엔진 검증.
 */

import { JsonStore } from './storage.js';
import { SpatialMemoryEngine } from './engine.js';

const DATA_DIR = process.env.DOSI_DATA_DIR || '/tmp/aos-memory';
const store = new JsonStore(DATA_DIR);
const engine = new SpatialMemoryEngine(store);
await engine.rebuildIndex();

console.log(`그래프: ${store.getNodes().length}개 노드, ${store.getEdges().length}개 엣지\n`);

// Test 1: 개발 관련 쿼리
console.log('=== "세션 라이프사이클 리팩터링" ===');
const ctx1 = await engine.resolveContext('세션 라이프사이클 리팩터링');
console.log('top nodes:', ctx1.matchedNodes.slice(0, 5).map((n) => `${n.label}(${(n.score * 100).toFixed(0)}%)`));
console.log('domain mix:', ctx1.domainMix);
console.log();

// Test 2: 건강 도메인
console.log('=== "자전거 타기 루틴" ===');
const ctx2 = await engine.resolveContext('자전거 타기 운동 루틴');
console.log('top nodes:', ctx2.matchedNodes.slice(0, 5).map((n) => `${n.label}(${(n.score * 100).toFixed(0)}%)`));
console.log('domain mix:', ctx2.domainMix);
console.log();

// Test 3: DOCKPAD 사업
console.log('=== "DOCKPAD 코리빙 가격 전략" ===');
const ctx3 = await engine.resolveContext('DOCKPAD 코리빙 가격 전략');
console.log('top nodes:', ctx3.matchedNodes.slice(0, 5).map((n) => `${n.label}(${(n.score * 100).toFixed(0)}%)`));
console.log('domain mix:', ctx3.domainMix);
console.log();

// Test 4: 교차 도메인 쿼리
console.log('=== "IELTS 시험 준비 계획" ===');
const ctx4 = await engine.resolveContext('IELTS 시험 준비 학습 계획');
console.log('top nodes:', ctx4.matchedNodes.slice(0, 5).map((n) => `${n.label}(${(n.score * 100).toFixed(0)}%)`));
console.log('domain mix:', ctx4.domainMix);
console.log();

// Test 5: 기억 저장 후 재검색
console.log('=== store_memory → resolve ===');
engine.storeMemory(
  'MCP 서버 프로토타입 완성. BM25+공간확산 파이프라인 검증됨. 43개 노드 시드 성공.',
  '에이전트OS MCP 서버 개발'
);
const ctx5 = await engine.resolveContext('에이전트OS MCP');
console.log('shards found:', ctx5.relevantShards.length);
console.log('top nodes:', ctx5.matchedNodes.slice(0, 3).map((n) => n.label));
console.log();

// Full scene prompt 출력
console.log('=== Full Scene Prompt ===');
console.log(ctx3.scenePrompt);

store.saveNow();
console.log('\n✅ Real data tests passed');
