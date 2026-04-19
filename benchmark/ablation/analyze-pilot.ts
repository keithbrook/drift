#!/usr/bin/env tsx
/**
 * Pilot 결과 분석 헬퍼 — 실패 케이스 breakdown, P0 vs P2 비교 샘플.
 *
 * 사용:
 *   npx tsx benchmark/ablation/analyze-pilot.ts <ablation-*.json>
 */

import { readFileSync } from 'node:fs';

interface Trial {
  questionId: string;
  questionType: string;
  retriever: string;
  variant: string;
  generatedText: string;
  verdict: { score: number; reason?: string; layer: number; llmCalled: boolean };
  promptTokens: number;
  outputTokens: number;
}

const jsonPath = process.argv[2];
if (!jsonPath) {
  console.error('Usage: analyze-pilot.ts <json-path>');
  process.exit(1);
}

const data = JSON.parse(readFileSync(jsonPath, 'utf8')) as { trials: Trial[] };

// Group by questionId
const byQ = new Map<string, Record<string, Trial>>();
for (const t of data.trials) {
  if (!byQ.has(t.questionId)) byQ.set(t.questionId, {});
  byQ.get(t.questionId)![t.variant] = t;
}

const p0p2 = { bothCorrect: [] as string[], p0WrongP2Right: [] as string[], p0RightP2Wrong: [] as string[], bothWrong: [] as string[] };
for (const [qid, vs] of byQ) {
  const p0 = vs.P0;
  const p2b = vs.P2_beta;
  if (!p0 || !p2b) continue;
  const p0ok = p0.verdict.score >= 2;
  const p2ok = p2b.verdict.score >= 2;
  if (p0ok && p2ok) p0p2.bothCorrect.push(qid);
  else if (!p0ok && p2ok) p0p2.p0WrongP2Right.push(qid);
  else if (p0ok && !p2ok) p0p2.p0RightP2Wrong.push(qid);
  else p0p2.bothWrong.push(qid);
}

console.log('=== P0 vs P2β 정답/오답 분포 ===');
console.log('both correct   :', p0p2.bothCorrect.length);
console.log('p0 wrong, p2 ok:', p0p2.p0WrongP2Right.length);
console.log('p0 ok, p2 wrong:', p0p2.p0RightP2Wrong.length);
console.log('both wrong     :', p0p2.bothWrong.length);
console.log('');

function showCase(qid: string, label: string) {
  const v = byQ.get(qid)!;
  console.log(`━━━━━━ ${label} ━━━━━━`);
  console.log(`Q [${v.P0.questionType}] ${qid}`);
  console.log(`P0  score=${v.P0.verdict.score} layer=${v.P0.verdict.layer} tok=${v.P0.promptTokens}`);
  console.log(`    reason: ${(v.P0.verdict.reason || '').slice(0, 200)}`);
  console.log(`    gen:    ${v.P0.generatedText.slice(0, 200).replace(/\n/g, ' ')}`);
  console.log(`P1  score=${v.P1?.verdict.score} layer=${v.P1?.verdict.layer} tok=${v.P1?.promptTokens}`);
  console.log(`P2α score=${v.P2_alpha?.verdict.score} layer=${v.P2_alpha?.verdict.layer} tok=${v.P2_alpha?.promptTokens}`);
  console.log(`P2β score=${v.P2_beta.verdict.score} layer=${v.P2_beta.verdict.layer} tok=${v.P2_beta.promptTokens}`);
  console.log(`    reason: ${(v.P2_beta.verdict.reason || '').slice(0, 200)}`);
  console.log(`    gen:    ${v.P2_beta.generatedText.slice(0, 200).replace(/\n/g, ' ')}`);
  console.log('');
}

// 각 카테고리에서 몇 개 샘플
console.log('\n=== 양쪽 다 오답 (샘플 3) ===');
for (const qid of p0p2.bothWrong.slice(0, 3)) showCase(qid, 'both wrong');

console.log('\n=== P0 맞춤, P2 틀림 (샘플 3) ===');
for (const qid of p0p2.p0RightP2Wrong.slice(0, 3)) showCase(qid, 'p0 right, p2 wrong');

console.log('\n=== P2 만 맞춤 (샘플 3) ===');
for (const qid of p0p2.p0WrongP2Right.slice(0, 3)) showCase(qid, 'p2 saved');

console.log('\n=== 양쪽 다 맞춤 (샘플 2) ===');
for (const qid of p0p2.bothCorrect.slice(0, 2)) showCase(qid, 'both ok');

// 토큰 분포
const avg = (nums: number[]) => nums.length ? nums.reduce((s, n) => s + n, 0) / nums.length : 0;
const tok = (variant: string) => data.trials.filter((t) => t.variant === variant).map((t) => t.promptTokens);
console.log('\n=== 토큰 평균 ===');
for (const v of ['P0','P1','P2_alpha','P2_beta']) {
  const t = tok(v);
  console.log(`${v.padEnd(10)} avg=${avg(t).toFixed(0)} min=${Math.min(...t)} max=${Math.max(...t)}`);
}

// 질문 타입별 Binary 정확도
console.log('\n=== 질문 타입별 Binary 정확도 (score>=2) ===');
const types = new Set(data.trials.map((t) => t.questionType));
const pad = (s: string, n: number) => s.padEnd(n);
console.log(pad('type', 30), ['P0','P1','P2_alpha','P2_beta'].map((v) => pad(v, 10)).join(''));
for (const type of types) {
  const row = ['P0','P1','P2_alpha','P2_beta'].map((v) => {
    const tt = data.trials.filter((t) => t.questionType === type && t.variant === v);
    const ok = tt.filter((t) => t.verdict.score >= 2).length;
    return `${(100*ok/tt.length).toFixed(0)}%(${ok}/${tt.length})`;
  });
  console.log(pad(type, 30), row.map((r) => pad(r, 10)).join(''));
}
