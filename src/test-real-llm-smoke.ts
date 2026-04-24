/**
 * 진짜 LLM smoke (2026-04-19).
 *
 * 목적: 다음 세 가지를 한 번에 명확하게 답한다.
 *   ① ANTHROPIC_API_KEY 가 실제로 인증되는가 (1회 ping)
 *   ② DOSI_DOMAIN_INFERENCE=llm 환경이 프로세스에 정확히 전달됐는가
 *   ③ bulk + repositionByPlanD 경로가 진짜 Haiku 로 동작하면
 *      mock 결과 (12/12, A=46.16, B=0.215) 와 동등한 품질을 내는가
 *
 * 비용: 12 chunks × Haiku ≈ $0.005 (1센트 미만)
 * 시간: 10~30초
 *
 * 실행:
 *   export DOSI_DOMAIN_INFERENCE=llm
 *   export ANTHROPIC_API_KEY=sk-ant-...
 *   npx tsx src/test-real-llm-smoke.ts
 */

// ── 0. 환경 진단 ─────────────────────────────────────
const env = {
  mode: process.env.DOSI_DOMAIN_INFERENCE,
  keyLen: process.env.ANTHROPIC_API_KEY?.length ?? 0,
  keyPrefix: process.env.ANTHROPIC_API_KEY?.slice(0, 12) ?? '(none)',
  model: process.env.DOSI_DOMAIN_MODEL ?? '(default: claude-haiku-4-5-20251001)',
};
console.log('═══ ENV ═══');
console.log(`  DOSI_DOMAIN_INFERENCE = [${env.mode ?? 'NOT SET'}]`);
console.log(`  ANTHROPIC_API_KEY     = ${env.keyPrefix}... (length ${env.keyLen})`);
console.log(`  DOSI_DOMAIN_MODEL     = ${env.model}`);

if (env.mode !== 'llm' && env.mode !== 'hybrid') {
  console.error(`\n❌ FAIL: DOSI_DOMAIN_INFERENCE 가 'llm' 또는 'hybrid' 여야 합니다. 현재: [${env.mode ?? 'NOT SET'}]`);
  console.error(`   해결: export DOSI_DOMAIN_INFERENCE=llm`);
  process.exit(1);
}
if (env.keyLen < 50) {
  console.error(`\n❌ FAIL: ANTHROPIC_API_KEY 가 너무 짧습니다 (length=${env.keyLen}). 정상 키는 100+ 글자.`);
  console.error(`   해결: export ANTHROPIC_API_KEY=sk-ant-api03-...`);
  process.exit(1);
}

// ── 1. Anthropic ping ────────────────────────────────
console.log('\n═══ PING ═══');
console.log('  Anthropic /v1/messages 1회 호출…');
const t0 = Date.now();
const pingResp = await fetch('https://api.anthropic.com/v1/messages', {
  method: 'POST',
  headers: {
    'x-api-key': process.env.ANTHROPIC_API_KEY!,
    'anthropic-version': '2023-06-01',
    'content-type': 'application/json',
  },
  body: JSON.stringify({
    model: process.env.DOSI_DOMAIN_MODEL ?? 'claude-haiku-4-5-20251001',
    max_tokens: 20,
    messages: [{ role: 'user', content: 'Reply only with the single word: pong' }],
  }),
});
const pingMs = Date.now() - t0;
if (!pingResp.ok) {
  const errText = await pingResp.text();
  console.error(`\n❌ FAIL: Anthropic API ${pingResp.status} (${pingMs}ms)`);
  console.error(`   응답: ${errText.slice(0, 300)}`);
  if (pingResp.status === 401) console.error('   → 키 자체가 invalid (오타·만료·revoke).');
  if (pingResp.status === 403) console.error('   → 키는 valid 하지만 모델 권한 없음.');
  if (pingResp.status === 429) console.error('   → rate limit. 잠시 후 재시도.');
  process.exit(1);
}
const pingJson = await pingResp.json();
const pingText = pingJson?.content?.[0]?.text ?? '(empty)';
console.log(`  ✅ 응답: "${pingText.trim()}" (${pingMs}ms)`);
console.log(`  → 키 인증 + 모델 호출 권한 정상`);

// ── 2. 실제 bulk + repositionByPlanD 파이프라인 ──────
process.env.DOSI_DATA_DIR = `/tmp/dosi-real-llm-${Date.now()}-${process.pid}`;
console.log(`\n═══ PIPELINE ═══`);
console.log(`  DOSI_DATA_DIR = ${process.env.DOSI_DATA_DIR}`);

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

