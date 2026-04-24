/**
 * (다) QA Prompt Ablation — 메인 runner.
 *
 * for (question, retriever, variant) → retrieve → build → generate → judge → record
 * 결과 집계 → JSON + Markdown 리포트.
 */

import { writeFileSync, mkdirSync, readFileSync, existsSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

import type {
  RunConfig,
  TrialResult,
  AggregateMetrics,
  PromptBuildContext,
  SessionRecord,
} from './types.js';

// 2026-04-21 · 10k scale 재측정용 런타임 제어 (env-based, API 표면 불변).
//   ABLATION_ONLY_VARIANTS : "P0,P2_beta_v3" — 이 variant 만 실행 (trim · no-op if empty)
//   ABLATION_CHECKPOINT    : JSONL 경로 — trial 완료마다 append. 재실행 시 동일 (qid,retr,variant) skip.
//   ABLATION_CONCURRENCY   : 기본 1 (serial). 8~10 권장. Promise 기반 simple semaphore.
function parseEnvList(v: string | undefined): Set<string> | null {
  if (!v) return null;
  const arr = v.split(',').map((s) => s.trim()).filter(Boolean);
  return arr.length > 0 ? new Set(arr) : null;
}
function createSemaphore(max: number) {
  let active = 0;
  const q: Array<() => void> = [];
  return {
    async acquire() {
      if (active < max) { active++; return; }
      await new Promise<void>((res) => q.push(res));
      active++;
    },
    release() {
      active--;
      const next = q.shift();
      if (next) next();
    },
  };
}

// ─────────────────────────────────────────────────
// 집계
// ─────────────────────────────────────────────────

function aggregate(trials: TrialResult[]): AggregateMetrics {
  const n = trials.length;
  if (n === 0) {
    return {
      n: 0, binaryAccuracy: 0, gradedMean: 0,
      hallucinationRate: 0, missingKeyFactRate: 0,
      avgPromptTokens: 0, avgOutputTokens: 0, totalCostUsd: 0,
    };
  }
  const sumScore = trials.reduce((s, t) => s + t.verdict.score, 0);
  const correct = trials.filter((t) => t.verdict.score >= 2).length;
  const hallucinations = trials.filter((t) => t.verdict.hallucination).length;
  const missing = trials.filter((t) => t.verdict.missingKeyFact).length;
  const sumPromptTokens = trials.reduce((s, t) => s + t.promptTokens, 0);
  const sumOutputTokens = trials.reduce((s, t) => s + t.outputTokens, 0);
  const totalCost = trials.reduce((s, t) => s + t.generatorCostUsd + t.judgeCostUsd, 0);
  return {
    n,
    binaryAccuracy: correct / n,
    gradedMean: sumScore / n,
    hallucinationRate: hallucinations / n,
    missingKeyFactRate: missing / n,
    avgPromptTokens: sumPromptTokens / n,
    avgOutputTokens: sumOutputTokens / n,
    totalCostUsd: totalCost,
  };
}

function groupKey(t: TrialResult): string {
  return `${t.retriever}::${t.variant}`;
}

function groupAggregate(trials: TrialResult[]): Record<string, AggregateMetrics> {
  const groups = new Map<string, TrialResult[]>();
  for (const t of trials) {
    const k = groupKey(t);
    const arr = groups.get(k) ?? [];
    arr.push(t);
    groups.set(k, arr);
  }
  const result: Record<string, AggregateMetrics> = {};
  for (const [k, arr] of groups) result[k] = aggregate(arr);
  return result;
}

// ─────────────────────────────────────────────────
// Markdown 리포트 렌더
// ─────────────────────────────────────────────────

function renderReport(
  groups: Record<string, AggregateMetrics>,
  overall: AggregateMetrics,
  meta: { generator: string; judge: string; totalQuestions: number; elapsedMs: number }
): string {
  const lines: string[] = [];
  lines.push(`# (다) QA Prompt Ablation — Pilot 결과\n`);
  lines.push(`- 생성: ${new Date().toISOString()}`);
  lines.push(`- Generator: \`${meta.generator}\``);
  lines.push(`- Judge: \`${meta.judge}\``);
  lines.push(`- 질문 수: ${meta.totalQuestions}`);
  lines.push(`- 총 trial: ${overall.n}`);
  lines.push(`- 경과 시간: ${(meta.elapsedMs / 1000).toFixed(1)}s`);
  lines.push(`- 총 비용: $${overall.totalCostUsd.toFixed(4)}`);
  lines.push('');
  lines.push(`## 변종별 집계\n`);
  lines.push(`| Retriever · Variant | N | Binary Acc | Graded Mean | Hallucination | Missing Fact | Avg In | Avg Out | Cost |`);
  lines.push(`|---|---|---|---|---|---|---|---|---|`);
  const keys = Object.keys(groups).sort();
  for (const k of keys) {
    const m = groups[k];
    lines.push(
      `| ${k} | ${m.n} | ${(m.binaryAccuracy * 100).toFixed(1)}% | ${m.gradedMean.toFixed(2)} | ` +
      `${(m.hallucinationRate * 100).toFixed(1)}% | ${(m.missingKeyFactRate * 100).toFixed(1)}% | ` +
      `${m.avgPromptTokens.toFixed(0)} | ${m.avgOutputTokens.toFixed(0)} | $${m.totalCostUsd.toFixed(4)} |`
    );
  }
  lines.push('');

  // Δ 계산 (주 지표: P2β - P0 · Graded mean)
  lines.push(`## 핵심 Δ (P2β − P0)\n`);
  for (const retr of ['alpha_dosi', 'beta_chroma']) {
    const p0 = groups[`${retr}::P0`];
    const p2b = groups[`${retr}::P2_beta`];
    if (p0 && p2b) {
      const dGraded = p2b.gradedMean - p0.gradedMean;
      const dBin = p2b.binaryAccuracy - p0.binaryAccuracy;
      lines.push(`- \`${retr}\`: Graded Δ = ${dGraded >= 0 ? '+' : ''}${dGraded.toFixed(3)}, Binary Δ = ${dBin >= 0 ? '+' : ''}${(dBin * 100).toFixed(1)}%p`);
    }
  }
  lines.push('');

  return lines.join('\n');
}

// ─────────────────────────────────────────────────
// 메인 러너
// ─────────────────────────────────────────────────

export async function runAblation(config: RunConfig): Promise<{
  trials: TrialResult[];
  groups: Record<string, AggregateMetrics>;
  overall: AggregateMetrics;
}> {
  const startTime = Date.now();
  const { retrievers, variants, questions, sessions, topK, maxContextTokens,
          generator, judge, promptBuilder, outputDir, verbose } = config;

  // sessions Map 구성 (P0/P1 verbatim용)
  const sessionsById = new Map<string, SessionRecord>();
  for (const s of sessions) sessionsById.set(s.sessionId, s);

  // ── Phase 1: 각 retriever 인제스트 (1회씩) ──
  console.log(`🔄 Phase 1: Retriever 인제스트 (${retrievers.length}개)`);
  for (const retr of retrievers) {
    const t0 = Date.now();
    await retr.ingest(sessions);
    console.log(`  ✓ ${retr.name} 인제스트 완료 (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  }

  // ── Phase 2: Trial 루프 ──
  //   2026-04-21 · variant 필터 + checkpoint skip + concurrency 지원 (env-based)
  const variantFilter = parseEnvList(process.env.ABLATION_ONLY_VARIANTS);
  const effVariants = variantFilter ? variants.filter((v) => variantFilter.has(v)) : variants;
  const checkpointPath = process.env.ABLATION_CHECKPOINT?.trim();
  const concurrency = Math.max(1, parseInt(process.env.ABLATION_CONCURRENCY ?? '1', 10) || 1);

  const done = new Set<string>();
  const trials: TrialResult[] = [];
  if (checkpointPath && existsSync(checkpointPath)) {
    const lines = readFileSync(checkpointPath, 'utf8').split('\n').filter(Boolean);
    for (const ln of lines) {
      try {
        const t = JSON.parse(ln) as TrialResult;
        done.add(`${t.questionId}::${t.retriever}::${t.variant}`);
        trials.push(t);
      } catch {}
    }
    console.log(`  [checkpoint] resumed ${trials.length} trials from ${checkpointPath}`);
  } else if (checkpointPath) {
    mkdirSync(join(checkpointPath, '..'), { recursive: true });
  }

  const totalTrials = questions.length * retrievers.length * effVariants.length;
  console.log(
    `\n🧪 Phase 2: Trial 실행 (총 ${totalTrials}회, variants=${effVariants.join(',')}, concurrency=${concurrency})`
  );
  let trialIdx = done.size;
  let lastLogAt = 0;
  let consecutiveFailures = 0;
  const FAIL_ABORT_THRESHOLD = 5;
  const sem = createSemaphore(concurrency);

  async function runOneTrial(
    question: (typeof questions)[number],
    retr: (typeof retrievers)[number],
    retrResult: { hits: any; scenePromptInternal?: any; sceneSummaries?: any },
    variant: string
  ): Promise<TrialResult | null> {
    const key = `${question.id}::${retr.name}::${variant}`;
    if (done.has(key)) return null;
    const ctx: PromptBuildContext = {
      question,
      hits: retrResult.hits,
      sessionsById,
      scenePromptInternal: retrResult.scenePromptInternal,
      sceneSummaries: retrResult.sceneSummaries,
      maxContextTokens,
    };
    const trialStart = Date.now();
    try {
      const prompt = promptBuilder.build(variant as any, ctx);
      const gen = await generator.generate({
        system: prompt.system,
        user: prompt.user,
        model: generator.model,
        temperature: 0,
        maxTokens: 512,
      });
      const verdict = await judge.judge(question, gen.text);
      const t: TrialResult = {
        questionId: question.id,
        questionType: question.type,
        retriever: retr.name,
        variant: variant as any,
        generatedText: gen.text,
        verdict,
        promptTokens: gen.inputTokens,
        outputTokens: gen.outputTokens,
        generatorCostUsd: gen.costUsd,
        judgeCostUsd: verdict.costUsd ?? 0,
        elapsedMs: Date.now() - trialStart,
      };
      trials.push(t);
      done.add(key);
      if (checkpointPath) appendFileSync(checkpointPath, JSON.stringify(t) + '\n');
      consecutiveFailures = 0;
      return t;
    } catch (err) {
      consecutiveFailures++;
      const msg = (err as Error).message;
      console.error(`  ⚠️ trial 실패 [${retr.name}/${variant}/${question.id}]: ${msg}`);
      if (consecutiveFailures >= FAIL_ABORT_THRESHOLD) {
        console.error(`\n❌ 연속 ${FAIL_ABORT_THRESHOLD}회 trial 실패 — 조기 중단.`);
        throw new Error(`Aborted after ${FAIL_ABORT_THRESHOLD} consecutive failures.`);
      }
      return null;
    }
  }

  const trialPromises: Promise<unknown>[] = [];
  for (const question of questions) {
    for (const retr of retrievers) {
      // variant 전부 skip 이면 retrieve 도 건너뜀
      const needed = effVariants.filter((v) => !done.has(`${question.id}::${retr.name}::${v}`));
      if (needed.length === 0) { trialIdx += effVariants.length; continue; }
      let retrResult: any;
      try {
        retrResult = await retr.retrieve(question, topK);
      } catch (err) {
        console.error(`  ⚠️ retrieve 실패 [${retr.name}/${question.id}]: ${(err as Error).message}`);
        continue;
      }
      for (const variant of effVariants) {
        if (done.has(`${question.id}::${retr.name}::${variant}`)) continue;
        await sem.acquire();
        const p = runOneTrial(question, retr, retrResult, variant)
          .then((t) => {
            if (t) {
              trialIdx++;
              if (verbose || Date.now() - lastLogAt > 5000 || trialIdx % Math.max(1, Math.floor(totalTrials / 20)) === 0) {
                const pct = ((trialIdx / totalTrials) * 100).toFixed(1);
                const costSoFar = trials.reduce((s, t2) => s + t2.generatorCostUsd + t2.judgeCostUsd, 0);
                console.log(`  [${trialIdx}/${totalTrials}] ${pct}% · $${costSoFar.toFixed(3)}`);
                lastLogAt = Date.now();
              }
            }
          })
          .finally(() => sem.release());
        trialPromises.push(p);
      }
    }
  }
  await Promise.all(trialPromises);

  // ── Phase 3: 집계 + 저장 ──
  const groups = groupAggregate(trials);
  const overall = aggregate(trials);
  const elapsedMs = Date.now() - startTime;

  mkdirSync(outputDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const jsonPath = join(outputDir, `ablation-${ts}.json`);
  const mdPath = join(outputDir, `ablation-${ts}.md`);
  writeFileSync(jsonPath, JSON.stringify({ trials, groups, overall, config: { topK, maxContextTokens, generator: generator.model, judge: judge.model } }, null, 2));
  writeFileSync(mdPath, renderReport(groups, overall, {
    generator: generator.model,
    judge: judge.model,
    totalQuestions: questions.length,
    elapsedMs,
  }));

  console.log(`\n💾 결과 저장:`);
  console.log(`   ${jsonPath}`);
  console.log(`   ${mdPath}`);
  console.log(`\n📊 집계 요약:`);
  for (const k of Object.keys(groups).sort()) {
    const m = groups[k];
    console.log(`   ${k.padEnd(24)} N=${m.n} Bin=${(m.binaryAccuracy * 100).toFixed(1)}% Graded=${m.gradedMean.toFixed(2)} Cost=$${m.totalCostUsd.toFixed(3)}`);
  }
  console.log(`\n   ⏱  ${(elapsedMs / 1000).toFixed(1)}s · 💰 $${overall.totalCostUsd.toFixed(4)}`);

  return { trials, groups, overall };
}
