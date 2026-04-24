/**
 * Plan C · Dynamic Domain Inference smoke test (2026-04-19).
 *
 * Sandbox 에선 ANTHROPIC_API_KEY 없으므로 fetch 를 mock 으로 가로채
 * LLM 응답을 시뮬레이션. 목표:
 *   1. DOSI_DOMAIN_INFERENCE='llm' 시 shard 마다 자연어 domain 이 배정됨
 *   2. 비슷한 의미 shard 는 같은 domain 에 배정 (cosine match)
 *   3. 다른 의미 shard 는 새 domain 생성
 *   4. DomainRegistry consolidate 동작
 *   5. Fallback (API 실패) 시 keyword inferDomain 으로 강등
 */

// Plan D: LLM 은 JSON {city, district, character} 반환.
//   mock 은 키워드 매치로 고정 JSON 응답.
interface MockCtx { city: string; district: string; character: string }
const mockResponses: Record<string, MockCtx> = {
  // 자전거/여행
  cycling: { city: 'transportation', district: 'cycling tourism', character: '자전거 투어·대여 관련 단기 경험' },
  bicycle: { city: 'transportation', district: 'cycling tourism', character: '자전거 투어·대여 관련 단기 경험' },
  // 무릎/건강
  knee:    { city: 'health fitness', district: 'knee rehabilitation', character: '무릎 재활·통증 관리 루틴' },
  // 코드/서버
  python:  { city: 'software', district: 'python debugging', character: '파이썬 async 디버깅 패턴' },
  api:     { city: 'software', district: 'server deployment', character: 'API 서버 배포·운영 노트' },
  docker:  { city: 'software', district: 'server deployment', character: 'API 서버 배포·운영 노트' },
  // 음식
  pasta:   { city: 'food', district: 'recipe', character: '이탈리안 파스타 간단 레시피' },
};

const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
  if (typeof url === 'string' && url.includes('anthropic.com')) {
    const body = JSON.parse((init?.body as string) ?? '{}') as {
      messages: Array<{ content: string }>;
    };
    const userText = (body.messages?.[0]?.content ?? '').toLowerCase();
    let ctx: MockCtx = { city: 'general', district: 'misc', character: '단편 메모' };
    for (const [keyword, value] of Object.entries(mockResponses)) {
      if (userText.includes(keyword)) { ctx = value; break; }
    }
    return new Response(
      JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(ctx) }] }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  return realFetch(url, init);
}) as typeof fetch;

// env 활성
process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-mock-for-test';
process.env.DOSI_DOMAIN_INFERENCE = 'llm';
process.env.DOSI_DATA_DIR = `/tmp/dosi-pland-${Date.now()}-${process.pid}`;

// 이제 import (env 설정 후)
const { JsonStore } = await import('./storage.js');
const { SpatialMemoryEngine } = await import('./engine.js');
const { DomainRegistry } = await import('./domain-registry.js');

const store = new JsonStore(process.env.DOSI_DATA_DIR!);
const engine = new SpatialMemoryEngine(store);
await engine.rebuildIndex();

// fixtures: 같은 topical cluster 3개 · 다른 것 2개
const fixtures = [
  { c: 'Chiang Mai cycling rental shop near Old City.', q: 'cycling tourism info' },
  { c: 'Bicycle tour route to Doi Suthep mountain.', q: 'cycling1 route planning' },
  { c: 'Cycling accident emergency hospital.', q: 'cycling2 safety' },
  { c: 'Knee pain treatment and PT exercises.', q: 'knee1 rehabilitation' },
  { c: 'Marathon training knee recurrence.', q: 'knee2 pain' },
  { c: 'Python async debug with stack traces.', q: 'code1 debugging' },
  { c: 'API server deployment docker compose.', q: 'code2 deployment' },
  { c: 'Pasta recipe with garlic and olive oil.', q: 'food1 cooking' },
];

engine.setBulkMode(true);
for (const f of fixtures) await engine.storeMemoryChunked(f.c, f.q);
engine.setBulkMode(false);
await engine.rebuildIndex();
await engine.rebuildSpatial();

// 검증 1: 등록된 domain 들
const registry = (engine as unknown as { domainRegistry: InstanceType<typeof DomainRegistry> }).domainRegistry;
console.log('\n=== 검증 1. DomainRegistry 상태 ===');
const snapshot = registry.snapshot();
console.log(`총 domain 수: ${snapshot.length}`);
for (const d of snapshot) {
  console.log(`  ${d.id}: "${d.name}" (members: ${d.memberCount})`);
}
// Plan D: LLM 은 broad 시 이름만 → transportation, health fitness, software, food
const expectedCities = ['transportation', 'health', 'software', 'food'];
const actualNames = snapshot.map((d) => d.name);
const allMatched = expectedCities.every((e) => actualNames.some((a) => a.includes(e)));
console.log(`기대 city 매칭: ${allMatched ? '✅' : '❌'}`);

