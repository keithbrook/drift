/**
 * 2-layer judge — containment prefilter + LLM grader.
 *
 * Layer 1 (무료): ground truth의 substring 포함 여부로 명확한 정답/오답 빠르게 판정.
 * Layer 2 (LLM): 회색지대만 Sonnet 4.6 grader에게 0~3 점수 판정 위임.
 *
 * §E4 · 2-layer judging 프로토콜.
 */

import type {
  Judge,
  JudgeVerdict,
  QAQuestion,
  Generator,
} from './types.js';

// ─────────────────────────────────────────────────
// Layer 1 — 문자열 기반 빠른 판정
// ─────────────────────────────────────────────────

/** 문자열 정규화 — 대소문자·구두점·공백 무시. */
function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\s\u00a0]+/g, ' ')
    .replace(/[.,!?;:'"()[\]{}—–-]/g, '')
    .trim();
}

/** 사용자가 "모른다"고 답했는지 (다양한 형태). */
function isAbstention(candidate: string): boolean {
  const n = normalize(candidate);
  if (!n) return true;
  const markers = [
    "i don't know",
    "i do not know",
    'unknown',
    'no information',
    'not sure',
    '모르겠',
    '모름',
    '알 수 없',
  ];
  return markers.some((m) => n.includes(m));
}

export interface Layer1Result {
  verdict: 'confident_correct' | 'confident_wrong' | 'gray';
  reason?: string;
}

/**
 * Layer 1 판정.
 *   - ground truth 비어 있고 abstention = 정답 (abstention 질문)
 *   - ground truth 비어 있지 않고 candidate 비어 있음 or abstention = 오답
 *   - ground truth가 candidate에 substring 포함 = 정답 (confident)
 *   - 그 외 = gray → Layer 2
 */
export function layer1Containment(question: QAQuestion, candidate: string): Layer1Result {
  // 방어적: groundTruth 가 string 아닐 수 있음 (숫자·배열 등)
  const gt = (typeof question.groundTruth === 'string'
    ? question.groundTruth
    : String(question.groundTruth ?? '')).trim();
  const cand = (typeof candidate === 'string' ? candidate : String(candidate ?? '')).trim();

  if (!gt) {
    // abstention 질문 (정답 없음 = "I don't know"가 정답)
    if (isAbstention(cand)) return { verdict: 'confident_correct', reason: 'abstention matched' };
    // 확신 없음 — LLM 판정 (답변이 의미 있게 "모름"을 표현했을 수도)
    return { verdict: 'gray', reason: 'abstention expected, candidate non-empty' };
  }

  if (!cand || isAbstention(cand)) {
    return { verdict: 'confident_wrong', reason: 'candidate empty or abstained when answer exists' };
  }

  const gtN = normalize(gt);
  const candN = normalize(cand);
  if (gtN && candN.includes(gtN)) {
    return { verdict: 'confident_correct', reason: 'ground truth substring match' };
  }

  // substring 매칭 실패했지만 의미 동등일 수 있음 → LLM
  return { verdict: 'gray' };
}

// ─────────────────────────────────────────────────
// Layer 2 — LLM grader (Sonnet 4.6)
// ─────────────────────────────────────────────────

const JUDGE_SYSTEM = `You are an exacting evaluator for question-answering systems.
Given a question, the canonical answer, and a candidate answer, return a strict JSON verdict.
Score the candidate on a 0-3 scale:
  3 = exactly correct, no missing key fact
  2 = substantively correct (minor wording or missing detail, but core answer right)
  1 = partially correct (touches the topic but misses the actual answer)
  0 = wrong or irrelevant
Also flag:
  missing_key_fact = true if a critical detail from the canonical answer is absent
  hallucination = true if the candidate fabricates specifics not in the canonical answer
Return ONLY valid JSON, no preamble.`;

function buildJudgeUserMessage(question: QAQuestion, candidate: string): string {
  return [
    `Question: ${question.question}`,
    `Canonical answer: ${question.groundTruth || '(abstention — the correct behavior is to say I do not know)'}`,
    `Candidate answer: ${candidate || '(empty)'}`,
    '',
    'Return JSON with exactly these keys:',
    '{"score": 0-3, "missing_key_fact": bool, "hallucination": bool, "reason": "short explanation"}',
  ].join('\n');
}

/** LLM grader 결과 JSON 파싱. 실패 시 보수적 fallback (score 1, gray). */
function parseJudgeResponse(raw: string): {
  score: 0 | 1 | 2 | 3;
  missingKeyFact?: boolean;
  hallucination?: boolean;
  reason?: string;
} {
  // ```json ... ``` 블록 제거
  const cleaned = raw.replace(/```json\s*|```\s*/g, '').trim();
  try {
    const obj = JSON.parse(cleaned);
    const score = Math.max(0, Math.min(3, Math.round(Number(obj.score ?? 1)))) as 0 | 1 | 2 | 3;
    return {
      score,
      missingKeyFact: Boolean(obj.missing_key_fact),
      hallucination: Boolean(obj.hallucination),
      reason: typeof obj.reason === 'string' ? obj.reason.slice(0, 200) : undefined,
    };
  } catch {
    // JSON 파싱 실패 — 보수적으로 gray score
    return { score: 1, reason: `parse_fail: ${raw.slice(0, 80)}` };
  }
}

// ─────────────────────────────────────────────────
// 통합 Judge
// ─────────────────────────────────────────────────

export function createTwoLayerJudge(
  graderLLM: Generator,
  model = 'claude-sonnet-4-6'
): Judge {
  return {
    model,
    async judge(question: QAQuestion, candidate: string): Promise<JudgeVerdict> {
      const l1 = layer1Containment(question, candidate);
      if (l1.verdict === 'confident_correct') {
        return {
          layer: 1,
          score: 3,
          reason: l1.reason,
          llmCalled: false,
        };
      }
      if (l1.verdict === 'confident_wrong') {
        return {
          layer: 1,
          score: 0,
          reason: l1.reason,
          llmCalled: false,
        };
      }

      // gray → Layer 2
      const resp = await graderLLM.generate({
        system: JUDGE_SYSTEM,
        user: buildJudgeUserMessage(question, candidate),
        model,
        temperature: 0,
        maxTokens: 200,
      });

      const parsed = parseJudgeResponse(resp.text);
      return {
        layer: 2,
        score: parsed.score,
        missingKeyFact: parsed.missingKeyFact,
        hallucination: parsed.hallucination,
        reason: parsed.reason,
        llmCalled: true,
        costUsd: resp.costUsd,
      };
    },
  };
}

// 단위 테스트용 export
export const _internals = {
  normalize,
  isAbstention,
  parseJudgeResponse,
  JUDGE_SYSTEM,
  buildJudgeUserMessage,
};
