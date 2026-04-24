/**
 * Scene Distribution Diagnostic (2026-04-20).
 *
 * 목적: variant-divergence 진단에서 pair Jaccard 가 모두 1.00 으로 나왔고,
 *      scenes=50 (641 shards / 11,407 nodes / 593,408 edges 대비) 으로 비정상
 *      적으로 적음. 가설: findOrCreateScene 의 BM25 overlap 0.3 threshold 가
 *      느슨해 거의 모든 shard 가 기존 scene 에 병합 → 거대 scene 몇 개 형성.
 *
 * 이 스크립트는 engine 부팅 없이 storage JSON 만 읽어 분포를 뽑음 — 30초 안에 끝.
 *
 * 출력:
 *   · scene count · shard 총수 · node 총수
 *   · shardIds.length 분포 (top-10, 분위수, Gini)
 *   · spatialNodeIds.length 분포 (top-10, 분위수)
 *   · street/district 커버리지
 *   · top-5 거대 scene 의 summary + 소속 shard 샘플 2개
 *   · "50/50 rule" 점검: 상위 몇 개 scene 이 전체 shard 의 50% 를 먹는지
 *
 * 사용법:
 *   npx tsx src/diag-scene-distribution.ts \
 *     --persist /tmp/dosi-scale-10k-keyword-1776650617207-83993
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

interface Scene {
  id: string;
  summary: string;
  street?: string;
  district?: string;
  shardIds: string[];
  spatialNodeIds: string[];
  createdAt: number;
  updatedAt: number;
}

interface Shard {
  id: string;
  content: string;
  query?: string;
  anchorSceneIds?: string[];
  createdAt?: number;
}

interface GraphFile {
  nodes: Array<{ id: string }>;
  edges: Array<{ source: string; target: string }>;
}

function parseArgs(): { persist: string } {
  const get = (flag: string): string | undefined => {
    const i = process.argv.indexOf(flag);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const persist = get('--persist');
  if (!persist) throw new Error('--persist 필수');
  return { persist };
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q));
  return sorted[idx];
}

function gini(xs: number[]): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const n = sorted.length;
  let cum = 0;
  let weighted = 0;
  for (let i = 0; i < n; i++) {
    cum += sorted[i];
    weighted += (i + 1) * sorted[i];
  }
  if (cum === 0) return 0;
  return (2 * weighted) / (n * cum) - (n + 1) / n;
}

function pad(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length);
}

function fmtDist(xs: number[]): string {
  if (xs.length === 0) return 'empty';
  const sorted = [...xs].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const avg = sum / sorted.length;
  return [
    `min=${sorted[0]}`,
    `p25=${quantile(sorted, 0.25)}`,
    `p50=${quantile(sorted, 0.5)}`,
    `p75=${quantile(sorted, 0.75)}`,
    `p90=${quantile(sorted, 0.9)}`,
    `p99=${quantile(sorted, 0.99)}`,
    `max=${sorted[sorted.length - 1]}`,
    `avg=${avg.toFixed(1)}`,
    `sum=${sum}`,
    `Gini=${gini(sorted).toFixed(3)}`,
  ].join(' · ');
}

function main(): void {
  const { persist } = parseArgs();
  const scenes: Scene[] = JSON.parse(
    readFileSync(join(persist, 'scenes.json'), 'utf-8')
  );
  const shards: Shard[] = JSON.parse(
    readFileSync(join(persist, 'shards.json'), 'utf-8')
  );
  const graph: GraphFile = JSON.parse(
    readFileSync(join(persist, 'graph.json'), 'utf-8')
  );

  const shardById = new Map(shards.map((s) => [s.id, s] as const));

  console.log('═══ Scene Distribution Diagnostic ═══');
  console.log(`  persist = ${persist}`);
  console.log(
    `  scenes=${scenes.length} · shards=${shards.length} · nodes=${graph.nodes.length} · edges=${graph.edges.length}`
  );
  console.log('');

  // ── Layer 1: shardIds 분포 ─────────────────────────
  const shardCounts = scenes.map((s) => s.shardIds.length);
  console.log('── scene.shardIds.length ─────────────────────');
  console.log(`  ${fmtDist(shardCounts)}`);
  const totalShards = shardCounts.reduce((a, b) => a + b, 0);
  console.log(
    `  (note) scene shardIds 합 = ${totalShards} · unique shards = ${shards.length} · 비율 = ${(
      totalShards / shards.length
    ).toFixed(2)}x`
  );

  // 50%/80% concentration
  const sortedDesc = [...shardCounts].sort((a, b) => b - a);
  let cum = 0;
  let k50 = 0,
    k80 = 0;
  for (let i = 0; i < sortedDesc.length; i++) {
    cum += sortedDesc[i];
    if (k50 === 0 && cum >= totalShards * 0.5) k50 = i + 1;
    if (k80 === 0 && cum >= totalShards * 0.8) k80 = i + 1;
  }
  console.log(
    `  concentration: top-${k50}/${scenes.length} 이 전체 shard 의 50% 보유 · top-${k80} 이 80% 보유`
  );

  // ── Layer 2: spatialNodeIds 분포 ───────────────────
  console.log('');
  console.log('── scene.spatialNodeIds.length ───────────────');
  const nodeCounts = scenes.map((s) => s.spatialNodeIds.length);
  console.log(`  ${fmtDist(nodeCounts)}`);

  // ── Layer 3: 주소/거리 커버리지 ────────────────────
  console.log('');
  console.log('── 주소체계 커버리지 ──────────────────────────');
  const withStreet = scenes.filter((s) => s.street).length;
  const withDistrict = scenes.filter((s) => s.district).length;
  const districtSet = new Set(
    scenes.map((s) => s.district).filter((d): d is string => !!d)
  );
  const streetSet = new Set(
    scenes.map((s) => s.street).filter((s): s is string => !!s)
  );
  console.log(
    `  street: ${withStreet}/${scenes.length} (${((withStreet / scenes.length) * 100).toFixed(
      1
    )}%) · unique=${streetSet.size}`
  );
  console.log(
    `  district: ${withDistrict}/${scenes.length} (${((withDistrict / scenes.length) * 100).toFixed(
      1
    )}%) · unique=${districtSet.size}`
  );

  // ── Layer 4: summary 길이 & 다양성 ─────────────────
  console.log('');
  console.log('── scene.summary 상태 ────────────────────────');
  const summaryLens = scenes.map((s) => s.summary.length);
  console.log(`  length ${fmtDist(summaryLens)}`);
  const uniqueSummaries = new Set(scenes.map((s) => s.summary.trim()));
  console.log(
    `  unique summaries = ${uniqueSummaries.size}/${scenes.length} (중복 존재 = ${
      scenes.length - uniqueSummaries.size
    })`
  );

  // ── Layer 5: top-5 거대 scene 샘플 ────────────────
  console.log('');
  console.log('── top-5 거대 scene (shardIds.length 기준) ───');
  const topScenes = [...scenes]
    .sort((a, b) => b.shardIds.length - a.shardIds.length)
    .slice(0, 5);
  for (let i = 0; i < topScenes.length; i++) {
    const sc = topScenes[i];
    console.log(
      `  #${i + 1}  id=${pad(sc.id, 32)} shards=${sc.shardIds.length} nodes=${sc.spatialNodeIds.length} street=${sc.street ?? '-'} district=${sc.district ?? '-'}`
    );
    console.log(`        summary: "${sc.summary.slice(0, 120).replace(/\s+/g, ' ')}"`);
    // 샘플 shard 2개
    for (const sid of sc.shardIds.slice(0, 2)) {
      const sh = shardById.get(sid);
      if (sh) {
        const q = (sh.query ?? '').slice(0, 60).replace(/\s+/g, ' ');
        const c = (sh.content ?? '').slice(0, 80).replace(/\s+/g, ' ');
        console.log(`          · q="${q}"  c="${c}"`);
      }
    }
  }

  // ── Layer 6: bottom-5 (singleton 수) ───────────────
  console.log('');
  console.log('── singleton scenes (shardIds.length === 1) ──');
  const singletons = scenes.filter((s) => s.shardIds.length === 1);
  console.log(
    `  count = ${singletons.length}/${scenes.length} (${((singletons.length / scenes.length) * 100).toFixed(1)}%)`
  );

  // ── 자동 진단 ────────────────────────────────────
  console.log('');
  console.log('╔═ 자동 진단 ═══════════════════════════════════');
  const hugeShare = sortedDesc[0] / totalShards;
  if (hugeShare > 0.3) {
    console.log(
      `║  ⚠️  최대 scene 이 전체 shard 의 ${(hugeShare * 100).toFixed(
        1
      )}% 를 점유 (> 30%) — merge threshold 가 느슨해 scene 이 거대화된 상태.`
    );
  }
  if (scenes.length < shards.length * 0.2) {
    console.log(
      `║  ⚠️  scenes/shards 비율 = ${(scenes.length / shards.length).toFixed(
        3
      )} (< 0.2) — scene 형성이 붕괴, 대부분 shard 가 소수 scene 에 합쳐짐.`
    );
  }
  if (withStreet / scenes.length < 0.3) {
    console.log(
      `║  ⚠️  street 보유 scene = ${(100 * withStreet / scenes.length).toFixed(
        1
      )}% — Layer C 자기장 입력 (street) 자체가 scene 에 없음.`
    );
  }
  if (k50 <= 3) {
    console.log(
      `║  ⚠️  상위 ${k50}개 scene 이 전체의 절반을 먹음 — retrieval activatedScenes 가 사실상 그 몇 개로 수렴, variant 간 갈림 불가.`
    );
  }
  console.log('╚════════════════════════════════════════════════');
}

main();
