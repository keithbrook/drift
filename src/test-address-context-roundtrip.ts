/**
 * Plan D · Address → Context roundtrip verification (2026-04-19).
 *
 * 목표: "맥락 정보가 주소체계로 인코딩/회수되는가?"
 *
 * Smoke test 와 달리 **bulkMode=false** — Plan D placeBySpatialContext 가
 * 실제로 동작하는 경로로 검증. 벤치(retrieval-alpha) 는 bulkMode=true 여서
 * Plan D 를 bypass 하므로, 이 테스트가 "Plan D 가 이론대로 주소체계를
 * 만드는가" 를 검증하는 유일한 경로.
 *
 * 체크 항목:
 *   A. 공간 배치 품질 — 같은 district 내 spatial 거리 < 다른 district.
 *   B. 시맨틱 일관성 — 같은 district 내 embedding cosine > 다른 district.
 *   C. Address → content roundtrip — districtId 로 node 들 모았을 때
 *      district.character 가 실제 narrative 와 일치 (cosine 상위).
 *   D. Query routing — 학습 안 된 유사 쿼리를 resolveContext 에 주면
 *      올바른 district 의 citation 이 top-1 에 나옴.
 *
 * Anthropic API 는 mock — smoke 와 같은 키워드 매치로 SpatialContext 반환.
 */

