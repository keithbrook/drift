/**
 * Anthropic API Generator — fetch 기반 호출 (SDK 없이 무의존).
 *
 * 모델:
 *   - claude-haiku-4-5-20251001 (primary generator, (다) 실험 기준)
 *   - claude-sonnet-4-6         (judge grader)
 *
 * 환경변수 ANTHROPIC_API_KEY 필수.
 */

import type { Generator, GeneratorRequest, GeneratorResponse } from './types.js';

// ─────────────────────────────────────────────────
// 가격표 (2026-04 기준 추정, 실제값 다르면 calibrate)
// ─────────────────────────────────────────────────

interface Pricing {
  inputPer1M: number;   // USD
  outputPer1M: number;  // USD
}

const PRICING: Record<string, Pricing> = {
  'claude-haiku-4-5-20251001': { inputPer1M: 1.0,  outputPer1M: 5.0  },
  'claude-haiku-4-5':          { inputPer1M: 1.0,  outputPer1M: 5.0  },
  'claude-sonnet-4-6':         { inputPer1M: 3.0,  outputPer1M: 15.0 },
  'claude-opus-4-6':           { inputPer1M: 15.0, outputPer1M: 75.0 },
};

function estimateCost(model: string, inputTokens: number, outputTokens: number): number {
  const p = PRICING[model] ?? PRICING['claude-haiku-4-5-20251001'];
  return (inputTokens / 1_000_000) * p.inputPer1M + (outputTokens / 1_000_000) * p.outputPer1M;
}

// ─────────────────────────────────────────────────
// Anthropic Messages API 호출
// ─────────────────────────────────────────────────

interface AnthropicMessagesResponse {
  id: string;
  type: 'message';
  role: 'assistant';
  content: Array<{ type: 'text'; text: string }>;
  model: string;
  stop_reason: string;
  usage: {
    input_tokens: number;
    output_tokens: number;
  };
}

export function createAnthropicGenerator(defaultModel = 'claude-haiku-4-5-20251001'): Generator {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY 환경변수 미설정 — generator 호출 전 export 필요.');
  }

  return {
    model: defaultModel,
    async generate(req: GeneratorRequest): Promise<GeneratorResponse> {
      const model = req.model ?? defaultModel;
      const body = {
        model,
        max_tokens: req.maxTokens ?? 512,
        temperature: req.temperature ?? 0,
        system: req.system,
        messages: [{ role: 'user', content: req.user }],
      };
      const t0 = Date.now();
      const resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      if (!resp.ok) {
        const errTxt = await resp.text().catch(() => '');
        throw new Error(`Anthropic API ${resp.status}: ${errTxt.slice(0, 300)}`);
      }
      const data = (await resp.json()) as AnthropicMessagesResponse;
      const text = data.content?.[0]?.text ?? '';
      const inputTokens = data.usage?.input_tokens ?? 0;
      const outputTokens = data.usage?.output_tokens ?? 0;
      return {
        text,
        inputTokens,
        outputTokens,
        costUsd: estimateCost(model, inputTokens, outputTokens),
        elapsedMs: Date.now() - t0,
      };
    },
  };
}

// ─────────────────────────────────────────────────
// 로컬 dry-run용 mock — API 키 없이 파이프라인 smoke test
// ─────────────────────────────────────────────────

export function createMockGenerator(stub = '(mock) I don\'t know'): Generator {
  return {
    model: 'mock',
    async generate(_req: GeneratorRequest): Promise<GeneratorResponse> {
      return {
        text: stub,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        elapsedMs: 0,
      };
    },
  };
}

export const _internals = { PRICING, estimateCost };
