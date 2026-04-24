#!/usr/bin/env tsx
/**
 * (다) QA Prompt Ablation — CLI 엔트리.
 *
 * 사용법:
 *   # Pilot — 60Q, α retriever만, Haiku generator, Sonnet judge
 *   ANTHROPIC_API_KEY=sk-... npx tsx benchmark/ablation/run-qa-ablation.ts --sample
 *
 *   # API 키 없이 파이프 smoke (mock generator — 모든 변종이 "I don't know")
 *   npx tsx benchmark/ablation/run-qa-ablation.ts --sample --mock
 *
 * 옵션:
 *   --sample          : longmemeval_oracle_50.json (60Q)
 *   --medium          : longmemeval_oracle_200.json (205Q)
 *   --full            : longmemeval_oracle.json (500Q)
 *   --mock            : API 호출 없이 mock generator/judge 사용
 *   --only-alpha      : α retriever만 (β는 task #11 완성 후)
 *   --topk N          : retrieval top-k (기본 5)
 *   --max-tokens N    : Memory Context 토큰 cap (기본 4000)
 *   --gen-model NAME  : generator 모델 (기본 claude-haiku-4-5-20251001)
 *   --judge-model NAME: judge 모델 (기본 claude-sonnet-4-6)
 *   --districts MODES : DistrictUnit 3-way A/B (2026-04-18 Phase I).
 *                        쉼표 구분 서브셋: off,similarity,urban_plan
 *                        예) --districts off,similarity,urban_plan
 *                        미지정 시 단일 모드 (env DOSI_DISTRICT_MODE 또는 'off').
 *   --scenepropagation MODES : scene network propagation (2026-04-18 Phase II).
 *                              쉼표 구분: off,1hop,2hop
 *                              미지정 시 ['off'].
 *   --handoff MODES   : MOIM handoff 형식 (2026-04-18 V4 실험).
 *                        쉼표 구분: all,anchor
 *                          all    = 활성 scene 의 member shards 전부 (기본)
 *                          anchor = 활성 scene 의 anchor shard 만
 *                        미지정 시 ['all'].
 */

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import { JsonStore } from '../../src/storage.js';
import { SpatialMemoryEngine } from '../../src/engine.js';
import { defaultPromptBuilder } from './prompt-variants.js';
import { createTwoLayerJudge } from './judge.js';
import { createAnthropicGenerator, createMockGenerator } from './generator.js';
import { createAlphaRetriever } from './retrieval-alpha.js';
import { runAblation } from './harness.js';
import { ALL_PROMPT_VARIANTS } from './types.js';
import type { QAQuestion, SessionRecord, Retriever } from './types.js';

import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

// ─────────────────────────────────────────────────
// LongMemEval 로드 + 파싱
// ─────────────────────────────────────────────────

interface LongMemEvalEntry {
  question_id: string;
  question_type: string;
  question: string;
  answer: string;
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
    // answer 필드가 숫자·배열·null일 수 있으므로 문자열로 강제 normalize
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
      if (sessionMap.has(sid)) continue; // 세션은 글로벌 유니크
      sessionMap.set(sid, {
        sessionId: sid,
        date: dates[i] ?? 'unknown',
        turns: (haystacks[i] ?? []).map((t) => ({
          role: t.role === 'assistant' ? 'assistant' : 'user',
          content: t.content,
          has_answer: t.has_answer,
        })),
      });
    }
  }
  return { questions, sessions: Array.from(sessionMap.values()) };
}

