#!/usr/bin/env tsx
/**
 * Study-Scene-Network (D1) — scene 네트워크를 실제로 들여다보기.
 *
 * 목적 (검증 아님, 학습):
 *   · 22 scene 과 39 edge 가 실제로 어떤 생활권/맥락 묶음인지 읽어보기
 *   · 어떤 scene 끼리 왜 연결됐는지 공유 keyword 로 확인
 *   · hub scene / peripheral scene / isolated scene 구분
 *   · 10 connected components 의 각 character 파악
 *
 * 사용:
 *   npx tsx benchmark/ablation/study-scene-network.ts --sample
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JsonStore } from '../../src/storage.js';
import { SpatialMemoryEngine } from '../../src/engine.js';
import { createAlphaRetriever } from './retrieval-alpha.js';
import type { SessionRecord } from './types.js';

interface LongMemEvalEntry {
  haystack_session_ids: string[]; haystack_dates?: string[];
  haystack_sessions: Array<Array<{ role: string; content: string }>>;
  question: string; question_id: string; question_type: string; answer: unknown;
  answer_session_ids?: string[];
}

const STOP = new Set(['the','and','for','with','that','this','are','was','were','have','has','you','your','but','from','can','will','would','could','should','some','any','all','what','when','where','how','why','user','assistant','about','like','just','think','want','need','going','know','time','make','made','help','more','than','also','them','they','there','here','into','each','very','well','only','such','most','many','much','been','being','other','sure','really','great','good','thanks','yes','feel','said','say','see','take','look','find','work','try','use','using','used','get','got','gets','one','two','your','yours','mine','own','way','back','come','come','even','down','then','before','after','since','actually']);

function extractTokens(text: string, minLen = 4): string[] {
  return text.toLowerCase()
    .split(/[\s.,!?;:()\[\]{}'"\-_/]+/)
    .filter((w) => w.length >= minLen && !STOP.has(w));
}

function topKeywords(shards: Array<{ content: string }>, n = 8): Array<{ word: string; count: number }> {
  const freq = new Map<string, number>();
  for (const sh of shards) {
    const tokens = new Set(extractTokens(sh.content));
    for (const t of tokens) freq.set(t, (freq.get(t) ?? 0) + 1);
  }
  return Array.from(freq.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([word, count]) => ({ word, count }));
}

async function main() {
  const args = process.argv.slice(2);
  const useSample = args.includes('--sample');
  const dataFile = useSample ? 'longmemeval_oracle_50.json' : 'longmemeval_oracle_sample.json';
  const dataPath = join(import.meta.dirname, '..', 'data', dataFile);
  const entries: LongMemEvalEntry[] = JSON.parse(readFileSync(dataPath, 'utf8'));

  // 세션 추출
  const sessionMap = new Map<string, SessionRecord>();
  for (const e of entries) {
    const ids = e.haystack_session_ids ?? [];
    const dates = e.haystack_dates ?? [];
    for (let i = 0; i < ids.length; i++) {
      if (sessionMap.has(ids[i])) continue;
      sessionMap.set(ids[i], {
        sessionId: ids[i], date: dates[i] ?? 'unknown',
        turns: (e.haystack_sessions[i] ?? []).map((t) => ({ role: t.role === 'assistant' ? 'assistant' : 'user', content: t.content })),
      });
    }
  }
  const sessions = Array.from(sessionMap.values());

  console.log('═══════════════════════════════════════════════════');
  console.log('🕸 Study-Scene-Network (D1)');
  console.log('═══════════════════════════════════════════════════');
  console.log(`  데이터: ${dataFile} · ${sessions.length} 세션\n`);

  // 엔진 + ingest
  const benchDir = join(tmpdir(), `dosi-study-scene-${Date.now()}`);
  mkdirSync(benchDir, { recursive: true });
  writeFileSync(join(benchDir, 'graph.json'), JSON.stringify({ nodes: [], edges: [], domains: {} }));
  writeFileSync(join(benchDir, 'shards.json'), '[]');
  writeFileSync(join(benchDir, 'scenes.json'), '[]');
  const store = new JsonStore(benchDir);
  const engine = new SpatialMemoryEngine(store);
  engine.setDistrictMode('off');
  const retr = await createAlphaRetriever(engine);
  await retr.ingest(sessions);

  const scenes = engine['store'].getScenes();
  const shards = engine['store'].getShards();
  const shardById = new Map(shards.map((s: { id: string; content: string }) => [s.id, s]));
  const snap = engine.getSpatialFlowSnapshot();

  // scene 별 토큰 집합 (adjacency 이유 추적용)
  const sceneTokens = new Map<string, Set<string>>();
  const sceneKeywords = new Map<string, Array<{ word: string; count: number }>>();
  for (const sc of scenes) {
    const members = sc.shardIds.map((id) => shardById.get(id)).filter(Boolean) as Array<{ content: string }>;
    const tokens = new Set<string>();
    for (const m of members) for (const t of extractTokens(m.content)) tokens.add(t);
    sceneTokens.set(sc.id, tokens);
    sceneKeywords.set(sc.id, topKeywords(members, 8));
  }

  // connected components
  const visited = new Set<string>();
  const components: string[][] = [];
  for (const sc of scenes) {
    if (visited.has(sc.id)) continue;
    const comp: string[] = [];
    const queue = [sc.id];
    visited.add(sc.id);
    while (queue.length > 0) {
      const cur = queue.pop()!;
      comp.push(cur);
      for (const nb of (snap.sceneAdj.get(cur) ?? new Set<string>())) {
        if (!visited.has(nb)) { visited.add(nb); queue.push(nb); }
      }
    }
    components.push(comp);
  }
  components.sort((a, b) => b.length - a.length);

  console.log(`전체: ${scenes.length} scenes, ${Array.from(snap.sceneAdj.values()).reduce((s, v) => s + v.size, 0) / 2} edges, ${components.length} components\n`);

  // ═══════════════════════════════════════════════════
  // 1. 각 scene 의 정체성
  // ═══════════════════════════════════════════════════
  console.log('═══ Scene Identity (크기 순) ═══\n');

  const sortedScenes = [...scenes].sort((a, b) => b.shardIds.length - a.shardIds.length);
  for (const sc of sortedScenes) {
    const size = sc.shardIds.length;
    const kws = sceneKeywords.get(sc.id) ?? [];
    const neighbors = Array.from(snap.sceneAdj.get(sc.id) ?? new Set<string>());
    const summaryShort = sc.summary.length > 70 ? sc.summary.slice(0, 70) + '…' : sc.summary;

    console.log(`┌─ ${sc.id.slice(0, 26)} (${size} shard${size > 1 ? 's' : ''})`);
    console.log(`│ 요약: "${summaryShort.replace(/\s+/g, ' ')}"`);
    console.log(`│ 키워드: ${kws.slice(0, 6).map((k) => `${k.word}(${k.count})`).join(' · ')}`);
    console.log(`│ 이웃: ${neighbors.length === 0 ? '(없음 · isolated)' : `${neighbors.length}개`}`);
    if (neighbors.length > 0) {
      for (const nb of neighbors.slice(0, 3)) {
        const nbScene = scenes.find((s) => s.id === nb);
        const nbKws = sceneKeywords.get(nb)?.slice(0, 4).map((k) => k.word).join('·') ?? '';
        // 공유 토큰 계산
        const mine = sceneTokens.get(sc.id)!;
        const theirs = sceneTokens.get(nb)!;
        const shared: string[] = [];
        for (const t of mine) if (theirs.has(t)) shared.push(t);
        const sharedTop = shared.slice(0, 5).join('·');
        console.log(`│   ↔ ${nb.slice(0, 22)} [${nbKws}] · 공유: ${sharedTop}`);
      }
    }
    console.log('└─\n');
  }

  // ═══════════════════════════════════════════════════
  // 2. Component 별 "생활권" 해석
  // ═══════════════════════════════════════════════════
  console.log('\n═══ Connected Components — 생활권 ═══\n');

  for (let i = 0; i < components.length; i++) {
    const comp = components[i];
    console.log(`◉ Component ${i + 1} (${comp.length} scene${comp.length > 1 ? 's' : ''}):`);

    // component 전체 키워드 집계
    const compFreq = new Map<string, number>();
    let totalShards = 0;
    for (const scId of comp) {
      const sc = scenes.find((s) => s.id === scId);
      if (!sc) continue;
      totalShards += sc.shardIds.length;
      for (const k of sceneKeywords.get(scId) ?? []) {
        compFreq.set(k.word, (compFreq.get(k.word) ?? 0) + k.count);
      }
    }
    const compTopKws = Array.from(compFreq.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([w, c]) => `${w}(${c})`)
      .join(' · ');
    console.log(`  총 ${totalShards} shards | 지배 키워드: ${compTopKws}`);

    // 멤버 scene 한 줄씩
    for (const scId of comp) {
      const sc = scenes.find((s) => s.id === scId);
      if (!sc) continue;
      const summ = sc.summary.slice(0, 55).replace(/\s+/g, ' ');
      console.log(`    · [${sc.shardIds.length}] ${summ}…`);
    }
    console.log('');
  }

  // ═══════════════════════════════════════════════════
  // 3. Hub scene (degree 순 top-5)
  // ═══════════════════════════════════════════════════
  console.log('═══ Hub Scenes (degree 순) ═══\n');
  const hubList = scenes
    .map((sc) => ({ scene: sc, degree: (snap.sceneAdj.get(sc.id) ?? new Set()).size }))
    .sort((a, b) => b.degree - a.degree)
    .slice(0, 5);
  for (const { scene, degree } of hubList) {
    if (degree === 0) continue;
    const kws = sceneKeywords.get(scene.id)?.slice(0, 4).map((k) => k.word).join('·') ?? '';
    const summ = scene.summary.slice(0, 50).replace(/\s+/g, ' ');
    console.log(`  degree ${degree} · [${scene.shardIds.length} shards] ${kws}`);
    console.log(`           "${summ}…"`);
  }

  // ═══════════════════════════════════════════════════
  // 4. Isolated scenes
  // ═══════════════════════════════════════════════════
  const isolated = scenes.filter((sc) => (snap.sceneAdj.get(sc.id) ?? new Set()).size === 0);
  console.log(`\n═══ Isolated Scenes (이웃 없음) — ${isolated.length}개 ═══\n`);
  for (const sc of isolated) {
    const kws = sceneKeywords.get(sc.id)?.slice(0, 4).map((k) => k.word).join('·') ?? '';
    const summ = sc.summary.slice(0, 60).replace(/\s+/g, ' ');
    console.log(`  [${sc.shardIds.length} shards] ${kws}`);
    console.log(`    "${summ}…"`);
  }

  // 저장
  const outputDir = join(import.meta.dirname, '..', 'results', 'diagnose');
  mkdirSync(outputDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const outJson = join(outputDir, `study-scene-network-${ts}.json`);
  writeFileSync(outJson, JSON.stringify({
    scenes: scenes.map((sc) => ({
      id: sc.id, size: sc.shardIds.length, summary: sc.summary,
      keywords: sceneKeywords.get(sc.id), shardIds: sc.shardIds,
      neighbors: Array.from(snap.sceneAdj.get(sc.id) ?? new Set<string>()),
    })),
    components: components.map((c) => c),
  }, null, 2));
  console.log(`\n💾 상세 결과: ${outJson}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