// ── 1. Mock fetch (Anthropic only) ────────────────────────────────
interface MockCtx { city: string; district: string; character: string }
const mockResponses: Record<string, MockCtx> = {
  // 자전거/여행 → transportation / cycling tourism
  cycling: { city: 'transportation', district: 'cycling tourism', character: '자전거 투어·대여·안전 관련 치앙마이 단기 경험' },
  bicycle: { city: 'transportation', district: 'cycling tourism', character: '자전거 투어·대여·안전 관련 치앙마이 단기 경험' },
  bike:    { city: 'transportation', district: 'cycling tourism', character: '자전거 투어·대여·안전 관련 치앙마이 단기 경험' },
  // 무릎/건강
  knee:    { city: 'health fitness', district: 'knee rehabilitation', character: '무릎 통증·재활·러닝 복귀 루틴 메모' },
  marathon:{ city: 'health fitness', district: 'knee rehabilitation', character: '무릎 통증·재활·러닝 복귀 루틴 메모' },
  rehab:   { city: 'health fitness', district: 'knee rehabilitation', character: '무릎 통증·재활·러닝 복귀 루틴 메모' },
  // 코드/서버
  python:  { city: 'software', district: 'python debugging', character: '파이썬 async 디버깅·로깅 패턴' },
  async:   { city: 'software', district: 'python debugging', character: '파이썬 async 디버깅·로깅 패턴' },
  docker:  { city: 'software', district: 'server deployment', character: 'API 서버·Docker 배포·헬스체크' },
  api:     { city: 'software', district: 'server deployment', character: 'API 서버·Docker 배포·헬스체크' },
  // 음식
  pasta:   { city: 'food', district: 'italian recipes', character: '이탈리안 파스타·올리브오일 레시피' },
  recipe:  { city: 'food', district: 'italian recipes', character: '이탈리안 파스타·올리브오일 레시피' },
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

// ── 2. env (import 전에) ──────────────────────────────────────────
process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-mock-for-test';
process.env.DOSI_DOMAIN_INFERENCE = 'llm';
process.env.DOSI_DATA_DIR = `/tmp/dosi-roundtrip-${Date.now()}-${process.pid}`;

// ── 3. imports ────────────────────────────────────────────────────
const { JsonStore } = await import('./storage.js');
const { SpatialMemoryEngine } = await import('./engine.js');
const { embed } = await import('./embedding.js');

const store = new JsonStore(process.env.DOSI_DATA_DIR!);
const engine = new SpatialMemoryEngine(store);
await engine.rebuildIndex();

// ── 4. Fixtures — 4 개 district × 2-3 shard 씩 ────────────────────
// 각 shard 는 single-chunk (≤ ~200자) 로 짧게 — chunker 분해 변수 최소화.
const fixtures = [
  // cycling tourism (3)
  { c: 'Chiang Mai cycling rental shop near Tha Phae gate. Tour route options.', q: 'cycling rental' },
  { c: 'Bicycle tour to Doi Suthep with group lunch break.', q: 'bicycle mountain tour' },
  { c: 'Bike helmet rule and safety gear for Old City cycling.', q: 'bike safety' },
  // knee rehabilitation (3)
  { c: 'Knee pain after marathon — PT exercises for recurrence.', q: 'knee marathon rehab' },
  { c: 'Running recovery plan — light knee rehab, ice, 4 weeks.', q: 'knee recovery plan' },
  { c: 'Marathon training volume adjusted after knee flare.', q: 'marathon knee volume' },
  // python debugging (2)
  { c: 'Python async debug — stack trace capture and loop introspect.', q: 'python async debug' },
  { c: 'Python asyncio logging with structured context propagation.', q: 'python async logging' },
  // server deployment (2)
  { c: 'API server Docker compose with healthcheck endpoint.', q: 'docker api compose' },
  { c: 'Docker container orchestration for API blue-green deploy.', q: 'docker api deploy' },
  // italian recipes (2)
  { c: 'Pasta recipe with garlic olive oil, fresh parsley, lemon zest.', q: 'pasta oil recipe' },
  { c: 'Simple spaghetti recipe — tomato, basil, parmesan.', q: 'spaghetti recipe' },
];

console.log(`\n=== Ingesting ${fixtures.length} shards (bulkMode OFF — Plan D 실행) ===`);
for (let i = 0; i < fixtures.length; i++) {
  const f = fixtures[i];
  await engine.storeMemoryChunked(f.c, f.q);
  process.stdout.write(`  [${i + 1}/${fixtures.length}] ${f.q}\r`);
}
console.log();

await engine.rebuildIndex();
await engine.rebuildSpatial();

// ── 5. 현재 상태 dump ────────────────────────────────────────────
const nodes = store.getNodes();
const shards = store.getShards();
console.log(`\nnodes=${nodes.length} · shards=${shards.length}`);

// 노드별 (city=domain, districtId, 좌표)
const byDistrict = new Map<string, typeof nodes>();
for (const n of nodes) {
  const did = n.address?.districtId ?? '(none)';
  const arr = byDistrict.get(did);
  if (arr) arr.push(n);
  else byDistrict.set(did, [n]);
}
console.log(`\n=== 주소 분포 (districtId 별) ===`);
for (const [did, ns] of [...byDistrict.entries()].sort()) {
  const cities = new Set(ns.map((n) => n.domain));
  console.log(`  ${did} · cities=${[...cities].join(',')} · n=${ns.length}`);
  for (const n of ns) console.log(`     (${n.x.toFixed(3)}, ${n.y.toFixed(3)}) ${n.label.slice(0, 40)}`);
}

// ── 6. Embedding 기반 분석을 위한 벡터 확보 ─────────────────────────
// engine.embeddingIndex 는 internal — getVectors() 는 public 일 것.
const vectorMap = (engine as unknown as {
  embeddingIndex: { getVectors(): Map<string, Float32Array> };
}).embeddingIndex.getVectors();

function cos(a: Float32Array, b: Float32Array): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  if (na < 1e-9 || nb < 1e-9) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function dist(a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = a.x - b.x, dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy);
}

