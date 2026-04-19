/**
 * Chunker — 텍스트를 의미 단위 "먼지(dust)"로 분해.
 *
 * 입력: 긴 텍스트 (대화 세션, 문서 등)
 * 출력: 의미 단위 청크 배열 (1~3문장, 의미 전환점에서 분리)
 *
 * 전략:
 *   1. 문장 분리 (한국어 + 영문 지원)
 *   2. 슬라이딩 윈도우로 의미 전환점 감지 (embedding 유사도 급락)
 *   3. 전환점 기준 청킹
 *   4. 각 청크에 도메인 태깅
 */

import { embed, cosineSimilarity } from './embedding.js';

// ── 설정 ────────────────────────────────────────

/** 청크 최소 길이 (문자 수) — 이하는 이전 청크에 병합. */
const MIN_CHUNK_CHARS = 40;
/** 청크 최대 문장 수 — 이 이상이면 강제 분리. */
const MAX_SENTENCES_PER_CHUNK = 5;
/** 의미 전환 감지 임계값 — 연속 문장 간 유사도가 이 미만이면 전환점. */
const SIMILARITY_THRESHOLD = 0.5;

// ── 도메인 추론 규칙 ────────────────────────────

const DOMAIN_KEYWORDS: Record<string, string[]> = {
  tech: ['code', 'programming', 'python', 'javascript', 'api', 'database', 'bug', 'deploy', 'server', 'git', 'algorithm', 'framework', 'compile', 'debug', 'docker', 'linux', '코드', '서버', '배포', '디버그', '프로그래밍'],
  health: ['exercise', 'diet', 'sleep', 'health', 'doctor', 'medicine', 'yoga', 'meditation', 'workout', 'gym', 'weight', 'running', 'marathon', '운동', '건강', '식단', '수면', '병원', '자전거'],
  travel: ['travel', 'flight', 'hotel', 'restaurant', 'city', 'country', 'trip', 'vacation', 'airport', 'tourist', 'beach', '여행', '비행', '호텔', '관광'],
  learning: ['study', 'learn', 'course', 'book', 'reading', 'language', 'practice', 'exam', 'university', 'lecture', '공부', '학습', '시험', '강의', '독서'],
  work: ['meeting', 'project', 'deadline', 'team', 'manager', 'presentation', 'report', 'budget', 'salary', 'office', 'client', '회의', '프로젝트', '업무', '마감', '보고'],
  personal: ['family', 'friend', 'birthday', 'hobby', 'music', 'movie', 'game', 'pet', 'dog', 'cat', 'wedding', '가족', '친구', '생일', '취미', '음악'],
};

// ── 타입 ────────────────────────────────────────

export interface Chunk {
  /** 청크 텍스트. */
  text: string;
  /** 추론된 도메인. */
  domain: string;
  /** 원본 내 순서 (0-indexed). */
  index: number;
  /** 원본 내 시작 문장 번호. */
  sentenceStart: number;
  /** 원본 내 끝 문장 번호 (exclusive). */
  sentenceEnd: number;
}

// ── 문장 분리 ───────────────────────────────────

/**
 * 한국어 + 영문 문장 분리.
 * 마침표, 물음표, 느낌표 + 줄바꿈 기반.
 * [role] 태그도 문장 경계로 처리 (대화 턴 구분).
 */
export function splitSentences(text: string): string[] {
  // 대화 턴 경계 ([user], [assistant] 등)에서 분리
  const lines = text.split(/\n+/).filter((l) => l.trim().length > 0);
  const sentences: string[] = [];

  for (const line of lines) {
    // [role] 태그가 있으면 그 자체로 문장 경계
    const roleSplit = line.split(/(?=\[(user|assistant|system)\]\s*)/i);
    for (const part of roleSplit) {
      const trimmed = part.trim();
      if (trimmed.length === 0) continue;

      // 문장 종결 부호 기반 분리 (한국어: 다/요/죠/니 + 마침표 패턴)
      const sentParts = trimmed.split(/(?<=[.!?。！？])\s+/);
      for (const s of sentParts) {
        if (s.trim().length > 0) sentences.push(s.trim());
      }
    }
  }

  return sentences;
}

// ── 도메인 추론 ─────────────────────────────────

/** 텍스트에서 도메인 추론 — 키워드 매칭 기반. */
export function inferDomain(text: string): string {
  const lower = text.toLowerCase();
  let bestDomain = 'general';
  let bestScore = 0;
  for (const [domain, kws] of Object.entries(DOMAIN_KEYWORDS)) {
    const score = kws.filter((kw) => lower.includes(kw)).length;
    if (score > bestScore) {
      bestScore = score;
      bestDomain = domain;
    }
  }
  return bestDomain;
}

