/**
 * Plan D · Post-ingest replacement pass smoke (2026-04-19).
 *
 * 검증: bulkMode 인제스트 + repositionByPlanD 이 직접 Plan D 인제스트
 * (test-address-context-roundtrip) 와 동등한 공간 품질을 내는가?
 *
 * Flow (retrieval-alpha 와 동일):
 *   1. bulkMode ON → 12 fixtures 인제스트 (centroid+jitter)
 *   2. buildCrossShardEdges
 *   3. bulkMode OFF + flushStore + rebuildBM25Sync + rebuildIndex
 *   4. repositionByPlanD  ← 이번 신규 훅
 *   5. rebuildSpatial
 *
 * 기대: 재배치 후 separation ratio ≥ 1.3, intra-inter cosine gap ≥ 0.05.
 *       (사용자 roundtrip 실행 결과: 직접 Plan D 는 43.15 / 0.203 / 0.615)
 */

interface MockCtx { city: string; district: string; character: string }
const mockResponses: Record<string, MockCtx> = {
  cycling: { city: 'transportation', district: 'cycling tourism', character: '자전거 투어·대여·안전 치앙마이 단기 경험' },
  bicycle: { city: 'transportation', district: 'cycling tourism', character: '자전거 투어·대여·안전 치앙마이 단기 경험' },
  bike:    { city: 'transportation', district: 'cycling tourism', character: '자전거 투어·대여·안전 치앙마이 단기 경험' },
  knee:    { city: 'health fitness', district: 'knee rehabilitation', character: '무릎 통증·재활·러닝 복귀 루틴' },
  marathon:{ city: 'health fitness', district: 'knee rehabilitation', character: '무릎 통증·재활·러닝 복귀 루틴' },
  rehab:   { city: 'health fitness', district: 'knee rehabilitation', character: '무릎 통증·재활·러닝 복귀 루틴' },
  python:  { city: 'software', district: 'python debugging', character: '파이썬 async 디버깅·로깅 패턴' },
  async:   { city: 'software', district: 'python debugging', character: '파이썬 async 디버깅·로깅 패턴' },
  docker:  { city: 'software', district: 'server deployment', character: 'API 서버·Docker 배포·헬스체크' },
  api:     { city: 'software', district: 'server deployment', character: 'API 서버·Docker 배포·헬스체크' },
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

process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-mock-for-test';
process.env.DOSI_DOMAIN_INFERENCE = 'llm';
process.env.DOSI_DATA_DIR = `/tmp/dosi-reposition-${Date.now()}-${process.pid}`;

const { JsonStore } = await import('./storage.js');
const { SpatialMemoryEngine } = await import('./engine.js');

const store = new JsonStore(process.env.DOSI_DATA_DIR!);
const engine = new SpatialMemoryEngine(store);
await engine.rebuildIndex();

const fixtures = [
  { c: 'Chiang Mai cycling rental shop near Tha Phae gate. Tour route options.', q: 'cycling rental' },
  { c: 'Bicycle tour to Doi Suthep with group lunch break.', q: 'bicycle mountain tour' },
  { c: 'Bike helmet rule and safety gear for Old City cycling.', q: 'bike safety' },
  { c: 'Knee pain after marathon — PT exercises for recurrence.', q: 'knee marathon rehab' },
  { c: 'Running recovery plan — light knee rehab, ice, 4 weeks.', q: 'knee recovery plan' },
  { c: 'Marathon training volume adjusted after knee flare.', q: 'marathon knee volume' },
  { c: 'Python async debug — stack trace capture and loop introspect.', q: 'python async debug' },
  { c: 'Python asyncio logging with structured context propagation.', q: 'python async logging' },
  { c: 'API server Docker compose with healthcheck endpoint.', q: 'docker api compose' },
  { c: 'Docker container orchestration for API blue-green deploy.', q: 'docker api deploy' },
  { c: 'Pasta recipe with garlic olive oil, fresh parsley, lemon zest.', q: 'pasta oil recipe' },
  { c: 'Simple spaghetti recipe — tomato, basil, parmesan.', q: 'spaghetti recipe' },
];

// ─── Phase 1: bulk 인제스트 (retrieval-alpha 와 동일 패턴) ───────
console.log(`\n=== Phase 1 · bulkMode 인제스트 ${fixtures.length}개 ===`);
engine.setBulkMode(true);
for (let i = 0; i < fixtures.length; i++) {
  const f = fixtures[i];
  await engine.storeMemoryChunked(f.c, f.q);
  process.stdout.write(`  [${i + 1}/${fixtures.length}] ${f.q}\r`);
}
console.log();

const snapAfterBulk = engine.getDistrictRegistrySnapshot();
console.log(`bulk 후 district units: ${snapAfterBulk.units} (mode=${snapAfterBulk.mode})`);

// bulk 직후 배치 확인 (centroid+jitter 여야 — 모두 한 곳에 몰려있음)
const nodesAfterBulk = store.getNodes();
const bulkClusters = new Map<string, number>();
for (const n of nodesAfterBulk) {
  const bx = Math.round(n.x * 10) / 10;
  const by = Math.round(n.y * 10) / 10;
  const key = `${bx},${by}`;
  bulkClusters.set(key, (bulkClusters.get(key) ?? 0) + 1);
}
const topBulkBucket = Math.max(...bulkClusters.values());
console.log(`bulk 후 top bucket: ${topBulkBucket}/${nodesAfterBulk.length} (몰려있어야 정상)`);

// ─── Phase 2: post-processing (retrieval-alpha step 2-5) ───────
console.log(`\n=== Phase 2 · buildCrossShardEdges ===`);
const { edgesAdded } = engine.buildCrossShardEdges();
console.log(`  edges added: ${edgesAdded}`);

console.log(`\n=== Phase 3 · bulkMode OFF + flush + rebuildBM25Sync + rebuildIndex ===`);
engine.setBulkMode(false);
engine.flushStore();
engine.rebuildBM25Sync();
await engine.rebuildIndex();
console.log('  인덱스 재구축 완료');

// ─── Phase 4: repositionByPlanD (신규 훅) ───────────────────────
console.log(`\n=== Phase 4 · repositionByPlanD (신규) ===`);
const repoRes = await engine.repositionByPlanD();
console.log(`  repositioned: ${repoRes.repositioned}/${repoRes.totalNodes}`);
console.log(`  noCache: ${repoRes.noCache}`);
console.log(`  failed: ${repoRes.failed}`);

// ─── Phase 5: rebuildSpatial ───────────────────────────────────
console.log(`\n=== Phase 5 · rebuildSpatial ===`);
await engine.rebuildSpatial();

// ─── 검증 ───────────────────────────────────────────────────────
const nodes = store.getNodes();
console.log(`\n최종 nodes=${nodes.length}`);

// 배치 dump
const byDistrict = new Map<string, typeof nodes>();
for (const n of nodes) {
  const did = n.address?.districtId ?? '(none)';
  const arr = byDistrict.get(did);
  if (arr) arr.push(n);
  else byDistrict.set(did, [n]);
}
console.log(`\n=== 최종 주소 분포 ===`);
for (const [did, ns] of [...byDistrict.entries()].sort()) {
  const cities = new Set(ns.map((n) => n.domain));
  console.log(`  ${did} · cities=${[...cities].join(',')} · n=${ns.length}`);
  for (const n of ns) console.log(`     (${n.x.toFixed(3)}, ${n.y.toFixed(3)}) ${n.label.slice(0, 40)}`);
}

// A. 공간 배치 품질
function dist(a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = a.x - b.x, dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy);
}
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
const ratioS = avgIntraS > 0 ? avgInterS / avgIntraS : 0;
console.log(`\n=== A. 공간 separation ===`);
console.log(`  intra=${avgIntraS.toFixed(3)} · inter=${avgInterS.toFixed(3)} · ratio=${ratioS.toFixed(2)} ${ratioS >= 1.3 ? '✅' : '❌'}`);