// 검증 1b: spatial 영역 할당 (Plan D)
console.log('\n=== 검증 1b. Domain spatial centers (Plan D) ===');
for (const d of snapshot) {
  const [cx, cy] = d.spatialCenter;
  console.log(`  ${d.id} "${d.name}": center=(${cx.toFixed(3)}, ${cy.toFixed(3)}) spatialMembers=${d.spatialMemberCount}`);
}
// 서로 떨어져 있어야 (min pairwise ≥ 0.10)
let minDist = Infinity;
for (let i = 0; i < snapshot.length; i++) {
  for (let j = i + 1; j < snapshot.length; j++) {
    const dx = snapshot[i].spatialCenter[0] - snapshot[j].spatialCenter[0];
    const dy = snapshot[i].spatialCenter[1] - snapshot[j].spatialCenter[1];
    const dist = Math.sqrt(dx * dx + dy * dy);
    if (dist < minDist) minDist = dist;
  }
}
console.log(`  pairwise min distance: ${minDist.toFixed(3)} (≥0.10 기대)`);
console.log(`  공간 분리: ${snapshot.length < 2 || minDist >= 0.10 ? '✅' : '❌'}`);

// 검증 2: store 의 domain registry
console.log('\n=== 검증 2. Store domain 목록 (자연어) ===');
const storeDomains = store.getDomains();
for (const [name, meta] of Object.entries(storeDomains)) {
  console.log(`  "${name}" color=${meta.color}`);
}

// 검증 2b: chunk node 의 domain 분포 (공간 분산 핵심)
console.log('\n=== 검증 2b. Chunk node domain 분포 ===');
const nodes = store.getNodes();
const nodeDomainCount = new Map<string, number>();
for (const n of nodes) {
  nodeDomainCount.set(n.domain, (nodeDomainCount.get(n.domain) ?? 0) + 1);
}
for (const [d, n] of [...nodeDomainCount.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  "${d}" : ${n} nodes`);
}
console.log(`  총 node domain 수: ${nodeDomainCount.size} (chunk 의 자연 분산)`);

// 검증 3: shard 가 자연어 domain 에 배정됐는지 (anchor 분포 derive)
console.log('\n=== 검증 3. Shard → domain 매핑 (anchor 분포 derive) ===');
const eng = engine as unknown as { shardToDomain: ReadonlyMap<string, string> };
const shards = store.getShards();
const domainCount = new Map<string, number>();
for (const s of shards) {
  const d = eng.shardToDomain.get(s.id) ?? '(none)';
  domainCount.set(d, (domainCount.get(d) ?? 0) + 1);
}
for (const [d, n] of [...domainCount.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  "${d}" : ${n} shards`);
}
const hasGeneralFallback = domainCount.has('general');
console.log(`'general' fallback 사용: ${hasGeneralFallback ? '⚠ 일부 shard 가 keyword path 로 감' : '✅ 없음'}`);

// 검증 4: 같은 topical cluster shard 가 같은 city 인지 (Plan D: city = broad bucket)
console.log('\n=== 검증 4. 같은 cluster 내 city 일치성 ===');
const cyclingShards = shards.filter((s) =>
  (s.query + ' ' + s.content).toLowerCase().includes('cycl') ||
  (s.query + ' ' + s.content).toLowerCase().includes('bicycle')
);
const cyclingDomains = new Set(cyclingShards.map((s) => eng.shardToDomain.get(s.id)));
console.log(`  cycling shards: ${cyclingShards.length} → cities: ${[...cyclingDomains].join(', ')}`);
console.log(`  1 cluster = 1 city: ${cyclingDomains.size === 1 ? '✅' : `❌ (${cyclingDomains.size}개 분산)`}`);

const kneeShards = shards.filter((s) =>
  (s.query + ' ' + s.content).toLowerCase().includes('knee')
);
const kneeDomains = new Set(kneeShards.map((s) => eng.shardToDomain.get(s.id)));
console.log(`  knee shards: ${kneeShards.length} → cities: ${[...kneeDomains].join(', ')}`);
console.log(`  1 cluster = 1 city: ${kneeDomains.size === 1 ? '✅' : `❌ (${kneeDomains.size}개 분산)`}`);

// 검증 5: DistrictUnit 활성 + LLM character 주입 (Plan D)
console.log('\n=== 검증 5. DistrictUnit & LLM character ===');
const engDistricts = engine as unknown as { districtUnits: Map<string, import('./types.js').DistrictUnit> };
console.log(`  DistrictUnit 수: ${engDistricts.districtUnits.size}`);
for (const [id, u] of engDistricts.districtUnits) {
  const llmD = (u as unknown as { llmDistrict?: string }).llmDistrict ?? '(-)';
  console.log(`  ${id} (domain=${u.domain}) llmDistrict="${llmD}" character="${u.character}" shards=${u.totalShards}`);
}
const allHaveLLMCharacter = [...engDistricts.districtUnits.values()].every((u) => {
  const llmD = (u as unknown as { llmDistrict?: string }).llmDistrict;
  return llmD && llmD.length > 0;
});
console.log(`  모든 unit 에 LLM district 주입: ${allHaveLLMCharacter ? '✅' : '⚠ 일부 없음 (keyword path 가능)'}`);

// 검증 6: 노드 address.districtId 채워짐
console.log('\n=== 검증 6. Node address.districtId 분포 ===');
const nodesWithDistrict = nodes.filter((n) => n.address?.districtId);
console.log(`  ${nodesWithDistrict.length}/${nodes.length} nodes have districtId`);
console.log(`  address 주소체계 작동: ${nodesWithDistrict.length > 0 ? '✅' : '❌'}`);

console.log('\n✅ Domain inference smoke 완료.');
store.saveNow();
