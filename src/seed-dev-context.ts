#!/usr/bin/env tsx
/**
 * 개발 맥락 시드 — 이번 세션에서 쌓인 핵심 결정/합의를 dosi에 저장.
 */

import { join } from 'node:path';
import { homedir } from 'node:os';
import { JsonStore } from './storage.js';
import { SpatialMemoryEngine } from './engine.js';

const DATA_DIR = process.env.DOSI_DATA_DIR || join(homedir(), '.dosi');
const store = new JsonStore(DATA_DIR);
const engine = new SpatialMemoryEngine(store);

// ── 개발 관련 노드 추가 ──────────────────────────

const devNodes = [
  { label: 'dosi MCP 서버', domain: '업무', narrative: '공간 기억 체계 MCP. BM25+공간확산 파이프라인. resolve_context, store_memory, add_node, add_edge, query_graph 5개 도구. GitHub: keithbrook/dosi' },
  { label: '세션 라이프사이클', domain: '업무', narrative: 'resetSession에 activeShardIds/openShardId/isRunning 추가. clearActiveContext 액션 신설. restorePersistedState도 전환 시 실행상태 초기화.' },
  { label: 'debugConfig 영속화', domain: '업무', narrative: 'Proxy set trap으로 변경 시 자동 localStorage 저장. agent-os:debug-config 키. reset()은 clearPersisted() 호출.' },
  { label: 'IndexedDB 통합', domain: '업무', narrative: 'flow.ts, vector-store.ts, edge-promotion.ts의 3개 독립 dbPromise를 vectors-db.ts 싱글톤으로 통합. agent-os-vectors-v2 DB.' },
  { label: 'BottomBar 레이아웃', domain: '업무', narrative: 'ModeToggle(right-4), SettingsPanel(right-32), SessionPanel(right-56) 매직넘버를 flex gap-2 자동 배치로 교체. inline prop 패턴.' },
  { label: 'useAppInit 훅', domain: '업무', narrative: 'App.tsx의 3개 useEffect(영속화, 도구레지스트리, 검색엔진)를 단일 훅으로 통합. App은 순수 레이아웃만.' },
  { label: 'PendantColumn X 팬던트', domain: '업무', narrative: 'X 클릭 시 clearActiveContext() 호출. UI 접기가 아닌 activeShardIds 클리어 = 새 대화 시작 의미.' },
  { label: '에이전트OS 아키텍처', domain: '업무', narrative: '생활 맥락을 의미 공간(2D 좌표+도메인+길)에 배치. AI가 공간을 기하학적으로 읽어 맥락 해상. 메모리 팰리스의 현대 버전.' },
];

for (const n of devNodes) {
  // 에이전트OS 설계 노드 근처에 배치
  engine.addNode(n.label, n.domain, n.narrative, 'u-agent-os-design');
}

// ── 핵심 결정/합의 shard 저장 ─────────────────────

const shards = [
  {
    content: '구조적 비효율 6개 항목 리팩터링 완료: (1) 세션 라이프사이클 통합 — resetSession에 누락 필드 추가 + clearActiveContext 액션, (2) debugConfig Proxy 영속화, (3) IndexedDB 3개→1개 싱글톤, (4) BottomBar flex 레이아웃, (5) useAppInit 훅 통합, (6) tsc clean + 221 tests pass.',
    query: '에이전트OS 구조적 비효율 리팩터링',
  },
  {
    content: 'dosi MCP 서버 v0.1.0 완성. 핵심 파이프라인: BM25 한국어+영문 토큰화(bigram) → 공간 근접 확산(거리+엣지) → domain mix(역거리 정규화) → shard 탐색(노드 겹침+recency) → scene prompt 생성. 43개 실제 노드로 검증: DOCKPAD→업무85%, 자전거→건강73%, IELTS→성장67%.',
    query: 'dosi MCP 서버 개발',
  },
  {
    content: '합의: "새 대화" 버튼의 의미는 UI 접기가 아닌 activeShardIds 클리어. AI가 참고하는 shard를 없애는 것 = 새 맥락에서 시작. PendantColumn의 X 팬던트가 이 역할.',
    query: 'PendantColumn 새대화 의미 합의',
  },
  {
    content: '합의: dosi라는 이름. 도시를 유영하며 경험이 층위로 쌓이는 개념. psychogeography의 dérive에서 영감. 치앙마이 soi 문화에서 시작된 논의.',
    query: 'dosi 이름 결정',
  },
  {
    content: '핵심 설계 원칙: 세션은 휘발되지만 공간 기억은 영속한다. MCP가 같은 데이터 디렉토리(~/.dosi/)를 바라보면 채팅창이 바뀌어도 기억이 따라온다. agent-os 앱으로 이전 시에도 graph.json이 호환 구조.',
    query: '맥락 이동 설계 원칙',
  },
  {
    content: '다음 과제: (1) shard에 type(결정/발견/합의/시도/폐기) + weight 추가해서 resolve 시 결정·합의가 먼저 올라오게, (2) waypoint 기능으로 작업 스냅샷 저장/복원, (3) 페르소나 시나리오 테스트 문서화.',
    query: '에이전트OS 다음 과제',
  },
];

for (const s of shards) {
  engine.storeMemory(s.content, s.query);
}

// ── 확인 ──────────────────────────────────────────

console.log(`✅ 시드 완료`);
console.log(`  노드: ${store.getNodes().length}개`);
console.log(`  엣지: ${store.getEdges().length}개`);
console.log(`  shard: ${store.getShards().length}개`);

// 검증: resolve로 개발 맥락 찾기
const ctx = await engine.resolveContext('dosi MCP 서버 아키텍처');
console.log(`\n검증 — "dosi MCP 서버 아키텍처" resolve:`);
console.log(`  매칭 노드: ${ctx.matchedNodes.slice(0, 5).map(n => n.label).join(', ')}`);
console.log(`  관련 shard: ${ctx.relevantShards.length}개`);

store.saveNow();