// B. 시맨틱 gap
const vectorMap = (engine as unknown as {
  embeddingIndex: { getVectors(): Map<string, Float32Array> };
}).embeddingIndex.getVectors();
function cos(a: Float32Array, b: Float32Array): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  if (na < 1e-9 || nb < 1e-9) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
const nodesWithVec = nodes.filter((n) => vectorMap.has(n.id));
let intraC: number[] = [], interC: number[] = [];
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
const deltaC = avgIntraC - avgInterC;
console.log(`\n=== B. 시맨틱 gap ===`);
console.log(`  intra=${avgIntraC.toFixed(3)} · inter=${avgInterC.toFixed(3)} · gap=${deltaC.toFixed(3)} ${deltaC >= 0.05 ? '✅' : '❌'}`);

console.log(`\n╔════════════════════════════════════════════════╗`);
console.log(`║ 요약 (bulk + repositionByPlanD)                 ║`);
console.log(`╠════════════════════════════════════════════════╣`);
console.log(`║ reposition: ${repoRes.repositioned}/${repoRes.totalNodes} (noCache=${repoRes.noCache}, failed=${repoRes.failed})`);
console.log(`║ A. 공간 separation ratio : ${ratioS.toFixed(2).padStart(6)}  ${ratioS >= 1.3 ? '✅' : '❌'}`);
console.log(`║ B. 시맨틱 intra-inter    : ${deltaC.toFixed(3).padStart(6)}  ${deltaC >= 0.05 ? '✅' : '❌'}`);
console.log(`║ 참고: 직접 Plan D 경로는 43.15 / 0.203 (address-context-roundtrip)`);
console.log(`╚════════════════════════════════════════════════╝`);

store.saveNow();
console.log(`\ndata dir: ${process.env.DOSI_DATA_DIR}`);