// ── 청킹 (동기 — embedding 없이) ───────────────

/**
 * 동기 청킹 — embedding 없이 문장 수 + 도메인 전환 기반.
 * 빠르지만 정밀도 낮음. 인제스트 시 fallback용.
 */
export function chunkSync(text: string): Chunk[] {
  const sentences = splitSentences(text);
  if (sentences.length === 0) return [];

  const chunks: Chunk[] = [];
  let currentSentences: string[] = [];
  let chunkStart = 0;

  for (let i = 0; i < sentences.length; i++) {
    currentSentences.push(sentences[i]);

    const shouldSplit =
      currentSentences.length >= MAX_SENTENCES_PER_CHUNK ||
      // 도메인 전환 감지 (다음 문장의 도메인이 다르면)
      (i + 1 < sentences.length &&
        currentSentences.length >= 2 &&
        inferDomain(currentSentences.join(' ')) !== inferDomain(sentences[i + 1]));

    if (shouldSplit || i === sentences.length - 1) {
      const chunkText = currentSentences.join(' ');
      if (chunkText.length >= MIN_CHUNK_CHARS || chunks.length === 0) {
        chunks.push({
          text: chunkText,
          domain: inferDomain(chunkText),
          index: chunks.length,
          sentenceStart: chunkStart,
          sentenceEnd: i + 1,
        });
      } else if (chunks.length > 0) {
        // 너무 짧으면 이전 청크에 병합
        const prev = chunks[chunks.length - 1];
        prev.text += ' ' + chunkText;
        prev.sentenceEnd = i + 1;
        prev.domain = inferDomain(prev.text); // 병합 후 도메인 재추론
      }
      currentSentences = [];
      chunkStart = i + 1;
    }
  }

  return chunks;
}

// ── 청킹 (비동기 — embedding 기반 의미 전환 감지) ─

/**
 * 비동기 청킹 — embedding 유사도 기반 의미 전환점 감지.
 * 정밀하지만 느림. 주 인제스트 파이프라인용.
 *
 * 알고리즘:
 *   1. 문장 분리
 *   2. 각 문장 embedding
 *   3. 연속 문장 간 cosine similarity 계산
 *   4. similarity < threshold인 지점 = 전환점
 *   5. 전환점 기준으로 청크 생성
 *   6. 너무 긴 청크는 MAX_SENTENCES 기준 재분할
 */
export async function chunkWithEmbedding(text: string): Promise<Chunk[]> {
  const sentences = splitSentences(text);
  if (sentences.length === 0) return [];
  if (sentences.length <= 2) {
    // 2문장 이하면 그냥 하나의 청크
    const t = sentences.join(' ');
    return [{ text: t, domain: inferDomain(t), index: 0, sentenceStart: 0, sentenceEnd: sentences.length }];
  }

  // 각 문장 embedding
  const embeddings: Float32Array[] = [];
  for (const s of sentences) {
    embeddings.push(await embed(s));
  }

  // 연속 문장 간 유사도 계산 → 전환점 찾기
  const breakpoints: number[] = []; // 전환점 = 이 인덱스 "앞"에서 분리
  for (let i = 1; i < sentences.length; i++) {
    const sim = cosineSimilarity(embeddings[i - 1], embeddings[i]);
    if (sim < SIMILARITY_THRESHOLD) {
      breakpoints.push(i);
    }
  }

  // 전환점 기준 청크 생성
  const chunks: Chunk[] = [];
  let start = 0;
  const splitPoints = [...breakpoints, sentences.length];

  for (const end of splitPoints) {
    if (end <= start) continue;

    // MAX_SENTENCES 초과 시 강제 분할
    let subStart = start;
    while (subStart < end) {
      const subEnd = Math.min(subStart + MAX_SENTENCES_PER_CHUNK, end);
      const chunkSentences = sentences.slice(subStart, subEnd);
      const chunkText = chunkSentences.join(' ');

      if (chunkText.length >= MIN_CHUNK_CHARS || chunks.length === 0) {
        chunks.push({
          text: chunkText,
          domain: inferDomain(chunkText),
          index: chunks.length,
          sentenceStart: subStart,
          sentenceEnd: subEnd,
        });
      } else if (chunks.length > 0) {
        const prev = chunks[chunks.length - 1];
        prev.text += ' ' + chunkText;
        prev.sentenceEnd = subEnd;
        prev.domain = inferDomain(prev.text);
      }
      subStart = subEnd;
    }
    start = end;
  }

  return chunks;
}
