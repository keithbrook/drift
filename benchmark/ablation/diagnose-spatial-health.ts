#!/usr/bin/env tsx
/**
 * Diagnose-Spatial-Health (2026-04-19) — 공간체계 4-층 (시·구·길·scene) 동시 health check.
 *
 * 동기:
 *   Stage 1 (BGE 교체) 후 γ 가 hit@1 역전. 원인 추적 전 "공간체계 자체가 제대로
 *   형성되고 있는가" 부터 검증. 시/구/길/scene 의 자연어 배치가 의도대로
 *   이뤄지는지 snapshot.
 *
 * 측정:
 *   L1. 시 (domain) 분포     — shard 당 domain 할당, 분포 편중도
 *   L2. 구 (DistrictUnit)    — districtMode default off 라 0 개여야 정상
 *                              · activate 시 단일 모드 sanity check
 *   L3. 길 (Street/LPA)      — §14.3 1 덩이 수렴 재확인 (deprecated 확정)
 *   L4. Scene                — anchor 분포, 평균 size, intra/inter token 응집
 *   L5. Shard ↔ scene 매핑   — multi-anchor 비율, orphan 비율
 *   L6. Citation chain       — shard → scene → domain 연결 가능성
 *
 * 사용:
 *   npx tsx benchmark/ablation/diagnose-spatial-health.ts --sample
 *   npx tsx benchmark/ablation/diagnose-spatial-health.ts --sample --district urban_plan
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { JsonStore } from '../../src/storage.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
import { SpatialMemoryEngine } from '../../src/engine.js';
import { createAlphaRetriever } from './retrieval-alpha.js';
import type { SessionRecord, QAQuestion } from './types.js';

interface LongMemEvalEntry {
  question_id: string;
  question_type: string;
  question: string;
  answer: unknown;
  haystack_session_ids: string[];
  haystack_sessions: Array<Array<{ role: string; content: string; has_answer?: boolean }>>;
  answer_session_ids: string[];
}

function parseLongMemEval(entries: LongMemEvalEntry[]) {
  const questions: QAQuestion[] = [];
  const sessionMap = new Map<string, SessionRecord>();
  for (const e of entries) {
    let gt = '';
    if (typeof e.answer === 'string') gt = e.answer;
    else if (e.answer != null) gt = String(e.answer);
    questions.push({
      id: e.question_id, type: e.question_type, question: e.question,
      groundTruth: gt, expectedSessionIds: e.answer_session_ids ?? [],
    });
    e.haystack_session_ids.forEach((sid, i) => {
      if (!sessionMap.has(sid)) {
        sessionMap.set(sid, {
          id: sid,
          date: '',
          turns: e.haystack_sessions[i].map((t) => ({
            role: t.role as 'user' | 'assistant',
            content: t.content,
          })),
        });
      }
    });
  }
  return { questions, sessions: [...sessionMap.values()] };
}

async function main() {
  const args = process.argv.slice(2);
  const sample = args.includes('--sample');
  const districtArg = args.indexOf('--district');
  const districtMode = (districtArg >= 0 ? args[districtArg + 1] : 'off') as
    'off' | 'similarity' | 'urban_plan';

  const dataPath = sample
    ? join(__dirname, '../data/longmemeval_oracle_50.json')
    : join(__dirname, '../data/longmemeval_oracle_200.json');
  const raw = JSON.parse(readFileSync(dataPath, 'utf-8')) as LongMemEvalEntry[];
  const { questions, sessions } = parseLongMemEval(raw);
  console.error(`📥 ${questions.length}개 질문, ${sessions.length}개 세션`);

  const benchDir = join(tmpdir(), `dosi-spatial-health-${districtMode}-${Date.now()}`);
  process.env.DOSI_DATA_DIR = benchDir;
  process.env.DOSI_DISTRICT_MODE = districtMode;

  const store = new JsonStore(benchDir);
  const engine = new SpatialMemoryEngine(store);
  const retr = await createAlphaRetriever(engine, { handoffMode: 'gamma' });
  await retr.ingest(sessions);

  const allShards = store.getShards();
  const allScenes = store.getScenes();
  const allNodes = store.getNodes();

  console.log('\n══════════════════════════════════════════════════════════');
  console.log('  공간체계 Health Check');
  console.log('══════════════════════════════════════════════════════════');
  console.log(`shards=${allShards.length} · scenes=${allScenes.length} · nodes=${allNodes.length}`);
  console.log(`embedding 모델: ${(await import('../../src/embedding.js')).getActiveEmbeddingModel() || '(미초기화)'}`);
  console.log(`districtMode: ${districtMode}`);

  // ─── L1. 시 (domain) 분포 ──────────────────────────────
  console.log('\n── L1. 시 (domain) 분포 ──');
  const eng = engine as unknown as {
    shardToDomain: ReadonlyMap<string, string>;
    shardToStreet: ReadonlyMap<string, string>;
    shardToDistrictUnit: ReadonlyMap<string, string>;
    streetAdj: ReadonlyMap<string, Set<string>>;
    sceneAdj: ReadonlyMap<string, Set<string>>;
  };
  const domainCount = new Map<string, number>();
  for (const s of allShards) {
    const d = eng.shardToDomain.get(s.id) ?? '(none)';
    domainCount.set(d, (domainCount.get(d) ?? 0) + 1);
  }
  for (const [d, c] of [...domainCount.entries()].sort((a, b) => b[1] - a[1])) {
    const pct = ((c / allShards.length) * 100).toFixed(1);
    console.log(`  ${d.padEnd(20)} ${c.toString().padStart(4)} shards (${pct}%)`);
  }
  const noneDomain = domainCount.get('(none)') ?? 0;
  if (noneDomain > 0) {
    console.log(`  ⚠ ${noneDomain} shards 가 domain 미할당`);
  } else {
    console.log(`  ✓ 모든 shard 가 domain 할당됨`);
  }

  // ─── L2. 구 (DistrictUnit) 분포 ────────────────────────
  console.log('\n── L2. 구 (DistrictUnit) 분포 ──');
  const districtCount = new Map<string, number>();
  for (const s of allShards) {
    const did = eng.shardToDistrictUnit.get(s.id);
    if (did) districtCount.set(did, (districtCount.get(did) ?? 0) + 1);
  }
  console.log(`  총 구 수: ${districtCount.size} (mode=${districtMode})`);
  if (districtMode === 'off') {
    console.log(`  ✓ off 모드 — 0 개가 정상 (retrieval 영향 0)`);
  } else {
    const sizes = [...districtCount.values()].sort((a, b) => b - a);
    const sing = sizes.filter((n) => n === 1).length;
    console.log(`  · top 5 size: ${sizes.slice(0, 5).join(', ')}`);
    console.log(`  · singleton 구: ${sing}/${districtCount.size} (${((sing / districtCount.size) * 100).toFixed(0)}%)`);
    if (sing / districtCount.size > 0.7) {
      console.log(`  ⚠ singleton 비율 높음 — 구가 과분할`);
    }
  }

  // ─── L3. 길 (Street/LPA) 분포 ───────────────────────────
  console.log('\n── L3. 길 (Street/LPA) 분포 ──');
  const streetCount = new Map<string, number>();
  for (const s of allShards) {
    const st = eng.shardToStreet.get(s.id);
    if (st) streetCount.set(st, (streetCount.get(st) ?? 0) + 1);
  }
  console.log(`  총 길 수: ${streetCount.size}`);
  console.log(`  길 인접 edges: ${eng.streetAdj.size}`);
  if (streetCount.size === 1) {
    console.log(`  ⚠ §14.3 재확인 — LPA 가 1 덩이로 수렴 (deprecated 확정)`);
  } else if (streetCount.size === 0) {
    console.log(`  ⚠ 길 0 개 — LPA 미작동`);
  } else {
    const sizes = [...streetCount.values()].sort((a, b) => b - a);
    console.log(`  · top 5 size: ${sizes.slice(0, 5).join(', ')}`);
  }

  // ─── L4. Scene ─────────────────────────────────────────
  console.log('\n── L4. Scene ──');
  const sceneSizes = allScenes.map((s) => s.shardIds.length);
  sceneSizes.sort((a, b) => b - a);
  const avgSceneSize = sceneSizes.reduce((s, n) => s + n, 0) / Math.max(1, sceneSizes.length);
  const singletonScenes = sceneSizes.filter((n) => n === 1).length;
  console.log(`  총 scene: ${allScenes.length}`);
  console.log(`  · 평균 size: ${avgSceneSize.toFixed(2)} shards/scene`);
  console.log(`  · top 10 size: ${sceneSizes.slice(0, 10).join(', ')}`);
  console.log(`  · singleton scene: ${singletonScenes}/${allScenes.length} (${((singletonScenes / allScenes.length) * 100).toFixed(0)}%)`);
  console.log(`  · scene 인접 edges: ${eng.sceneAdj.size}`);

  // 응집도 — scene 별 shard.query 토큰 overlap
  let intraSum = 0, intraCnt = 0;
  for (const sc of allScenes) {
    if (sc.shardIds.length < 2) continue;
    const tokens = sc.shardIds.map((id) => {
      const sh = allShards.find((x) => x.id === id);
      const text = (sh?.query ?? '') + ' ' + (sh?.content?.slice(0, 200) ?? '');
      return new Set(text.toLowerCase().split(/\s+/).filter((t) => t.length > 2));
    });
    for (let i = 0; i < tokens.length; i++) {
      for (let j = i + 1; j < tokens.length; j++) {
        const inter = [...tokens[i]].filter((t) => tokens[j].has(t)).length;
        const uni = new Set([...tokens[i], ...tokens[j]]).size;
        if (uni > 0) {
          intraSum += inter / uni;
          intraCnt++;
        }
      }
    }
  }
  const intraJaccard = intraCnt > 0 ? intraSum / intraCnt : 0;
  console.log(`  · intra-scene mean Jaccard (응집도): ${intraJaccard.toFixed(3)}`);

  // ─── L5. Shard ↔ scene 매핑 ────────────────────────────
  console.log('\n── L5. Shard → scene 매핑 ──');
  let multiAnchor = 0, noAnchor = 0;
  for (const s of allShards) {
    const n = (s.anchorSceneIds ?? []).length;
    if (n === 0) noAnchor++;
    else if (n > 1) multiAnchor++;
  }
  console.log(`  · multi-scene anchored shards: ${multiAnchor}/${allShards.length}`);
  console.log(`  · orphan (scene 0개): ${noAnchor}/${allShards.length}`);
  if (noAnchor > 0) {
    console.log(`  ⚠ ${noAnchor} orphan shard → scene scope filter 시 누락 위험`);
  }

  // ─── L6. Citation chain (shard → scene → domain) ──────
  console.log('\n── L6. Citation chain reachability ──');
  let chainOK = 0, chainMissing = 0;
  for (const s of allShards) {
    const sceneIds = s.anchorSceneIds ?? [];
    const domain = eng.shardToDomain.get(s.id);
    if (sceneIds.length > 0 && domain) chainOK++;
    else chainMissing++;
  }
  console.log(`  shard → scene → domain 완전 연결: ${chainOK}/${allShards.length}`);
  if (chainMissing > 0) {
    console.log(`  ⚠ ${chainMissing} shards 가 citation chain 불완전`);
  } else {
    console.log(`  ✓ 전 shard citation chain 가능`);
  }

  // ─── 결론 ──────────────────────────────────────────────
  console.log('\n══════════════════════════════════════════════════════════');
  console.log('  종합 진단');
  console.log('══════════════════════════════════════════════════════════');
  const issues: string[] = [];
  if (noneDomain > 0) issues.push(`L1: ${noneDomain} domain 미할당`);
  if (districtMode !== 'off') {
    if (districtCount.size > 0) {
      const sing = [...districtCount.values()].filter((n) => n === 1).length;
      if (sing / districtCount.size > 0.7) issues.push(`L2: ${districtMode} 구 과분할`);
    }
  }
  if (streetCount.size === 1) issues.push(`L3: 길 1개로 수렴 (LPA 무용)`);
  if (intraJaccard < 0.05) issues.push(`L4: intra-scene 응집도 낮음 (${intraJaccard.toFixed(3)})`);
  if (singletonScenes / Math.max(1, allScenes.length) > 0.7) {
    issues.push(`L4: singleton scene 과다 (${singletonScenes}/${allScenes.length})`);
  }
  if (noAnchor > 0) issues.push(`L5: ${noAnchor} orphan shard`);
  if (chainMissing > 0) issues.push(`L6: ${chainMissing} citation chain 끊김`);

  if (issues.length === 0) {
    console.log('  ✓ 공간체계 4-층 모두 건강. 현재 구조가 retrieval 정확도 한계 아님.');
  } else {
    console.log(`  ⚠ ${issues.length} 개 이슈:`);
    for (const i of issues) console.log(`    · ${i}`);
  }

  // ─── JSON 영속 (2026-04-19 workflow fix) ────────────────
  // benchmark/results/spatial-health/*.json 으로 저장.
  // 다른 세션·agent 가 "이 실험 이미 했음" 을 조회 가능하게.
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = join(__dirname, '../results/spatial-health');
  mkdirSync(outDir, { recursive: true });
  const result = {
    timestamp: new Date().toISOString(),
    dataSource: sample ? 'longmemeval_oracle_50' : 'longmemeval_oracle_200',
    questions: questions.length,
    sessions: sessions.length,
    env: {
      DOSI_DOMAIN_INFERENCE: process.env.DOSI_DOMAIN_INFERENCE ?? 'keyword',
      DOSI_EMBEDDING_MODEL: process.env.DOSI_EMBEDDING_MODEL ?? '(default)',
      districtMode,
    },
    counts: {
      shards: allShards.length,
      scenes: allScenes.length,
      nodes: allNodes.length,
    },
    L1_domain: {
      distribution: Object.fromEntries(
        [...domainCount.entries()].sort((a, b) => b[1] - a[1])
      ),
      totalDomains: domainCount.size,
      generalFallback: noneDomain,
    },
    L2_district: {
      mode: districtMode,
      count: districtCount.size,
    },
    L3_street: {
      count: streetCount.size,
      adjEdges: eng.streetAdj.size,
    },
    L4_scene: {
      count: allScenes.length,
      avgSize: avgSceneSize,
      topSizes: sceneSizes.slice(0, 10),
      singletonCount: singletonScenes,
      singletonRatio: singletonScenes / Math.max(1, allScenes.length),
      intraJaccard,
      adjEdges: eng.sceneAdj.size,
    },
    L5_shardScene: {
      multiAnchor,
      orphan: noAnchor,
    },
    L6_citation: {
      chainOK,
      chainMissing,
    },
    issues,
  };
  const outPath = join(outDir, `spatial-health-${ts}.json`);
  writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf-8');
  console.log(`\n💾 저장: ${outPath}`);
}

main().catch((e) => {
  console.error('실패:', e);
  process.exit(1);
});
