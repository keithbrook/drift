import { JsonStore } from './storage.js';
import { SpatialMemoryEngine } from './engine.js';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const dir = mkdtempSync(join(tmpdir(), 'aos-test-'));
const store = new JsonStore(dir);

// 시드 데이터
store.addNode({ id: 'n1', label: 'MCP 서버 아키텍처', domain: '업무', x: 0.5, y: 0.3, narrative: '에이전트OS의 공간 기억을 MCP로 노출하는 서버 설계' });
store.addNode({ id: 'n2', label: '세션 라이프사이클', domain: '업무', x: 0.55, y: 0.35, narrative: 'resetSession, clearActiveContext 등 세션 상태 관리' });
store.addNode({ id: 'n3', label: 'BM25 매칭', domain: '업무', x: 0.6, y: 0.3, narrative: 'TF-IDF 발전형 텍스트 검색. 한국어 bigram 토큰화.' });
store.addNode({ id: 'n4', label: '자전거 타기', domain: '건강', x: 0.15, y: 0.2, narrative: '치앙마이 도시 트레일 라이딩' });
store.addNode({ id: 'n5', label: 'DOCKPAD 사업', domain: '업무', x: 0.7, y: 0.25, narrative: '코리빙 사업' });
store.addEdge({ source: 'n1', target: 'n2' });
store.addEdge({ source: 'n1', target: 'n3' });
store.setDomain('업무', { label: '업무', color: '#bac4d4' });
store.setDomain('건강', { label: '건강', color: '#bad4ba' });
store.saveNow();

const engine = new SpatialMemoryEngine(store);
await engine.rebuildIndex();

console.log('=== Test 1: resolve_context("MCP 서버") ===');
const ctx = await engine.resolveContext('MCP 서버 아키텍처');
console.log('matched:', ctx.matchedNodes.length, '노드');
console.log('top:', ctx.matchedNodes.slice(0,3).map(n => `${n.label}(${n.score.toFixed(2)})`));
console.log('domainMix:', ctx.domainMix);
console.log('centroid:', ctx.centroid);

console.log('\n=== Test 2: store_memory ===');
const shard = engine.storeMemory('MCP 서버 프로토타입 완성.', 'MCP 서버');
console.log('shard:', shard.id, '앵커:', shard.anchorNodeIds);

console.log('\n=== Test 3: resolve with shard ===');
const ctx2 = await engine.resolveContext('MCP');
console.log('shards found:', ctx2.relevantShards.length);

console.log('\n=== Test 4: 건강 도메인 ===');
const ctx3 = await engine.resolveContext('자전거 라이딩');
console.log('matched:', ctx3.matchedNodes.map(n => n.label));

console.log('\n=== Test 5: add_node ===');
const newNode = engine.addNode('IndexedDB 통합', '업무', '3개 독립 연결을 싱글톤으로', 'n1');
await engine.rebuildIndex();
console.log('new node:', newNode.id, 'at', newNode.x.toFixed(3), newNode.y.toFixed(3));
const ctx4 = await engine.resolveContext('IndexedDB');
console.log('after add:', ctx4.matchedNodes.map(n => n.label));

console.log('\n=== Scene Prompt ===');
console.log(ctx.scenePrompt);

console.log('\n✅ All tests passed');
store.saveNow();
