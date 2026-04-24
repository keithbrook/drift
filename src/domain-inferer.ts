/**
 * DomainInferer — LLM 기반 공간 맥락 추론 (Phase III · Plan D).
 *
 * 책임:
 *   text → SpatialContext ({ city, district, character })
 *     · city      — broad 시 (1-2 단어). 공간 영역 지정.
 *     · district  — 구 (2-3 단어). 같은 시 안의 결.
 *     · character — 한 문장 symbolic digest. DistrictUnit.character 로 저장, citation 노출.
 *
 *   예:
 *     · "치앙마이 자전거 대여"
 *       → { city: "transportation", district: "bike rental", character: "치앙마이 여행 중 자전거 대여·반납 계획" }
 *     · "marathon training mileage"
 *       → { city: "health fitness", district: "running training", character: "마라톤 대비 주간 마일리지 조절" }
 *     · "Python async debug"
 *       → { city: "software", district: "python async", character: "파이썬 비동기 디버깅 패턴 메모" }
 *
 *   Scene 은 LLM 이 이름 짓지 않음 — edge + 자기장 계산 결과 (Plan E).
 *
 * 비용: Haiku 4.5 · input ~80 tok · output ~30 tok ≈ \$0.0002 per shard.
 *       캐시 hit 무료. 60Q (≈ 100 shards) · 첫 실행 ~\$0.02.
 *
 * Fallback chain (실패 시 비용 0):
 *   1. ANTHROPIC_API_KEY 없음 → keyword + general district + 빈 character
 *   2. API 호출 실패 → 위와 동일
 *   3. 응답 비정상 (JSON parse 실패 등) → 위와 동일
 *
 * 캐시: 파일 단일 — DOSI_DATA_DIR/domain-name-cache.json
 *       key = text hash (djb2 32-char hash)
 *       value = SpatialContext (v2) · 기존 v1 문자열 값은 lazy migration.
 */

import { inferDomain as keywordInferDomain } from './chunker.js';

export interface SpatialContext {
  /** 시 — broad 범주, 1-2 단어. 공간 영역 결정. */
  city: string;
  /** 구 — detailed subtopic, 2-3 단어. 같은 city 내 세부 갈래. */
  district: string;
  /** character — 한 문장 symbolic digest. DistrictUnit.character 에 주입. */
  character: string;
}

const SYSTEM_PROMPT = `You annotate text snippets for a spatial memory system (DOSI).
The system uses a hierarchy: 시(city·broad) → 구(district·detailed) → scene(computed elsewhere).

Given a user's text snippet, output a JSON object with exactly these three fields:
  { "city": "...", "district": "...", "character": "..." }

Field rules:
- city: BROAD topical bucket. Lowercase English. 1-2 words. Aim for 5-10 distinct cities across a large corpus.
  Examples: "transportation", "health fitness", "software", "work", "community service", "gardening", "housing", "food", "finance", "travel", "education", "entertainment", "relationships", "household"
- district: DETAILED subtopic inside that city. Lowercase English. 2-3 words.
  Examples: "bike maintenance" (city=transportation), "marathon training" (city=health fitness), "python async" (city=software), "team meeting" (city=work)
- character: ONE sentence (10-25 words). Summarize what this snippet IS about symbolically. Korean OR English is fine (match the source). No markdown, no quotes around the value.
  Example character values:
    · "자전거 체인 청소 주기와 윤활유 선택에 대한 메모"
    · "Weekly marathon mileage adjustment when knees feel overused"
    · "API 게이트웨이에서 async worker 로 작업을 넘기는 패턴"

Output rules:
1. Output ONLY the JSON object. No prose, no code fences, no explanation before/after.
2. All three fields are REQUIRED. Never omit.
3. city must be broad. If you would say "cycling tourism", that's actually district — city is "transportation".
4. district should differ across snippets even within the same city — that's how space subdivides.
5. If the snippet is too short or vague, use city="general", district="misc", character="단편 메모 — 맥락 부족".`;

interface NameCacheV1 {
  version: 1;
  entries: Record<string, string>;
}
interface NameCacheV2 {
  version: 2;
  entries: Record<string, SpatialContext>;
}

let _cacheLoaded = false;
let _cache: NameCacheV2 = { version: 2, entries: {} };
let _cachePath = '';
let _warnedNoKey = false;

function cachePath(): string {
  if (_cachePath) return _cachePath;
  const dataDir = process.env.DOSI_DATA_DIR ?? `${process.env.HOME ?? '/tmp'}/.dosi`;
  _cachePath = process.env.DOSI_DOMAIN_CACHE_PATH ?? `${dataDir}/domain-name-cache.json`;
  return _cachePath;
}