// ── Check A — 공간 배치: intra < inter ? ────────────────────────
console.log(`\n=== A. 공간 배치 품질 ===`);
let intraS: number[] = [], interS: number[] = [];
for (let i = 0; i < nodes.length; i++) {
  for (let j = i + 1; j < nodes.length; j++) {
    const d = dist(nodes[i], nodes[j]);
    const di = nodes[i].address?.districtId, dj = nodes[j].address?.districtId;
    if (di && dj && di === dj) intraS.push(d);
    else if (di && dj) interS.push(d);
  }
}
const avgIntraS = intraS.length ? intraS.reduce((a, b) => a + b, 0) / intraS.length : 0;
const avgInterS = interS.length ? interS.reduce((a, b) => a + b, 0) / interS.length : 0;
console.log(`  intra-district 거리 평균: ${avgIntraS.toFixed(3)} (n=${intraS.length})`);
console.log(`  inter-district 거리 평균: ${avgInterS.toFixed(3)} (n=${interS.length})`);
const ratioS = avgIntraS > 0 ? avgInterS / avgIntraS : 0;
console.log(`  separation ratio (inter/intra) = ${ratioS.toFixed(2)} ${ratioS >= 1.3 ? '✅ (≥1.3 기대)' : '❌ (너무 낮음 — 공간이 맥락 반영 못 함)'}`);

// ── Check B — 시맨틱 일관성: intra embedding cosine > inter ────
console.log(`\n=== B. 시맨틱 일관성 (embedding cosine) ===`);
let intraC: number[] = [], interC: number[] = [];
const nodesWithVec = nodes.filter((n) => vectorMap.has(n.id));
for (let i = 0; i < nodesWithVec.length; i++) {
  const va = vectorMap.get(nodesWithVec[i].id)!;
  for (let j = i + 1; j < nodesWithVec.length; j++) {
    const vb = vectorMap.get(nodesWithVec[j].id)!;
    const c = cos(va, vb);
    const di = nodesWithVec[i].address?.districtId, dj = nodesWithVec[j].address?.districtId;
    if (di && dj && di === dj) intraC.push(c);
    else if (di && dj) interC.push(c);
  }
}
const avgIntraC = intraC.length ? intraC.reduce((a, b) => a + b, 0) / intraC.length : 0;
const avgInterC = interC.length ? interC.reduce((a, b) => a + b, 0) / interC.length : 0;
console.log(`  intra-district cosine 평균: ${avgIntraC.toFixed(3)} (n=${intraC.length})`);
console.log(`  inter-district cosine 평균: ${avgInterC.toFixed(3)} (n=${interC.length})`);
const deltaC = avgIntraC - avgInterC;
console.log(`  gap (intra - inter) = ${deltaC.toFixed(3)} ${deltaC >= 0.05 ? '✅ (≥0.05 기대)' : '❌ (district 가 시맨틱 일관성 없음)'}`);

// ── Check C — Address → content roundtrip ───────────────────────
console.log(`\n=== C. Address roundtrip (district.character ↔ member narrative) ===`);
const engAny = engine as unknown as {
  districtUnits: Map<string, { character: string; llmDistrict?: string; domain: string }>;
};
const characterCosines: number[] = [];
for (const [did, ns] of byDistrict) {
  if (did === '(none)') continue;
  const unit = engAny.districtUnits.get(did);
  if (!unit) { console.log(`  ${did}: (DistrictUnit 없음)`); continue; }
  // character 문자열을 embed → member 노드 벡터와 평균 cosine
  if (!unit.character) { console.log(`  ${did}: character 비어있음 (keyword path)`); continue; }
  const charVec = await embed(unit.character);
  const cosines = ns
    .map((n) => vectorMap.get(n.id))
    .filter((v): v is Float32Array => v != null)
    .map((v) => cos(charVec, v));
  const avg = cosines.length ? cosines.reduce((a, b) => a + b, 0) / cosines.length : 0;
  characterCosines.push(avg);
  const llmD = unit.llmDistrict ?? '(-)';
  console.log(`  ${did} [llmDistrict="${llmD}"]`);
  console.log(`    character="${unit.character.slice(0, 50)}..."`);
  console.log(`    member→character cos 평균 = ${avg.toFixed(3)} (n=${cosines.length})`);
}
const avgCharCos = characterCosines.length
  ? characterCosines.reduce((a, b) => a + b, 0) / characterCosines.length
  : 0;
