#!/usr/bin/env tsx
/**
 * Diagnose-LPA-Sweep — cross-shard edge threshold sweep.
 *
 * 이전 진단에서 발견:
 *   · LPA street 가 1 개로 수렴 (전체 네트워크 한 덩이)
 *   · 원인: cross-shard edges 75846 개 — word threshold 가 너무 관대
 *   · D4: 기대 세션 쌍의 60-70% 가 "다른 시 + street-connected" — 자기장 원자재 존재
 *
 * 이번 sweep 에서 확인:
 *   · MIN_BUCKET / WORD_LEN 변경이 street 개수/크기 분포에 주는 효과
 *   · streetAdj edges 가 실제로 생기는가 (인접 관계 = 자기장 채널)
 *   · D4 "crossDom connected %" 가 분해 후에도 유지되는가 (자기장이 살아남는가)
 *
 * 사용:
 *   npx tsx benchmark/ablation/diagnose-lpa-sweep.ts --sample
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JsonStore } from '../../src/storage.js';
import { SpatialMemoryEngine } from '../../src/engine.js';
import { createAlphaRetriever } from './retrieval-alpha.js';
import { inferDomain } from '../../src/chunker.js';
import type { SessionRecord, QAQuestion } from './types.js';

interface LongMemEvalEntry {
  question_id: string; question_type: string; question: string; answer: unknown;
  question_date?: string; haystack_session_ids: string[]; haystack_dates?: string[];
  haystack_sessions: Array<Array<{ role: string; content: string; has_answer?: boolean }>>;
  answer_session_ids: string[];
}

function parseLongMemEval(entries: LongMemEvalEntry[]) {
  const questions: QAQuestion[] = [];
  const sessionMap = new Map<string, SessionRecord>();
  for (const e of entries) {
    let gt: string;
    if (typeof e.answer === 'string') gt = e.answer;
    else if (Array.isArray(e.answer)) gt = (e.answer as unknown[]).map(String).join(' | ');
    else gt = e.answer == null ? '' : String(e.answer);
    questions.push({
      id: e.question_id, type: e.question_type, question: e.question,
      groundTruth: gt, expectedSessionIds: e.answer_session_ids ?? [], questionDate: e.question_date,
    });
    const ids = e.haystack_session_ids ?? [];
    const dates = e.haystack_dates ?? [];
    const haystacks = e.haystack_sessions ?? [];
    for (let i = 0; i < ids.length; i++) {
      if (sessionMap.has(ids[i])) continue;
      sessionMap.set(ids[i], {
        sessionId: ids[i], date: dates[i] ?? 'unknown',
        turns: (haystacks[i] ?? []).map((t) => ({ role: t.role === 'assistant' ? 'assistant' : 'user', content: t.content })),
      });
    }
  }
  return { questions, sessions: Array.from(sessionMap.values()) };
}

interface Config {
  name: string;
  minBucket: number;
  wordLen: number;
}

interface ConfigResult {
  name: string;
  minBucket: number;
  wordLen: number;
  edgesAdded: number;
  streetCount: number;
  streetSizes: { min: number; median: number; max: number; mean: number };
  streetAdjEdges: number;
  isolated: number; // streetAdj 없는 street 개수
  d4ByCat: Record<string, { pairs: number; sameDomSameStreet: number; sameDomOtherStreet: number; crossDomConnected: number; crossDomDisconnected: number }>;
}

async function runConfig(
  cfg: Config,
  sessions: SessionRecord[],
  questions: QAQuestion[],
  sessionDomain: Map<string, string>
): Promise<ConfigResult> {
  process.env.DOSI_CROSS_EDGE_WORD_LEN = String(cfg.wordLen);
  process.env.DOSI_CROSS_EDGE_MIN_BUCKET = String(cfg.minBucket);

  const benchDir = join(tmpdir(), `dosi-lpa-${cfg.name}-${Date.now()}`);
  mkdirSync(benchDir, { recursive: true });
  writeFileSync(join(benchDir, 'graph.json'), JSON.stringify({ nodes: [], edges: [], domains: {} }));
  writeFileSync(join(benchDir, 'shards.json'), '[]');
  writeFileSync(join(benchDir, 'scenes.json'), '[]');

  const store = new JsonStore(benchDir);
  const engine = new SpatialMemoryEngine(store);
  engine.setDistrictMode('off');
  const retr = await createAlphaRetriever(engine);

  console.error(`\n── CONFIG: ${cfg.name} (MIN_BUCKET=${cfg.minBucket}, WORD_LEN=${cfg.wordLen}) ──`);
  // ingest — 내부에서 buildCrossShardEdges 호출 시 env 값 사용됨
  await retr.ingest(sessions);

  const snap = engine.getSpatialFlowSnapshot();
  // edges count 는 별도 로그에서 추적 — ingest 출력에 있지만 여기선 streetToShards 로 대체 지표
  const streets = Array.from(snap.streetToShards.entries());
  const sizes = streets.map(([, shIds]) => shIds.length).sort((a, b) => a - b);
  const median = sizes[Math.floor(sizes.length / 2)] ?? 0;
  const mean = sizes.length > 0 ? sizes.reduce((s, v) => s + v, 0) / sizes.length : 0;

  const streetAdjEdges = (() => {
    let count = 0;
    for (const adj of snap.streetAdj.values()) count += adj.size;
    return count / 2; // undirected
  })();
  const isolated = streets.filter(([s]) => !snap.streetAdj.get(s) || snap.streetAdj.get(s)!.size === 0).length;

  // D4 re-measure with this config's streets
  const allShards = engine['store'].getShards();
  const sessionToShard = new Map<string, string>();
  for (let i = 0; i < sessions.length; i++) {
    if (allShards[i]) sessionToShard.set(sessions[i].sessionId, allShards[i].id);
  }
  function streetHops(from: string, to: string, maxHops = 3): number {
    if (from === to) return 0;
    const visited = new Set<string>([from]);
    let frontier: string[] = [from];
    for (let h = 1; h <= maxHops; h++) {
      const next: string[] = [];
      for (const st of frontier) {
        const adj = snap.streetAdj.get(st);
        if (!adj) continue;
        for (const a of adj) {
          if (visited.has(a)) continue;
          visited.add(a);
          if (a === to) return h;
          next.push(a);
        }
      }
      frontier = next;
    }
    return Infinity;
  }

  const d4ByCat: Record<string, { pairs: number; sameDomSameStreet: number; sameDomOtherStreet: number; crossDomConnected: number; crossDomDisconnected: number }> = {};
  for (const q of questions) {
    if (q.expectedSessionIds.length < 2) continue;
    const bucket = d4ByCat[q.type] ?? { pairs: 0, sameDomSameStreet: 0, sameDomOtherStreet: 0, crossDomConnected: 0, crossDomDisconnected: 0 };
    d4ByCat[q.type] = bucket;
    for (let i = 0; i < q.expectedSessionIds.length; i++) {
      for (let j = i + 1; j < q.expectedSessionIds.length; j++) {
        const sA = q.expectedSessionIds[i], sB = q.expectedSessionIds[j];
        const dA = sessionDomain.get(sA), dB = sessionDomain.get(sB);
        const shA = sessionToShard.get(sA), shB = sessionToShard.get(sB);
        const stA = shA ? snap.shardToStreet.get(shA) : undefined;
        const stB = shB ? snap.shardToStreet.get(shB) : undefined;
        if (!dA || !dB) continue;
        bucket.pairs++;
        const sameDom = dA === dB;
        if (sameDom && stA && stB && stA === stB) { bucket.sameDomSameStreet++; continue; }
        if (sameDom) { bucket.sameDomOtherStreet++; continue; }
        if (stA && stB && stA === stB) { bucket.crossDomConnected++; continue; } // same street but different domain
        if (stA && stB && streetHops(stA, stB) < Infinity) { bucket.crossDomConnected++; continue; }
        bucket.crossDomDisconnected++;
      }
    }
  }

  return {
    name: cfg.name,
    minBucket: cfg.minBucket,
    wordLen: cfg.wordLen,
    edgesAdded: -1, // placeholder — 정확히 뽑으려면 buildCrossShardEdges return 값을 잡아야
    streetCount: streets.length,
    streetSizes: { min: sizes[0] ?? 0, median, max: sizes[sizes.length - 1] ?? 0, mean },
    streetAdjEdges,
    isolated,
    d4ByCat,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const useSample = args.includes('--sample');
  const dataFile = useSample ? 'longmemeval_oracle_50.json' : 'longmemeval_oracle_sample.json';
  const dataPath = join(import.meta.dirname, '..', 'data', dataFile);
  const entries: LongMemEvalEntry[] = JSON.parse(readFileSync(dataPath, 'utf8'));
  const { questions, sessions } = parseLongMemEval(entries);

  const sessionDomain = new Map<string, string>();
  for (const s of sessions) {
    sessionDomain.set(s.sessionId, inferDomain(s.turns.map((t) => t.content).join(' ').slice(0, 4000)));
  }

  console.log('═══════════════════════════════════════════════════');
  console.log('🧪 Diagnose-LPA-Sweep');
  console.log('═══════════════════════════════════════════════════');
  console.log(`  데이터: ${dataFile} · ${questions.length}Q / ${sessions.length}S`);

  const configs: Config[] = [
    { name: 'default', minBucket: 2, wordLen: 3 },      // 현재 default
    { name: 'medium',  minBucket: 3, wordLen: 4 },
    { name: 'strict',  minBucket: 4, wordLen: 5 },
    { name: 'very_strict', minBucket: 5, wordLen: 5 },
    { name: 'sparse',  minBucket: 6, wordLen: 5 },
  ];

  const results: ConfigResult[] = [];
  for (const cfg of configs) {
    results.push(await runConfig(cfg, sessions, questions, sessionDomain));
  }

  console.log('\n═══ Street 분해 결과 ═══');
  console.log('| config | MIN_BUCKET | WORD_LEN | streets | sizes (min/med/mean/max) | streetAdj edges | isolated streets |');
  console.log('|---|---|---|---|---|---|---|');
  for (const r of results) {
    const sz = r.streetSizes;
    console.log(`| ${r.name} | ${r.minBucket} | ${r.wordLen} | ${r.streetCount} | ${sz.min}/${sz.median}/${sz.mean.toFixed(1)}/${sz.max} | ${r.streetAdjEdges} | ${r.isolated} |`);
  }

  console.log('\n═══ D4. 자기장 보존 (category × config) ═══');
  console.log('단위: crossDomConnected% = "다른 시 + street 로 연결" 비율 (높을수록 자기장 작동)');
  const cats = new Set<string>();
  for (const r of results) for (const c of Object.keys(r.d4ByCat)) cats.add(c);
  const catList = Array.from(cats).sort();
  const header = '| category | N | ' + results.map((r) => r.name).join(' | ') + ' |';
  const sep = '|---|---|' + results.map(() => '---').join('|') + '|';
  console.log(header); console.log(sep);
  for (const cat of catList) {
    const n = results[0].d4ByCat[cat]?.pairs ?? 0;
    const row = `| ${cat} | ${n} | ` +
      results.map((r) => {
        const b = r.d4ByCat[cat];
        if (!b || b.pairs === 0) return '—';
        const conn = (b.sameDomSameStreet + b.crossDomConnected) / b.pairs;
        return `${(conn * 100).toFixed(0)}% (ssS=${b.sameDomSameStreet} sdO=${b.sameDomOtherStreet} xC=${b.crossDomConnected} xD=${b.crossDomDisconnected})`;
      }).join(' | ') + ' |';
    console.log(row);
  }

  // 저장
  const outputDir = join(import.meta.dirname, '..', 'results', 'diagnose');
  mkdirSync(outputDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const outJson = join(outputDir, `lpa-sweep-${ts}.json`);
  writeFileSync(outJson, JSON.stringify(results, null, 2));
  console.log(`\n💾 상세 결과: ${outJson}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