// Phase 1: bulk ingest (실제 Haiku 호출됨)
console.log(`\n  Phase 1 · bulk ingest ${fixtures.length}개 (실제 Haiku 호출)`);
const ing0 = Date.now();
engine.setBulkMode(true);
for (let i = 0; i < fixtures.length; i++) {
  const f = fixtures[i];
  await engine.storeMemoryChunked(f.c, f.q);
  process.stdout.write(`    [${i + 1}/${fixtures.length}] ${f.q.padEnd(30)}\r`);
}
const ingMs = Date.now() - ing0;
console.log(`\n  ✅ ingest 완료: ${(ingMs / 1000).toFixed(1)}s (${(ingMs / fixtures.length).toFixed(0)}ms/fixture)`);
if (ingMs < 1000) {
  console.error(`\n⚠️  WARN: ingest 가 너무 빠름 (${ingMs}ms). LLM 호출이 실제로 안 됐을 가능성.`);
}

// Phase 2-3: post-processing
console.log(`\n  Phase 2-3 · post-processing`);
engine.buildCrossShardEdges();
engine.setBulkMode(false);
engine.flushStore();
engine.rebuildBM25Sync();
await engine.rebuildIndex();

// Phase 4: repositionByPlanD (검증 핵심)
console.log(`\n  Phase 4 · repositionByPlanD (실제 캐시 hit 측정)`);
const rp0 = Date.now();
const rpRes = await engine.repositionByPlanD();
console.log(`  결과: repositioned=${rpRes.repositioned}/${rpRes.totalNodes} · noCache=${rpRes.noCache} · failed=${rpRes.failed} · ${((Date.now() - rp0) / 1000).toFixed(2)}s`);

// Phase 5: rebuildSpatial
await engine.rebuildSpatial();

// ── 3. 품질 측정 ────────────────────────────────────
const nodes = store.getNodes();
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

// 주소 분포
console.log(`\n═══ 최종 주소 분포 ═══`);
const byDistrict = new Map<string, typeof nodes>();
for (const n of nodes) {
  const did = n.address?.districtId ?? '(none)';
  const arr = byDistrict.get(did);
  if (arr) arr.push(n);
  else byDistrict.set(did, [n]);
}
for (const [did, ns] of [...byDistrict.entries()].sort()) {
  const cities = new Set(ns.map((n) => n.domain));
  console.log(`  ${did} · cities=${[...cities].join(',')} · n=${ns.length}`);
}

// ── 4. PASS/FAIL 판정 ────────────────────────────────
const checks = [
  { name: 'API 인증',         pass: true,                         note: `(ping ${pingMs}ms)` },
  { name: 'LLM 호출 발생',     pass: ingMs >= 1000,                note: `ingest ${(ingMs/1000).toFixed(1)}s` },
  { name: 'reposition 실행',   pass: rpRes.repositioned === rpRes.totalNodes, note: `${rpRes.repositioned}/${rpRes.totalNodes}` },
  { name: '캐시 hit (noCache)', pass: rpRes.noCache === 0,         note: `noCache=${rpRes.noCache}` },
  { name: '공간 separation',   pass: ratioS >= 1.3,                note: `ratio=${ratioS.toFixed(2)} (참고 mock=46.16)` },
  { name: '시맨틱 gap',         pass: deltaC >= 0.05,               note: `gap=${deltaC.toFixed(3)} (참고 mock=0.215)` },
];

console.log(`\n╔════════════════════════════════════════════════════════════╗`);
console.log(`║                    최종 판정                                ║`);
console.log(`╠════════════════════════════════════════════════════════════╣`);
for (const c of checks) {
  const sym = c.pass ? '✅' : '❌';
  console.log(`║  ${sym}  ${c.name.padEnd(20)} ${c.note}`);
}
console.log(`╚════════════════════════════════════════════════════════════╝`);

const allPass = checks.every((c) => c.pass);
if (!allPass) {
  console.error(`\n❌ 일부 check 실패. 위 표 참조.`);
  process.exit(1);
}
console.log(`\n✅ ALL PASS — bulk + repositionByPlanD 가 실제 LLM 으로도 정상 동작.`);
console.log(`   다음: 본 벤치 (run-qa-ablation.ts) 로 진행 가능.`);
