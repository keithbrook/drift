/**
 * DomainRegistry.spatial* unit test (Plan D · 2026-04-19).
 *
 * Embedding 없이 순수 Float32Array 로 registry 의 spatial 경로를 검증.
 * Sandbox 에서 sharp 가 깨져도 작동.
 *
 * 검증:
 *   1. 신규 domain 마다 spatialCenter 가 서로 떨어짐 (≥0.10 apart)
 *   2. attachSpatial 로 좌표 누적 → spatialCenter 가 실제 분포로 이동
 *   3. getSpatialSpread 가 실측 stdev 반영
 *   4. consolidate merge 시 spatial 필드 합병
 *   5. serialize / deserialize 왕복
 */

import { DomainRegistry } from './domain-registry.js';

function randVec(dim: number, seed: number): Float32Array {
  const v = new Float32Array(dim);
  let s = seed;
  for (let i = 0; i < dim; i++) {
    s = (s * 16807) % 2147483647;
    v[i] = (s / 2147483647) * 2 - 1;
  }
  // normalize
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm);
  for (let i = 0; i < dim; i++) v[i] /= norm;
  return v;
}

const dim = 64;
const reg = new DomainRegistry({ admissionThreshold: 0.99, mergeThreshold: 0.999 }); // effectively always new

// ── 1. 신규 domain pairwise distance ──
const ids: string[] = [];
for (let i = 0; i < 4; i++) {
  const r = reg.assign(randVec(dim, 1000 + i), `city-${i}`);
  ids.push(r.domainId);
}
const snap1 = reg.snapshot();
console.log('\n=== 검증 1. 신규 domain spatial separation ===');
let minPair = Infinity;
for (let i = 0; i < snap1.length; i++) {
  const [a, b] = snap1[i].spatialCenter;
  console.log(`  ${snap1[i].id} "${snap1[i].name}" → (${a.toFixed(3)}, ${b.toFixed(3)})`);
  for (let j = i + 1; j < snap1.length; j++) {
    const [c, d] = snap1[j].spatialCenter;
    const dist = Math.hypot(a - c, b - d);
    if (dist < minPair) minPair = dist;
  }
}
console.log(`  pairwise min: ${minPair.toFixed(3)} — ${minPair >= 0.15 ? '✅' : '❌ (< 0.15)'}`);

// ── 2. attachSpatial → center drift ──
console.log('\n=== 검증 2. attachSpatial 누적 ===');
const firstId = ids[0];
const origCenter = reg.getSpatialCenter(firstId)!;
// 모두 (0.8, 0.8) 근처에 10 shards 추가 → center 가 그 쪽으로 이동해야
for (let k = 0; k < 10; k++) {
  reg.attachSpatial(firstId, 0.8 + (Math.random() - 0.5) * 0.02, 0.8 + (Math.random() - 0.5) * 0.02);
}
const newCenter = reg.getSpatialCenter(firstId)!;
console.log(`  orig=(${origCenter[0].toFixed(3)}, ${origCenter[1].toFixed(3)}) → new=(${newCenter[0].toFixed(3)}, ${newCenter[1].toFixed(3)})`);
const drift = Math.hypot(newCenter[0] - origCenter[0], newCenter[1] - origCenter[1]);
console.log(`  drift: ${drift.toFixed(3)} — ${drift > 0.1 ? '✅ 의미 있는 이동' : '❌ 변화 없음'}`);
console.log(`  new center 가 (0.8, 0.8) 근처: ${Math.hypot(newCenter[0] - 0.8, newCenter[1] - 0.8) < 0.15 ? '✅' : '❌'}`);

// ── 3. getSpatialSpread stdev ──
console.log('\n=== 검증 3. spatialSpread stdev ===');
const spread = reg.getSpatialSpread(firstId);
console.log(`  ${firstId} spread: ${spread.toFixed(4)} (점들이 (0.8, 0.8) ± 0.01 → 작아야)`);
console.log(`  spread < 0.1: ${spread < 0.1 ? '✅' : '❌'}`);

// ── 4. consolidate merge 시 spatial 합병 ──
console.log('\n=== 검증 4. consolidate 후 spatial 합병 ===');
const reg2 = new DomainRegistry({ admissionThreshold: 0.5, mergeThreshold: 0.5 });
const v1 = randVec(dim, 99);
const v1_similar = new Float32Array(v1);
for (let i = 0; i < dim; i++) v1_similar[i] += (Math.random() - 0.5) * 0.05; // 거의 같은 방향
const r1 = reg2.assign(v1, 'A');
const r2 = reg2.assign(v1_similar, 'B'); // similar → admit to same dom
console.log(`  1st: isNew=${r1.isNew}, 2nd: isNew=${r2.isNew}`);
reg2.attachSpatial(r1.domainId, 0.2, 0.2);
reg2.attachSpatial(r1.domainId, 0.25, 0.25);
// r2 는 r1 에 흡수됐을 테지만, 일단 force consolidate 시도
reg2.consolidate();
const after = reg2.snapshot();
console.log(`  after consolidate: ${after.length} domains`);
for (const d of after) {
  console.log(`    ${d.id} "${d.name}" members=${d.memberCount} spatialMembers=${d.spatialMemberCount} center=(${d.spatialCenter[0].toFixed(3)}, ${d.spatialCenter[1].toFixed(3)})`);
}
console.log(`  merged into 1 domain: ${after.length === 1 ? '✅' : '❌'}`);

// ── 5. serialize / deserialize 왕복 ──
console.log('\n=== 검증 5. serialize / deserialize 왕복 ===');
const s = reg.serialize();
const reg3 = DomainRegistry.deserialize(s);
const snap3 = reg3.snapshot();
const snap1_post = reg.snapshot();
const ok = snap3.length === snap1_post.length && snap3.every((d, i) => {
  const o = snap1_post[i];
  return d.id === o.id && d.name === o.name && d.memberCount === o.memberCount &&
    Math.abs(d.spatialCenter[0] - o.spatialCenter[0]) < 1e-6 &&
    Math.abs(d.spatialCenter[1] - o.spatialCenter[1]) < 1e-6;
});
console.log(`  domain 수 일치: ${snap3.length} vs ${snap1_post.length}`);
console.log(`  spatialCenter 완전 일치: ${ok ? '✅' : '❌'}`);

console.log('\n✅ DomainRegistry spatial 단위 테스트 완료.');