// ─────────────────────────────────────────────────
// main
// ─────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);

  const useSample = args.includes('--sample');
  const useMedium = args.includes('--medium');
  const useFull = args.includes('--full');
  const useMock = args.includes('--mock');
  const onlyAlpha = args.includes('--only-alpha') || true; // β 구현 전까진 기본 alpha-only

  const topKArg = args.indexOf('--topk');
  const topK = topKArg >= 0 ? parseInt(args[topKArg + 1], 10) : 5;
  const maxTokArg = args.indexOf('--max-tokens');
  const maxContextTokens = maxTokArg >= 0 ? parseInt(args[maxTokArg + 1], 10) : 4000;
  const genModelArg = args.indexOf('--gen-model');
  const genModel = genModelArg >= 0 ? args[genModelArg + 1] : 'claude-haiku-4-5-20251001';
  const judgeModelArg = args.indexOf('--judge-model');
  const judgeModel = judgeModelArg >= 0 ? args[judgeModelArg + 1] : 'claude-sonnet-4-6';

  // 2026-04-18 Phase I · DistrictUnit 3-way A/B
  const districtArg = args.indexOf('--districts');
  const districtModes: Array<'off' | 'similarity' | 'urban_plan'> =
    districtArg >= 0
      ? args[districtArg + 1]
          .split(',')
          .map((s) => s.trim())
          .filter((m): m is 'off' | 'similarity' | 'urban_plan' =>
            m === 'off' || m === 'similarity' || m === 'urban_plan'
          )
      : [((process.env.DOSI_DISTRICT_MODE as 'off' | 'similarity' | 'urban_plan') ?? 'off')];

  // 2026-04-18 Phase II · scene propagation sweep
  const spArg = args.indexOf('--scenepropagation');
  const scenePropModes: Array<'off' | '1hop' | '2hop'> =
    spArg >= 0
      ? args[spArg + 1].split(',').map((s) => s.trim())
          .filter((m): m is 'off' | '1hop' | '2hop' => m === 'off' || m === '1hop' || m === '2hop')
      : ['off'];

  // 2026-04-18 V4 · MOIM handoff
  const handoffArg = args.indexOf('--handoff');
  const handoffModes: Array<'all' | 'anchor' | 'beta' | 'gamma' | 'street'> =
    handoffArg >= 0
      ? args[handoffArg + 1].split(',').map((s) => s.trim())
          .filter((m): m is 'all' | 'anchor' | 'beta' | 'gamma' | 'street' =>
            m === 'all' || m === 'anchor' || m === 'beta' || m === 'gamma' || m === 'street'
          )
      : ['all'];

  // 2026-04-20 P2-S6-E · citation grouping axis
  //   --citation-group scene,street → 각 retrieval × 각 그룹 모드 조합으로 retriever 생성.
  //   retrieve 호출 직전에 engine.setCitationGroup(cg) → ctor-env 버그 회피.
  //   미지정 시 env DOSI_CITATION_GROUP 또는 'street' (2026-04-20 #41 production default).
  const cgArg = args.indexOf('--citation-group');
  const citationGroupModes: Array<'scene' | 'street'> =
    cgArg >= 0
      ? args[cgArg + 1].split(',').map((s) => s.trim())
          .filter((m): m is 'scene' | 'street' => m === 'scene' || m === 'street')
      : [((process.env.DOSI_CITATION_GROUP as 'scene' | 'street') ?? 'street')];

  // 데이터 선택
  const dataFile =
    useFull ? 'longmemeval_oracle.json'
    : useMedium ? 'longmemeval_oracle_200.json'
    : useSample ? 'longmemeval_oracle_50.json'
    : 'longmemeval_oracle_sample.json'; // 기본 10Q 스모크

  const dataPath = join(import.meta.dirname, '..', 'data', dataFile);
  if (!existsSync(dataPath)) {
    console.error(`❌ 데이터 파일 없음: ${dataPath}`);
    process.exit(1);
  }

  console.log('═══════════════════════════════════════════════════');
  console.log('📊 (다) QA Prompt Ablation Harness');
  console.log('═══════════════════════════════════════════════════');
  console.log(`  데이터: ${dataPath}`);
  console.log(`  Generator: ${useMock ? 'MOCK' : genModel}`);
  console.log(`  Judge: ${useMock ? 'MOCK' : judgeModel}`);
  console.log(`  topK: ${topK}, max context tokens: ${maxContextTokens}`);
  console.log(`  Retriever: ${onlyAlpha ? 'α only' : 'α + β'}`);
  console.log(`  District modes: ${districtModes.join(', ')}`);
  console.log(`  Scene propagation: ${scenePropModes.join(', ')}`);
  console.log(`  Handoff: ${handoffModes.join(', ')}`);
  console.log(`  Citation group: ${citationGroupModes.join(', ')}`);
  console.log('');

  const entries: LongMemEvalEntry[] = JSON.parse(readFileSync(dataPath, 'utf8'));
  const { questions, sessions } = parseLongMemEval(entries);
  console.log(`📥 ${questions.length}개 질문, ${sessions.length}개 고유 세션 로드`);

  // ── Retrievers ── (district × scenePropagation × handoff)
  //   district 별 엔진 공유 (ingest 동일). scenePropagation/handoff 는 retrieval 런타임 옵션.
  const retrievers: Retriever[] = [];
  const engines: Array<{ mode: string; engine: SpatialMemoryEngine }> = [];
  for (const mode of districtModes) {
    const benchDir = join(tmpdir(), `dosi-ablation-${mode}-${Date.now()}`);
    mkdirSync(benchDir, { recursive: true });
    writeFileSync(join(benchDir, 'graph.json'), JSON.stringify({ nodes: [], edges: [], domains: {} }));
    writeFileSync(join(benchDir, 'shards.json'), '[]');
    writeFileSync(join(benchDir, 'scenes.json'), '[]');

    const store = new JsonStore(benchDir);
    const engine = new SpatialMemoryEngine(store);
    engine.setDistrictMode(mode);
    engines.push({ mode, engine });

    // 각 district 엔진 × scenePropagation × handoff × citationGroup 조합마다 retriever 인스턴스 생성.
    // 엔진은 공유되지만 setScenePropagation/setCitationGroup 이 retrieval 시점 상태를 바꿔야 하므로,
    //   여기선 ingest 공유·retrieval 시 per-variant 엔진 상태 변경 방식이 깔끔.
    //   단순화 위해 각 조합마다 전용 retriever wrapper 생성 (retrieve 시점에 상태 토글).
    for (const sp of scenePropModes) {
      for (const hf of handoffModes) {
        for (const cg of citationGroupModes) {
          // 2026-04-20 #41 · singleAxes 는 "축을 안 건드린 production-default 조합" 을 의미.
          //   cg default 가 'scene' → 'street' 로 바뀌었으므로 해당 check 도 'street' 로 업데이트.
          //   이전 v1 호환 path 는 `alpha_dosi_off_sp-off_hf-all_cg-scene` 로 verbose naming.
          const singleAxes =
            districtModes.length === 1 && mode === 'off' &&
            scenePropModes.length === 1 && sp === 'off' &&
            handoffModes.length === 1 && hf === 'all' &&
            citationGroupModes.length === 1 && cg === 'street';
          const name = singleAxes
            ? 'alpha_dosi'                             // 단일 baseline 호환 (production default)
            : `alpha_dosi_${mode}_sp-${sp}_hf-${hf}_cg-${cg}`;
          const baseRetr = await createAlphaRetriever(engine, { name, handoffMode: hf });
          // scenePropagation + citation group 은 retrieve 호출 직전에 엔진 상태 토글
          const wrapped: Retriever = {
            name: baseRetr.name,
            ingest: baseRetr.ingest,  // 공유 ingest
            retrieve: async (q, k) => {
              engine.setScenePropagation(sp);
              engine.setCitationGroup(cg);
              return baseRetr.retrieve(q, k);
            },
          };
          retrievers.push(wrapped);
        }
      }
    }
  }
  // 첫 엔진을 dosiEngine 로 harness 에 전달 (P2 조립에서 주 쓰임 — retrieval 결과는 각자의 retriever 를 통함)
  const primaryEngine = engines[0].engine;
  if (!onlyAlpha) {
    console.warn('⚠️  β retriever 미구현. α만 돌림.');
  }

  // ── Generator + Judge ──
  const generator = useMock ? createMockGenerator() : createAnthropicGenerator(genModel);
  const judgeGen  = useMock ? createMockGenerator('{"score":1,"missing_key_fact":false,"hallucination":false,"reason":"mock"}')
                            : createAnthropicGenerator(judgeModel);
  const judge = createTwoLayerJudge(judgeGen, judgeModel);

  // ── Output 디렉토리 ──
  const outputDir = join(import.meta.dirname, '..', 'results', 'ablation');

  // ── Run ──
  await runAblation({
    retrievers,
    variants: [...ALL_PROMPT_VARIANTS], // P0 / P1 / P2β / P2α
    questions,
    sessions,
    topK,
    maxContextTokens,
    generator,
    judge,
    promptBuilder: defaultPromptBuilder,
    outputDir,
    verbose: useSample || args.includes('--verbose'),
    dosiEngine: primaryEngine,
  });
}

main().catch((err) => {
  console.error('❌ 실행 실패:', err);
  process.exit(1);
});