console.log(`  전체 평균 = ${avgCharCos.toFixed(3)} ${avgCharCos >= 0.60 ? '✅ (≥0.60 기대)' : '❌ (character 가 members 와 동떨어짐)'}`);

// ── Check D — Query routing ────────────────────────────────────
console.log(`\n=== D. Query routing (영어 쿼리 · BGE-en 정상 범위) ===`);
// 언어 일치 (fixture 영어 → 쿼리 영어). 한국어 쿼리는 BGE-en cross-lingual
// 한계로 routing 실패할 수 있어 "주소체계 활용 여부" 판단에 부적합.
const routingCases = [
  { q: 'Chiang Mai cycling rental',     expectedDistrictHint: 'cycling',  expectedCity: 'transportation' },
  { q: 'knee marathon rehab exercises', expectedDistrictHint: 'knee',     expectedCity: 'health fitness' },
  { q: 'python async debug stack',      expectedDistrictHint: 'python',   expectedCity: 'software' },
  { q: 'docker compose healthcheck',    expectedDistrictHint: 'docker',   expectedCity: 'software' },
  { q: 'pasta olive oil recipe',        expectedDistrictHint: 'pasta',    expectedCity: 'food' },
];
let routingHit = 0;
let cityHit = 0;
for (const { q, expectedDistrictHint, expectedCity } of routingCases) {
  const ctx = await engine.resolveContext(q, 5);
  const topShard = ctx.relevantShards?.[0];
  const snippet = (topShard?.content ?? '').toLowerCase();
  const hit = snippet.includes(expectedDistrictHint.toLowerCase());
  if (hit) routingHit++;
  // top-1 shard 의 anchor 노드의 domain(city) 도 확인 — 주소체계 활용 증거
  let topCity = '(?)';
  if (topShard && topShard.anchorNodeIds.length > 0) {
    const n = store.getNode(topShard.anchorNodeIds[0]);
    topCity = n?.domain ?? '(?)';
  }
  const cityMatch = topCity === expectedCity;
  if (cityMatch) cityHit++;
  if (!topShard) {
    console.log(`  "${q}" → (no match · relevantShards empty) ❌`);
  } else {
    const tag = hit ? '✅' : `❌ keyword:${expectedDistrictHint}`;
    console.log(`  "${q}"`);
    console.log(`    → top-1 city="${topCity}" [expect ${expectedCity}] ${cityMatch ? '✅' : '❌'}`);
    console.log(`    → snippet="${snippet.slice(0, 70)}" ${tag}`);
  }
}
console.log(`  keyword hit: ${routingHit}/${routingCases.length} ${routingHit >= 4 ? '✅' : '⚠️'}`);
console.log(`  city  hit: ${cityHit}/${routingCases.length} ${cityHit >= 4 ? '✅' : '⚠️'}`);

// ── 요약 ────────────────────────────────────────────────────────
console.log(`\n╔════════════════════════════════════════════════╗`);
console.log(`║ 요약                                              ║`);
console.log(`╠════════════════════════════════════════════════╣`);
console.log(`║ A. 공간 separation ratio   : ${ratioS.toFixed(2).padStart(6)}         ${ratioS >= 1.3 ? '✅' : '❌'} ║`);
console.log(`║ B. 시맨틱 intra-inter gap  : ${deltaC.toFixed(3).padStart(6)}         ${deltaC >= 0.05 ? '✅' : '❌'} ║`);
console.log(`║ C. character ↔ member cos : ${avgCharCos.toFixed(3).padStart(6)}         ${avgCharCos >= 0.60 ? '✅' : '❌'} ║`);
console.log(`║ D. keyword hit             : ${routingHit}/${routingCases.length}              ${routingHit >= 4 ? '✅' : '⚠️'} ║`);
console.log(`║ D. city hit (주소 정렬)   : ${cityHit}/${routingCases.length}              ${cityHit >= 4 ? '✅' : '⚠️'} ║`);
console.log(`╚════════════════════════════════════════════════╝`);

store.saveNow();
console.log(`\ndata dir: ${process.env.DOSI_DATA_DIR}`);