/** 간단한 djb2 hash → 16진수 문자열. SHA1 의존성 회피. */
function quickHash(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) {
    h = ((h << 5) + h + text.charCodeAt(i)) & 0xffffffff;
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

async function loadCacheIfNeeded(): Promise<void> {
  if (_cacheLoaded) return;
  _cacheLoaded = true;
  try {
    const fs = await import('node:fs');
    const path = cachePath();
    if (!fs.existsSync(path)) return;
    const raw = fs.readFileSync(path, 'utf-8');
    const parsed = JSON.parse(raw) as NameCacheV1 | NameCacheV2;
    if (parsed.version === 2 && parsed.entries) {
      _cache = parsed;
    } else if (parsed.version === 1 && parsed.entries) {
      // lazy migration: v1 (string) → v2 (SpatialContext). district/character 는 비워둠.
      const migrated: NameCacheV2 = { version: 2, entries: {} };
      for (const [k, v] of Object.entries(parsed.entries)) {
        if (typeof v === 'string' && v) {
          migrated.entries[k] = { city: v, district: 'general', character: '' };
        }
      }
      _cache = migrated;
      void persistCache();
    }
  } catch {
    // 캐시 손상 → 빈 캐시
  }
}

async function persistCache(): Promise<void> {
  try {
    const fs = await import('node:fs');
    const pathMod = await import('node:path');
    const path = cachePath();
    fs.mkdirSync(pathMod.dirname(path), { recursive: true });
    fs.writeFileSync(path, JSON.stringify(_cache), 'utf-8');
  } catch {
    // persist 실패해도 in-memory 캐시는 유지
  }
}

/** 문자열 정규화 (lowercase · 공백 trim · 따옴표 제거). */
function normalizeField(s: unknown, maxLen: number): string {
  if (typeof s !== 'string') return '';
  return s
    .replace(/^["'`]|["'`]$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/** LLM 응답 JSON 파싱 + 정규화. 실패 시 null. */
function parseSpatialContext(raw: string): SpatialContext | null {
  if (!raw) return null;
  // JSON 블록 추출 (```json 가드 · 앞뒤 prose 허용)
  const cleaned = raw.replace(/```(?:json)?/gi, '').trim();
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const obj = JSON.parse(m[0]) as Partial<SpatialContext>;
    const city = normalizeField(obj.city, 40).toLowerCase();
    const district = normalizeField(obj.district, 40).toLowerCase();
    const character = normalizeField(obj.character, 200);
    if (!city) return null;
    return {
      city,
      district: district || 'general',
      character,
    };
  } catch {
    return null;
  }
}

/** Anthropic API 직접 호출 (fetch · SDK 무의존). */
async function callAnthropic(text: string): Promise<SpatialContext | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    if (!_warnedNoKey) {
      console.error('[dosi-domain] ANTHROPIC_API_KEY 없음 — keyword fallback 으로 강등.');
      _warnedNoKey = true;
    }
    return null;
  }
  const model = process.env.DOSI_DOMAIN_MODEL ?? 'claude-haiku-4-5-20251001';
  const body = {
    model,
    max_tokens: 200,
    temperature: 0,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: text.slice(0, 1000) }],
  };
  try {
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
      console.error(`[dosi-domain] Anthropic API ${resp.status} — fallback.`);
      return null;
    }
    const data = (await resp.json()) as {
      content?: Array<{ type: string; text: string }>;
    };
    const out = (data.content?.find((c) => c.type === 'text')?.text ?? '').trim();
    return parseSpatialContext(out);
  } catch (e) {
    console.error(`[dosi-domain] fetch 실패: ${(e as Error).message} — fallback.`);
    return null;
  }
}

/** fallback: keyword inferDomain 으로 city 만 채우고 district/character 비움. */
function keywordFallback(text: string): SpatialContext {
  return {
    city: keywordInferDomain(text),
    district: 'general',
    character: '',
  };
}

/**
 * 텍스트 → SpatialContext (캐시 + LLM + fallback).
 * 캐시 hit 시 즉시 반환. miss 시 LLM 호출.
 *
 * 호출 모드 (env DOSI_DOMAIN_INFERENCE):
 *   · 'keyword' (default) — keyword city 만, district/character 비움. LLM 호출 안 함.
 *   · 'llm' / 'hybrid'    — LLM 우선, 실패 시 keyword fallback
 */
export async function inferSpatialContext(text: string): Promise<SpatialContext> {
  const mode = process.env.DOSI_DOMAIN_INFERENCE ?? 'keyword';
  if (mode === 'keyword') return keywordFallback(text);

  await loadCacheIfNeeded();
  const key = quickHash(text);
  const cached = _cache.entries[key];
  if (cached && cached.city) return cached;

  const llm = await callAnthropic(text);
  if (llm) {
    _cache.entries[key] = llm;
    void persistCache();
    return llm;
  }
  return keywordFallback(text);
}

/**
 * Backward-compat thin wrapper — 이전 호출부가 city 만 원할 때.
 * 내부적으로는 inferSpatialContext 를 호출해 캐시 공유.
 */
export async function inferDomainName(text: string): Promise<string> {
  const ctx = await inferSpatialContext(text);
  return ctx.city;
}

/**
 * 캐시 전용 조회 — LLM 호출 없이 hash hit 만 반환.
 *
 * Plan D post-ingest replacement pass 에서 사용:
 *   bulk 인제스트 중 이미 inferSpatialContext 가 호출되어 캐시에 저장됐으므로,
 *   재배치 단계에선 LLM 재호출 없이 캐시만으로 SpatialContext 회수.
 *
 * Cache miss 면 null 반환 → 호출자가 fallback 결정 (keyword 경로 등).
 */
export async function peekSpatialContext(text: string): Promise<SpatialContext | null> {
  await loadCacheIfNeeded();
  const key = quickHash(text);
  const cached = _cache.entries[key];
  return cached && cached.city ? cached : null;
}

/** 디버깅 / health check 용 — 현재 캐시 상태 snapshot. */
export function getDomainNameCacheSnapshot(): { size: number; mode: string; schemaVersion: 2 } {
  return {
    size: Object.keys(_cache.entries).length,
    mode: process.env.DOSI_DOMAIN_INFERENCE ?? 'keyword',
    schemaVersion: 2,
  };
}
