/**
 * V3 vs V1 layout — 토큰 오버헤드 측정 (2026-04-18).
 * 같은 relevantShards 로 두 layout 렌더링 후 토큰 차이 계산.
 */

import { JsonStore } from './storage.js';
import { SpatialMemoryEngine } from './engine.js';
import { renderScenePrompt } from './prompt-renderer.js';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const dir = mkdtempSync(join(tmpdir(), 'dosi-v1v3-'));
const store = new JsonStore(dir);
store.setDomain('health', { label: 'health', color: '#bac4d4' });
store.saveNow();
const engine = new SpatialMemoryEngine(store);
await engine.rebuildIndex();

const fixtures = [
  { c: 'Chiang Mai cycling rental 100 baht per day in Old City. Mae Sa route for beginners.', q: 'chiangmai cycling rental' },
  { c: 'Chiang Mai cycling tour — 14km uphill to Doi Suthep, recommend 5am start for cooler weather.', q: 'chiangmai cycling doisuthep' },
  { c: 'If cycling accident in Chiang Mai, Lanna Hospital is closest. Pre-confirm emergency payment.', q: 'chiangmai cycling hospital' },
  { c: 'Knee pain diagnosed as IT band tightness at PT. Treatment: foam rolling + clam shell exercise.', q: 'knee pain PT' },
  { c: 'Back-of-knee pain is hamstring adhesion. PT prescribed deep tissue massage therapy.', q: 'back knee pain' },
  { c: 'Marathon training knee pain recurrence — reduce weekly mileage 30% and observe for 2 weeks.', q: 'marathon knee pain' },
];

engine.setBulkMode(true);
for (const f of fixtures) await engine.storeMemoryChunked(f.c, f.q);
engine.setBulkMode(false);
await engine.rebuildIndex();
await engine.rebuildSpatial();

const ctx = await engine.resolveContext('knee pain');
const internal = ctx.scenePromptInternal as Parameters<typeof renderScenePrompt>[0];

const v1 = renderScenePrompt(internal, { mode: 'beta', layout: 'flat' });
const v3 = renderScenePrompt(internal, { mode: 'beta', layout: 'scene-grouped' });

const est = (s: string) => {
  const kr = (s.match(/[\uAC00-\uD7AF]/g) || []).length;
  return Math.ceil(kr / 2 + (s.length - kr) / 4);
};

console.log('\n=== V1 vs V3 토큰 오버헤드 ===');
console.log('relevantShards:', ctx.relevantShards.length);
console.log('citations:', ctx.citations?.length ?? 0);
console.log('V1 chars:', v1.length, '· est tokens:', est(v1));
console.log('V3 chars:', v3.length, '· est tokens:', est(v3));
console.log('Δ chars V3-V1:', v3.length - v1.length);
console.log('Δ tokens V3-V1:', est(v3) - est(v1));
console.log('Δ% tokens:', (((est(v3) - est(v1)) / est(v1)) * 100).toFixed(1), '%');
