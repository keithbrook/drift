#!/usr/bin/env tsx
/**
 * Diagnose-Retrieval-Quality — DOSI 공간 저장·회수 정확도 직접 측정.
 *
 * 왜:
 *   720 trial QA ablation 은 "retrieve → LLM → answer match" end-to-end.
 *   LLM 이 block 되어 DOSI 의 spatial 층 품질이 직접 안 보임.
 *   → 여기선 LLM 을 우회해서 hit@k · precision@k 만 측정.
 *
 * 무엇을:
 *   각 DistrictMode (off/similarity/urban_plan) 로 별도 인제스트 후,
 *   모든 QAQuestion 에 대해 retrieve() 하여 반환된 top-k session ids 와
 *   expectedSessionIds 비교. 질문 카테고리별로도 분해.
 *
 * 어떻게 해석:
 *   세 모드의 hit@5 가 유사하면 → 구조가 retrieval 에 영향 없음.
 *     (= LongMemEval 기준으론 BM25+embedding 이 이미 최적)
 *   urban_plan 이 similarity·off 대비 우위 → DOSI 의 core thesis 검증.
 *   특정 category 에서만 차이 → 어떤 질문 유형에서 공간이 작동하는지 확인.
 *
 * 사용:
 *   npx tsx benchmark/ablation/diagnose-retrieval-quality.ts --sample --topk 5
 *   npx tsx benchmark/ablation/diagnose-retrieval-quality.ts --sample --topk 5 --modes off,similarity,urban_plan
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JsonStore } from '../../src/storage.js';
import { SpatialMemoryEngine } from '../../src/engine.js';
import { createAlphaRetriever } from './retrieval-alpha.js';
import type { SessionRecord, QAQuestion } from './types.js';

type Mode = 'off' | 'similarity' | 'urban_plan';
type ScenePropMode = 'off' | '1hop' | '2hop';
type HandoffMode = 'all' | 'anchor' | 'beta' | 'gamma';

interface LongMemEvalEntry {
  question_id: string;
  question_type: string;
  question: string;
  answer: unknown;
  question_date?: string;
  haystack_session_ids: string[];
  haystack_dates?: string[];
  haystack_sessions: Array<Array<{ role: string; content: string; has_answer?: boolean }>>;
  answer_session_ids: string[];
}

function parseLongMemEval(entries: LongMemEvalEntry[]): {
  questions: QAQuestion[];
  sessions: SessionRecord[];
} {
  const questions: QAQuestion[] = [];
  const sessionMap = new Map<string, SessionRecord>();
  for (const e of entries) {
    let gt: string;
    if (typeof e.answer === 'string') gt = e.answer;
    else if (Array.isArray(e.answer)) gt = (e.answer as unknown[]).map(String).join(' | ');
    else if (e.answer == null) gt = '';
    else gt = String(e.answer);
    questions.push({
      id: e.question_id,
      type: e.question_type,
      question: e.question,
      groundTruth: gt,
      expectedSessionIds: e.answer_session_ids ?? [],
      questionDate: e.question_date,
    });
    const ids = e.haystack_session_ids ?? [];
    const dates = e.haystack_dates ?? [];
    const haystacks = e.haystack_sessions ?? [];
    for (let i = 0; i < ids.length; i++) {
      const sid = ids[i];
      if (sessionMap.has(sid)) continue;
      sessionMap.set(sid, {
        sessionId: sid,
        date: dates[i] ?? 'unknown',
        turns: (haystacks[i] ?? []).map((t) => ({
          role: t.role === 'assistant' ? 'assistant' : 'user',
          content: t.content,
        })),
      });
    }
  }
  return { questions, sessions: Array.from(sessionMap.values()) };
}

// ─────────────────────────────────────────────────
// Per-mode runner
// ─────────────────────────────────────────────────

interface ModeMetrics {
  mode: Mode;
  units: number;
  admitted: number;
  rejected: number;
  perQuestion: Array<{
    qid: string;
    qtype: string;
    expected: string[];
    retrieved: string[];
    hit1: number;   // 0 / 1
    hit3: number;
    hit5: number;
    mrr: number;    // 1/rank of first hit, 0 if none
    precision5: number;
    recall: number;
  }>;
}

async function runMode(
  mode: Mode,
  sessions: SessionRecord[],
  questions: QAQuestion[],
  topK: number,
  sceneProp: ScenePropMode = 'off',
  handoff: HandoffMode = 'all',
  cleanAdj: boolean = false
): Promise<ModeMetrics> {
  const benchDir = join(tmpdir(), `dosi-retrqual-${mode}-${sceneProp}-${handoff}-${cleanAdj?'clean':'raw'}-${Date.now()}`);
  mkdirSync(benchDir, { recursive: true });
  writeFileSync(join(benchDir, 'graph.json'), JSON.stringify({ nodes: [], edges: [], domains: {} }));
  writeFileSync(join(benchDir, 'shards.json'), '[]');
  writeFileSync(join(benchDir, 'scenes.json'), '[]');

  const store = new JsonStore(benchDir);
  const engine = new SpatialMemoryEngine(store);
  engine.setDistrictMode(mode);
  engine.setScenePropagation(sceneProp);
  if (cleanAdj) engine.setSceneAdjDfRatio(0.5); // D3' — 50% 이상 scene 에 등장하는 token 은 상투어로 제외
  const retrName = `alpha_dosi_${mode}_sp-${sceneProp}_hf-${handoff}${cleanAdj ? '_clean' : ''}`;
  const retr = await createAlphaRetriever(engine, { name: retrName, handoffMode: handoff });

  console.error(`\n── MODE: ${mode} · scenePropagation=${sceneProp} ──`);
  await retr.ingest(sessions);

  const snap = engine.getDistrictRegistrySnapshot();
  const netSnap = engine.getSceneNetworkSnapshot();
  console.error(`  [alpha] SceneNetwork · edges=${netSnap.edges} · components=${netSnap.components} · largest=${netSnap.largest}`);

  const perQuestion: ModeMetrics['perQuestion'] = [];
  for (const q of questions) {
    const res = await retr.retrieve(q, topK);
    const retrieved = res.hits.map((h) => h.sessionId);
    const expectedSet = new Set(q.expectedSessionIds);
    const hit1 = retrieved.length > 0 && expectedSet.has(retrieved[0]) ? 1 : 0;
    const hit3 = retrieved.slice(0, 3).some((r) => expectedSet.has(r)) ? 1 : 0;
    const hit5 = retrieved.slice(0, 5).some((r) => expectedSet.has(r)) ? 1 : 0;
    let firstRank = -1;
    for (let i = 0; i < retrieved.length; i++) {
      if (expectedSet.has(retrieved[i])) { firstRank = i + 1; break; }
    }
    const mrr = firstRank > 0 ? 1 / firstRank : 0;
    const hitsInTop5 = retrieved.slice(0, 5).filter((r) => expectedSet.has(r)).length;
    const precision5 = hitsInTop5 / Math.min(5, retrieved.length || 1);
    const recall = expectedSet.size > 0 ? hitsInTop5 / expectedSet.size : 0;
    perQuestion.push({
      qid: q.id, qtype: q.type,
      expected: q.expectedSessionIds, retrieved,
      hit1, hit3, hit5, mrr, precision5, recall,
    });
  }

  return { mode, units: snap.units, admitted: snap.admitted, rejected: snap.rejected, perQuestion };
}

// ─────────────────────────────────────────────────
// Aggregator
// ─────────────────────────────────────────────────

function aggregate(m: ModeMetrics) {
  const n = m.perQuestion.length;
  const mean = (arr: number[]) => arr.reduce((s, v) => s + v, 0) / Math.max(1, arr.length);
  const overall = {
    hit1: mean(m.perQuestion.map((p) => p.hit1)),
    hit3: mean(m.perQuestion.map((p) => p.hit3)),
    hit5: mean(m.perQuestion.map((p) => p.hit5)),
    mrr: mean(m.perQuestion.map((p) => p.mrr)),
    p5: mean(m.perQuestion.map((p) => p.precision5)),
    recall: mean(m.perQuestion.map((p) => p.recall)),
  };
  const byType = new Map<string, typeof m.perQuestion>();
  for (const p of m.perQuestion) {
    if (!byType.has(p.qtype)) byType.set(p.qtype, []);
    byType.get(p.qtype)!.push(p);
  }
  const byCat: Record<string, { n: number; hit1: number; hit3: number; hit5: number; mrr: number; p5: number; recall: number }> = {};
  for (const [cat, rows] of byType) {
    byCat[cat] = {
      n: rows.length,
      hit1: mean(rows.map((p) => p.hit1)),
      hit3: mean(rows.map((p) => p.hit3)),
      hit5: mean(rows.map((p) => p.hit5)),
      mrr: mean(rows.map((p) => p.mrr)),
      p5: mean(rows.map((p) => p.precision5)),
      recall: mean(rows.map((p) => p.recall)),
    };
  }
  return { n, overall, byCat };
}

// ─────────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const useSample = args.includes('--sample');
  const useFull = args.includes('--full');
  const topKArg = args.indexOf('--topk');
  const topK = topKArg >= 0 ? parseInt(args[topKArg + 1], 10) : 5;
  const modesArg = args.indexOf('--modes');
  const modes: Mode[] = modesArg >= 0
    ? args[modesArg + 1].split(',').map((s) => s.trim()) as Mode[]
    : ['off', 'similarity', 'urban_plan'];

  // Phase II: scene propagation sweep (2026-04-18)
  const spArg = args.indexOf('--scenepropagation');
  const scenePropModes: ScenePropMode[] = spArg >= 0
    ? args[spArg + 1].split(',').map((s) => s.trim()) as ScenePropMode[]
    : ['off'];

  // V4: MOIM handoff sweep
  const hfArg = args.indexOf('--handoff');
  const handoffModes: HandoffMode[] = hfArg >= 0
    ? args[hfArg + 1].split(',').map((s) => s.trim()) as HandoffMode[]
    : ['all'];

  // D3': clean adjacency (extended stopword) sweep
  // --cleanadj off · on · both  (default: off)
  const cleanArg = args.indexOf('--cleanadj');
  const cleanAdjs: boolean[] =
    cleanArg >= 0
      ? (args[cleanArg + 1] === 'both' ? [false, true] :
         args[cleanArg + 1] === 'on' ? [true] : [false])
      : [false];

  const dataFile = useFull ? 'longmemeval_oracle.json'
                 : useSample ? 'longmemeval_oracle_50.json'
                 : 'longmemeval_oracle_sample.json';
  const dataPath = join(import.meta.dirname, '..', 'data', dataFile);

  const entries: LongMemEvalEntry[] = JSON.parse(readFileSync(dataPath, 'utf8'));
  const { questions, sessions } = parseLongMemEval(entries);

  console.log('═══════════════════════════════════════════════════');
  console.log('🔬 Diagnose-Retrieval-Quality (B)');
  console.log('═══════════════════════════════════════════════════');
  console.log(`  데이터: ${dataFile} · ${questions.length}Q / ${sessions.length}S`);
  console.log(`  topK: ${topK} · modes: ${modes.join(', ')} · scenePropagation: ${scenePropModes.join(', ')} · handoff: ${handoffModes.join(', ')} · cleanAdj: ${cleanAdjs.map((x) => x ? 'on' : 'off').join(', ')}`);

  const results: Array<ModeMetrics & { sceneProp: ScenePropMode; handoff: HandoffMode; cleanAdj: boolean }> = [];
  for (const mode of modes) {
    for (const sp of scenePropModes) {
      for (const hf of handoffModes) {
        for (const ca of cleanAdjs) {
          const m = await runMode(mode, sessions, questions, topK, sp, hf, ca);
          results.push({ ...m, sceneProp: sp, handoff: hf, cleanAdj: ca });
        }
      }
    }
  }

  // ── 출력 ──
  console.log('\n═══ 전체 집계 ═══');
  console.log(
    `| mode · sp · hf · adj | hit@1 | hit@3 | hit@5 | MRR | P@5 | Recall |`
  );
  console.log(
    `|---|---|---|---|---|---|---|`
  );
  for (const m of results) {
    const a = aggregate(m);
    const adj = m.cleanAdj ? 'clean' : 'raw';
    console.log(
      `| ${m.mode}·${m.sceneProp}·${m.handoff}·${adj} | ` +
      `${(a.overall.hit1 * 100).toFixed(1)}% | ${(a.overall.hit3 * 100).toFixed(1)}% | ${(a.overall.hit5 * 100).toFixed(1)}% | ` +
      `${a.overall.mrr.toFixed(3)} | ${(a.overall.p5 * 100).toFixed(1)}% | ${(a.overall.recall * 100).toFixed(1)}% |`
    );
  }

  // Category breakdown
  console.log('\n═══ 카테고리별 hit@5 ═══');
  const aggs = results.map((m) => ({ label: `${m.mode}·${m.sceneProp}·${m.handoff}`, agg: aggregate(m) }));
  const allCats = new Set<string>();
  for (const r of aggs) for (const c of Object.keys(r.agg.byCat)) allCats.add(c);
  const catList = Array.from(allCats).sort();
  const header = `| category | N | ` + aggs.map((a) => a.label).join(' | ') + ' |';
  const sep = `|---|---|` + aggs.map(() => '---').join('|') + '|';
  console.log(header);
  console.log(sep);
  for (const cat of catList) {
    const n = aggs[0].agg.byCat[cat]?.n ?? 0;
    const row = `| ${cat} | ${n} | ` +
      aggs.map((a) => {
        const v = a.agg.byCat[cat];
        return v ? `${(v.hit5 * 100).toFixed(1)}% (MRR ${v.mrr.toFixed(2)})` : '—';
      }).join(' | ') + ' |';
    console.log(row);
  }

  // ── 저장 ──
  const outputDir = join(import.meta.dirname, '..', 'results', 'diagnose');
  mkdirSync(outputDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const outJson = join(outputDir, `retrieval-quality-${ts}.json`);
  writeFileSync(outJson, JSON.stringify(
    results.map((m) => ({
      mode: m.mode, units: m.units, admitted: m.admitted, rejected: m.rejected,
      aggregate: aggregate(m), perQuestion: m.perQuestion,
    })), null, 2
  ));
  console.log(`\n💾 상세 결과: ${outJson}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
