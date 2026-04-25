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

// 2026-04-24 · Domain dict 확장. 6 → 12 domain · ~100 → ~500 keywords.
//   배경: 10k LongMemEval 에서 52% "general" fallback 쏠림 → domain 축의
//   signal 약함 → spatial paradigm 의 1차원이 이미 부실. 기존 카테고리 확장 +
//   새 카테고리 (finance · food · shopping · home · relationships · entertainment)
//   추가. query 와 shard 동일 classifier 사용 → boost 의 circular dependency 해소.
const DOMAIN_KEYWORDS: Record<string, string[]> = {
  tech: [
    'code', 'coding', 'programming', 'program', 'python', 'javascript', 'typescript', 'java', 'ruby',
    'rust', 'golang', 'api', 'rest', 'graphql', 'database', 'sql', 'mongodb', 'postgres', 'mysql',
    'redis', 'bug', 'deploy', 'deployment', 'server', 'backend', 'frontend', 'git', 'github',
    'algorithm', 'framework', 'compile', 'debug', 'docker', 'kubernetes', 'linux', 'aws', 'cloud',
    'devops', 'terraform', 'npm', 'pip',
    '코드', '코딩', '서버', '배포', '디버그', '디버깅', '프로그래밍', '개발',
  ],
  health: [
    'exercise', 'workout', 'diet', 'sleep', 'health', 'doctor', 'medicine', 'medication',
    'yoga', 'meditation', 'gym', 'weight', 'running', 'marathon', 'jogging', 'cardio', 'strength',
    'nutrition', 'protein', 'calorie', 'fitness', 'hospital', 'clinic', 'therapist', 'therapy',
    'anxiety', 'depression', 'injury', 'surgery', 'pain', 'headache', 'cancer', 'diabetes',
    'cholesterol', 'allergy', 'cold', 'flu', 'vitamin', 'supplement', 'dentist', 'vision',
    '운동', '건강', '식단', '수면', '병원', '약', '의사', '치과', '요가', '명상', '통증',
  ],
  travel: [
    'travel', 'flight', 'airline', 'hotel', 'airbnb', 'restaurant', 'country', 'trip', 'vacation',
    'holiday', 'airport', 'tourist', 'tourism', 'beach', 'mountain', 'cruise', 'itinerary',
    'passport', 'visa', 'luggage', 'destination', 'sightseeing', 'tour', 'booking', 'reservation',
    'departure', 'arrival', 'ticket', 'boarding', 'customs', 'lodging', 'hostel', 'resort',
    '여행', '비행', '호텔', '관광', '여권', '숙소', '여정', '공항',
  ],
  learning: [
    'study', 'learn', 'learning', 'course', 'book', 'reading', 'language', 'practice', 'exam',
    'university', 'college', 'school', 'lecture', 'tutorial', 'textbook', 'research', 'paper',
    'thesis', 'degree', 'professor', 'teacher', 'student', 'homework', 'assignment', 'quiz',
    'class', 'semester', 'major', 'minor', 'grade', 'gpa', 'scholarship', 'bootcamp',
    'certification', 'certificate', 'coursera', 'udemy',
    '공부', '학습', '시험', '강의', '독서', '학교', '대학교', '과제', '논문', '자격증',
  ],
  work: [
    'meeting', 'project', 'deadline', 'team', 'manager', 'presentation', 'report', 'budget',
    'salary', 'office', 'client', 'colleague', 'coworker', 'boss', 'supervisor', 'employee',
    'employer', 'job', 'interview', 'resume', 'promotion', 'bonus', 'raise', 'layoff', 'hire',
    'hiring', 'onboarding', 'quarterly', 'kpi', 'okr', 'stakeholder', 'conference', 'workshop',
    'standup', 'sprint', 'retrospective',
    '회의', '프로젝트', '업무', '마감', '보고', '상사', '팀장', '동료', '월급', '연봉',
    '이직', '승진', '면접', '출근', '재택',
  ],
  personal: [
    'family', 'friend', 'birthday', 'anniversary', 'hobby', 'music', 'playlist', 'instrument',
    'guitar', 'piano', 'singing', 'pet', 'dog', 'cat', 'rabbit', 'bird', 'fish', 'aquarium',
    'parent', 'mother', 'father', 'mom', 'dad', 'sibling', 'brother', 'sister', 'cousin',
    'grandparent', 'children', 'kid', 'toddler', 'baby', 'pregnancy',
    '가족', '친구', '생일', '취미', '음악', '연주', '강아지', '고양이', '반려동물', '부모',
    '아이', '자녀',
  ],
  finance: [
    'money', 'bank', 'banking', 'account', 'checking', 'savings', 'loan', 'mortgage', 'rent',
    'lease', 'invest', 'investment', 'stock', 'bond', 'crypto', 'bitcoin', 'ethereum', 'portfolio',
    '401k', 'ira', 'retirement', 'insurance', 'tax', 'irs', 'accountant', 'cpa', 'debt',
    'credit', 'debit', 'cash', 'budget', 'expense', 'income', 'paycheck', 'interest rate',
    'refinance', 'dividend', 'wallet',
    '돈', '은행', '대출', '월세', '전세', '투자', '주식', '보험', '세금', '카드', '연금',
  ],
  food: [
    'food', 'meal', 'breakfast', 'lunch', 'dinner', 'snack', 'cook', 'cooking', 'recipe',
    'ingredient', 'chef', 'kitchen', 'grocery', 'supermarket', 'bakery', 'cafe', 'coffee',
    'tea', 'espresso', 'latte', 'pizza', 'pasta', 'noodle', 'rice', 'bread', 'sandwich',
    'burger', 'salad', 'soup', 'fruit', 'vegetable', 'meat', 'chicken', 'beef', 'pork',
    'seafood', 'sushi', 'ramen', 'wine', 'beer', 'cocktail', 'dessert', 'cake', 'chocolate',
    'vegan', 'vegetarian',
    '음식', '요리', '식사', '아침', '점심', '저녁', '커피', '차', '레시피', '재료', '식당',
    '배달', '한식', '일식', '중식',
  ],
  shopping: [
    'shop', 'shopping', 'store', 'mall', 'market', 'buy', 'bought', 'purchase', 'order',
    'amazon', 'ebay', 'delivery', 'shipping', 'return', 'refund', 'discount', 'sale', 'coupon',
    'promo', 'deal', 'price', 'cart', 'checkout', 'review', 'rating', 'brand', 'product',
    'warranty', 'receipt', 'black friday', 'clothing', 'apparel', 'shoes', 'sneaker', 'jacket',
    'gadget', 'appliance', 'accessory',
    '쇼핑', '주문', '배송', '할인', '쿠폰', '리뷰', '가격', '반품', '환불', '장바구니',
  ],
  home: [
    'home', 'house', 'apartment', 'studio', 'room', 'bedroom', 'bathroom', 'living room',
    'garage', 'garden', 'yard', 'lawn', 'backyard', 'furniture', 'couch', 'sofa', 'bed',
    'mattress', 'chair', 'table', 'desk', 'lamp', 'curtain', 'rug', 'cleaning', 'laundry',
    'vacuum', 'dishwasher', 'washer', 'dryer', 'repair', 'renovation', 'remodel', 'plumber',
    'electrician', 'landlord', 'tenant', 'utility', 'heating', 'cooling', 'hvac', 'wifi',
    'internet', 'router',
    '집', '아파트', '원룸', '가구', '청소', '빨래', '세탁', '수리', '리모델링', '관리비',
  ],
  entertainment: [
    'movie', 'film', 'cinema', 'theater', 'netflix', 'disney', 'hbo', 'hulu', 'spotify',
    'apple music', 'youtube', 'tiktok', 'instagram', 'twitter', 'facebook', 'reddit',
    'gaming', 'console', 'playstation', 'xbox', 'nintendo', 'switch', 'steam', 'pokemon',
    'minecraft', 'roblox', 'fortnite', 'puzzle', 'show', 'series', 'episode', 'season',
    'concert', 'festival', 'podcast', 'audiobook', 'novel', 'comic', 'manga', 'anime',
    '영화', '드라마', '게임', '방송', '유튜브', '콘서트', '공연', '웹툰', '만화', '소설',
  ],
  relationships: [
    'partner', 'girlfriend', 'boyfriend', 'husband', 'wife', 'spouse', 'fiance', 'fiancee',
    'crush', 'ex-boyfriend', 'ex-girlfriend', 'tinder', 'bumble', 'hinge', 'couple',
    'romantic', 'breakup', 'reconcile', 'argument', 'reconciliation', 'love', 'affection',
    'counseling', 'couples therapy', 'valentine', 'engagement', 'wedding', 'marriage',
    'honeymoon', 'dating', 'date',
    '연애', '남친', '여친', '남편', '아내', '약혼', '결혼', '이별', '헤어짐', '소개팅',
  ],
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

/**
 * 텍스트 → top-K domain 분포 (keyword score 순위).
 *   2026-04-24 · multi-domain soft boost 실험용. single-winner inferDomain 의
 *   brittle 한 hard-filter 를 soft 로 대체.
 *   반환: [{domain, score}] · score desc · 모든 non-zero 반환 (caller 가 top-K 선택).
 */
export function inferDomainDistribution(text: string): Array<{ domain: string; score: number }> {
  const lower = text.toLowerCase();
  const results: Array<{ domain: string; score: number }> = [];
  for (const [domain, kws] of Object.entries(DOMAIN_KEYWORDS)) {
    const score = kws.filter((kw) => lower.includes(kw)).length;
    if (score > 0) results.push({ domain, score });
  }
  results.sort((a, b) => b.score - a.score);
  return results;
}

/**
 * 2026-04-24 variant A · 텍스트 → entity (district) keyword set.
 *   각 개별 keyword 를 district (entity 단위) 로 취급. DOMAIN_KEYWORDS 의
 *   entry 를 flatten 해서 text 에 나타나는 keyword 들을 Set 으로 반환.
 *   Query ∩ shard keyword 교집합이 entity-level 유사도 signal.
 *
 *   user 원래 설계: district = entity (인물·시간·특정단어), domain = district
 *   묶음. DOMAIN_KEYWORDS 의 각 entry 를 district 로 보면 ~500 entity.
 */
export function extractEntityKeywords(text: string): Set<string> {
  const lower = text.toLowerCase();
  const found = new Set<string>();
  for (const kws of Object.values(DOMAIN_KEYWORDS)) {
    for (const kw of kws) {
      if (lower.includes(kw)) found.add(kw);
    }
  }
  return found;
}

// ── Slot 분류 (2026-04-25 · §4.0c 변종 B) ─────────────────────────
//
// 각 entity keyword 가 어느 slot 에 속하는지 분류.
// slot 5종 — place, time, activity, object, person.
//
// 분류 전략 (간단한 keyword set + suffix 휴리스틱):
//   place    : 위치·장소 명사 (airport, hotel, beach, gym, hospital, ...)
//   time     : 시간 표현 (yesterday, weekend, morning, vacation, ...)
//   activity : 동작·동사 (running, cooking, meeting, debug, deploy, ...)
//   object   : 사물·물건 (passport, sushi, guitar, laptop, ...)
//   person   : 사람·역할 (doctor, mother, friend, manager, ...)
//
// 이는 §4.0c 의 "domain 의 지구단위계획 (slot inventory)" 비전 구현 시작점.
// 미분류 키워드는 default 'object' (대부분의 일상 명사가 object 카테고리).

export type Slot = 'place' | 'time' | 'activity' | 'object' | 'person';

/** 명시적 slot 매핑 — 위 5종에 속하는 keyword 들을 명단으로 등록. */
const SLOT_KEYWORDS: Record<Slot, Set<string>> = {
  place: new Set([
    'airport', 'hotel', 'airbnb', 'beach', 'mountain', 'restaurant', 'cafe',
    'bakery', 'supermarket', 'mall', 'store', 'market', 'hospital', 'clinic',
    'gym', 'office', 'school', 'university', 'college', 'home', 'house',
    'apartment', 'studio', 'kitchen', 'bedroom', 'bathroom', 'garage', 'garden',
    'yard', 'theater', 'cinema', 'cruise', 'resort', 'hostel', 'lodging',
    'bank', 'pharmacy', 'urgent care', 'destination',
    '집', '아파트', '학교', '대학교', '병원', '식당', '카페', '공항', '호텔',
    '시장', '마트', '약국',
  ]),
  time: new Set([
    'yesterday', 'tomorrow', 'today', 'tonight', 'morning', 'afternoon',
    'evening', 'night', 'weekend', 'weekday', 'week', 'month', 'year',
    'quarter', 'semester', 'season', 'spring', 'summer', 'fall', 'autumn',
    'winter', 'birthday', 'anniversary', 'holiday', 'vacation', 'deadline',
    'breakfast', 'lunch', 'dinner', 'snack', 'departure', 'arrival',
    '아침', '점심', '저녁', '주말', '생일', '연휴', '마감',
  ]),
  activity: new Set([
    'running', 'jogging', 'cycling', 'swimming', 'hiking', 'cooking', 'baking',
    'shopping', 'reading', 'studying', 'meeting', 'presentation', 'workout',
    'exercise', 'training', 'practice', 'meditation', 'yoga', 'gaming',
    'singing', 'dancing', 'travel', 'tour', 'sightseeing', 'booking',
    'reservation', 'interview', 'onboarding', 'hiring', 'deploy', 'deployment',
    'debug', 'debugging', 'coding', 'programming', 'cleaning', 'laundry',
    'repair', 'renovation', 'remodel', 'breakup', 'reconciliation',
    'engagement', 'wedding', 'dating', 'date',
    '운동', '요리', '공부', '회의', '쇼핑', '여행', '독서', '연주',
    '청소', '빨래', '수리', '리모델링', '면접', '출근', '재택',
  ]),
  person: new Set([
    'mother', 'father', 'mom', 'dad', 'parent', 'sibling', 'brother', 'sister',
    'cousin', 'grandparent', 'children', 'kid', 'toddler', 'baby', 'family',
    'friend', 'partner', 'girlfriend', 'boyfriend', 'husband', 'wife', 'spouse',
    'fiance', 'fiancee', 'crush', 'doctor', 'therapist', 'dentist', 'manager',
    'colleague', 'coworker', 'boss', 'supervisor', 'employee', 'employer',
    'client', 'professor', 'teacher', 'student', 'pharmacist', 'plumber',
    'electrician', 'landlord', 'tenant', 'tourist', 'chef', 'accountant', 'cpa',
    '엄마', '아빠', '부모', '가족', '친구', '동료', '상사', '의사', '치과',
    '남친', '여친', '남편', '아내',
  ]),
  object: new Set(),  // default fallback — 위 4종에 안 들면 object
};

/**
 * 한 keyword 의 slot 분류. 우선순위: place > time > activity > person > object (default).
 * 명시적 매핑이 없으면 'object'.
 *
 * 휴리스틱: -ing 으로 끝나면 activity 로 간주 (running, cooking 등) — explicit set 이 우선.
 */
export function classifyKeywordToSlot(keyword: string): Slot {
  const k = keyword.toLowerCase();
  if (SLOT_KEYWORDS.place.has(k)) return 'place';
  if (SLOT_KEYWORDS.time.has(k)) return 'time';
  if (SLOT_KEYWORDS.activity.has(k)) return 'activity';
  if (SLOT_KEYWORDS.person.has(k)) return 'person';
  // suffix 휴리스틱 — explicit set miss 인 경우만
  if (k.endsWith('ing') && k.length >= 5) return 'activity';
  if (k.endsWith('ist') || k.endsWith('er') || k.endsWith('or')) {
    // 'doctor', 'manager' 류는 위에서 잡혔어야 하지만 fallback 으로 person 추정
    // ('paper', 'water' 같은 false positive 위험 → 길이 4 이상 + 명시적 set miss 한정)
    if (k.length >= 5) return 'person';
  }
  return 'object';
}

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
      // 2026-04-24 · 도메인 전환 split 조건 강화. 이전: 2+ 문장 + 도메인 다름 →
      //   확장 dict 에선 inferDomain 이 더 민감해서 over-split 발생 (10k 에서
      //   11407 → 14536 nodes 관측). 최소 길이 MIN_CHUNK_CHARS 도달 & 3+ 문장
      //   일 때만 split → chunk 수 안정화.
      (i + 1 < sentences.length &&
        currentSentences.length >= 3 &&
        currentSentences.join(' ').length >= MIN_CHUNK_CHARS &&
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
