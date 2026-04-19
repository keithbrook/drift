/**
 * Prompt 변종 빌더 — P0 / P1 / P2β / P2α.
 *
 * 공정 비교를 위해 system 메시지, 질문 위치, 토큰 cap은 세 변종 모두 동일.
 * Memory Context 블록만 변종별로 달라진다.
 *
 * §E4 · 방법론 증명 실험의 핵심 모듈.
 */

import { renderScenePrompt } from '../../src/prompt-renderer.js';
import type {
  PromptBuildContext,
  PromptBuilder,
  PromptVariant,
  BuiltPrompt,
  SessionRecord,
  RetrievalHit,
} from './types.js';

// ─────────────────────────────────────────────────
// 공통 요소 (모든 변종 동일)
// ─────────────────────────────────────────────────

const SYSTEM_MESSAGE = `You are a helpful assistant answering questions based on the user's past conversations. Use only the memory context provided. If the answer cannot be found or reasonably inferred, respond "I don't know." Answer concisely and specifically.`;

/** engine.ts와 동일한 한글/영문 토큰 추정. */
function estimateTokens(text: string): number {
  const kr = (text.match(/[\uAC00-\uD7AF]/g) || []).length;
  return Math.ceil(kr / 2 + (text.length - kr) / 4);
}

/** 세션 하나를 verbatim 텍스트로 직렬화. 날짜 헤더 + User/Assistant 턴 레이블. */
function serializeSession(session: SessionRecord): string {
  const lines: string[] = [`--- Session ${session.date} ---`];
  for (const turn of session.turns) {
    const role = turn.role === 'user' ? 'User' : 'Assistant';
    lines.push(`${role}: ${turn.content}`);
  }
  return lines.join('\n');
}

/**
 * Score-first packing — top-k session을 score 순으로 채우되 토큰 cap 유지.
 * 한 세션이 너무 커서 cap 초과하면 그 세션 전체를 생략(일부 절단 X — partial 세션은 다른 변종과 비교 더러워짐).
 * 모든 세션이 초과하는 극단적 경우에만 최상위 세션을 끝에서부터 자름.
 */
function packSessionsVerbatim(
  hits: RetrievalHit[],
  sessionsById: Map<string, SessionRecord>,
  cap: number
): { blocks: string[]; usedTokens: number } {
  const blocks: string[] = [];
  let usedTokens = 0;

  // score 내림차순 가정 (retriever가 정렬해 넘겨줌)
  for (const hit of hits) {
    const session = sessionsById.get(hit.sessionId);
    if (!session) continue;
    const block = serializeSession(session);
    const tokens = estimateTokens(block);
    if (usedTokens + tokens <= cap) {
      blocks.push(block);
      usedTokens += tokens;
    }
    // cap 초과면 건너뛰고 다음 세션 시도 (더 짧을 수 있음)
  }

  // 단 하나도 못 담았으면 → 최상위 세션을 잘라서라도 담음 (baseline이 텅 빈 상태 방지)
  if (blocks.length === 0 && hits.length > 0) {
    const session = sessionsById.get(hits[0].sessionId);
    if (session) {
      const full = serializeSession(session);
      const cutChars = Math.max(200, cap * 4 - 200);
      blocks.push(full.slice(0, cutChars) + '\n…(session truncated)');
      usedTokens = estimateTokens(blocks[0]);
    }
  }

  return { blocks, usedTokens };
}

// ─────────────────────────────────────────────────
// 변종별 Memory Context 빌더
// ─────────────────────────────────────────────────

function buildP0MemoryBlock(ctx: PromptBuildContext): string {
  const { blocks } = packSessionsVerbatim(ctx.hits, ctx.sessionsById, ctx.maxContextTokens);
  if (blocks.length === 0) return '(관련 기억이 없습니다.)';
  return blocks.join('\n\n');
}

function buildP1MemoryBlock(ctx: PromptBuildContext): string {
  // P0 + scene summary 한 줄
  const p0 = buildP0MemoryBlock(ctx);
  const summaries = (ctx.sceneSummaries ?? []).slice(0, 3);
  if (summaries.length === 0) return p0;
  const header = `**이 기억의 맥락**: ${summaries.join(' / ')}`;
  return `${header}\n\n${p0}`;
}

function buildP2MemoryBlock(
  ctx: PromptBuildContext,
  mode: 'beta' | 'alpha',
  layout: 'flat' | 'scene-grouped' = 'flat'
): string {
  // P2는 DOSI scene prompt. internal 구조체가 없으면 degrade to P1.
  if (!ctx.scenePromptInternal) {
    // degrade 표시를 주석으로 — 이 경우는 Option X 유지 실패, 로그·디버깅용
    return `(scenePromptInternal 없음 — P1 fallback)\n\n${buildP1MemoryBlock(ctx)}`;
  }
  return renderScenePrompt(ctx.scenePromptInternal, {
    mode,
    layout,
    maxTokens: ctx.maxContextTokens,
    language: 'ko',
  });
}

// ─────────────────────────────────────────────────
// 통합 빌더
// ─────────────────────────────────────────────────

function assemble(system: string, memoryBlock: string, question: string): BuiltPrompt {
  const user = `### Memory Context\n${memoryBlock}\n\n### Question\n${question}`;
  const tokenEstimate = estimateTokens(system) + estimateTokens(user);
  return { system, user, tokenEstimate };
}

export const defaultPromptBuilder: PromptBuilder = {
  build(variant: PromptVariant, ctx: PromptBuildContext): BuiltPrompt {
    let memory: string;
    switch (variant) {
      case 'P0':
        memory = buildP0MemoryBlock(ctx);
        break;
      case 'P1':
        memory = buildP1MemoryBlock(ctx);
        break;
      case 'P2_beta':
        memory = buildP2MemoryBlock(ctx, 'beta', 'flat');
        break;
      case 'P2_alpha':
        memory = buildP2MemoryBlock(ctx, 'alpha', 'flat');
        break;
      case 'P2_beta_v3':
        // Phase III (2026-04-18) — scene-grouped layout. P2_beta 와 retrieval 동일, 렌더링만 상이.
        // H: LLM 이 scene 경계를 더 명확히 인지 → Binary/Missing 추가 개선 여부 측정.
        memory = buildP2MemoryBlock(ctx, 'beta', 'scene-grouped');
        break;
      default:
        throw new Error(`Unknown prompt variant: ${variant as string}`);
    }
    return assemble(SYSTEM_MESSAGE, memory, ctx.question.question);
  },
};

// 내부 유틸 export (단위 테스트용)
export const _internals = {
  SYSTEM_MESSAGE,
  estimateTokens,
  serializeSession,
  packSessionsVerbatim,
  buildP0MemoryBlock,
  buildP1MemoryBlock,
  buildP2MemoryBlock,
};
