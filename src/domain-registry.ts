/**
 * DomainRegistry — AI 가 동적으로 생성·관리하는 시(domain) 등록부.
 *
 * 동기 (2026-04-19 · Stage 1 후속):
 *   기존 `inferDomain()` (chunker.ts) 는 6개 keyword bucket + general fallback.
 *   LongMemEval 60Q 에서 77.5% 가 'general' → 의도 (AI 생성 동적 domain) 와 어긋남.
 *
 *   진짜 의도:
 *     · domain 수 정해진 것 아님
 *     · 데이터 쌓이며 새 domain 생성
 *     · 비슷한 것끼리 모이고, 갈수록 split/merge
 *     · citation 에서 자연어 label 노출 가능 (예: "cycling tourism")
 *
 *   해결 = LLM 1-shot inference + embedding centroid 기반 nearest match.
 *   DomainInferer 가 LLM/캐시/fallback 책임. 이 파일은 registry 자체의 자료구조
 *   + 매칭/병합/분할 로직만.
 *
 * 책임:
 *   1. shard 의 (text, embedding) → domain id 배정 (assign)
 *   2. 매칭 안 되면 신규 domain 생성 (open)
 *   3. 주기적 consolidate (merge 비슷한 domain · split 너무 큰 domain)
 *   4. snapshot 으로 외부 디버깅 / persistence
 *
 * Persistence:
 *   storage 가 별도 파일로 저장. shard·node·scene 처럼 snapshot 가능.
 */

export interface DomainEntry {
  /** 안정 식별자. 'dom-' prefix + 짧은 hash. shard.domain 으로 저장. */
  id: string;
  /** 자연어 이름 — LLM 이 생성. citation 에 노출. 예: "cycling tourism" · "marathon training". */
  name: string;
  /** embedding centroid (이 domain 에 속한 shard 들의 평균 vector). nearest match 용. */
  centroid: Float32Array;
  /** centroid 누적 normalize 용 — 가산 평균 계산. */
  memberCount: number;
  /** 첫 생성 시점. */
  createdAt: number;
  /** 최근 shard 가 들어온 시점. */
  lastActiveAt: number;
  /** consolidate 시 split 후보 판정용 — 평균 시점에서 누적 거리 분산. */
  intraVariance?: number;

  // ── 공간 영역 (Plan D, 2026-04-19) ─────────────────────────
  /** 도메인 중심 좌표. 신규 생성 시 분산 할당 · 이후 shard 좌표 평균으로 점진 조정.
   *  placement.placeBySpatialContext 의 1 차 anchor. */
  spatialCenter: [number, number];
  /** 공간 좌표 Welford-style running sums (member count 와 동기). stdev 계산용. */
  spatialSumX: number;
  spatialSumY: number;
  spatialSumX2: number;
  spatialSumY2: number;
  /** attachSpatial 호출된 횟수 (좌표가 있는 shard 수). memberCount 와 같거나 작음. */
  spatialMemberCount: number;
}

export interface AssignmentResult {
  domainId: string;
  /** 새로 생성된 경우 true. */
  isNew: boolean;
  /** 매칭 시 cosine. 신규 시 -1. */
  similarity: number;
  /** 자연어 이름 (citation 노출 용). */
  name: string;
}

/** 코사인 유사도 — Float32Array 가산. */
function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0, na = 0, nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-8);
}

/** 두 vector 의 가산 평균 (member 가중). centroid 갱신 시 사용. */
function weightedMean(prev: Float32Array, prevN: number, next: Float32Array): Float32Array {
  const out = new Float32Array(prev.length);
  const N = prevN + 1;
  for (let i = 0; i < prev.length; i++) {
    out[i] = (prev[i] * prevN + next[i]) / N;
  }
  return out;
}

/** scalar clamp — [min, max] 범위로. */
function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export interface DomainRegistryOptions {
  /** 매칭 threshold — cosine 이 이 이상이어야 기존 domain 에 배정. default 0.55.
   *  너무 높으면 신규 domain 폭증, 너무 낮으면 모든 게 한 domain 으로 수렴. */
  admissionThreshold?: number;
  /** consolidate 시 두 domain 이 merge 될 cosine 임계값. default 0.85. */
  mergeThreshold?: number;
  /** consolidate 트리거 — 마지막 consolidate 이후 N 개 shard 도착 시 실행. default 50. */
  consolidateInterval?: number;
}

export class DomainRegistry {
  private domains = new Map<string, DomainEntry>();
  private nextNumericId = 1;
  private shardsSinceConsolidate = 0;
  private opts: Required<DomainRegistryOptions>;

  constructor(opts: DomainRegistryOptions = {}) {
    this.opts = {
      // BGE-large 기준 threshold (2026-04-19 주소체계 재정렬):
      //
      // admissionThreshold 0.78 — "새 domain 생성" 경계.
      //   BGE 에서 topical 유사 0.75+. 0.78 이상만 기존에 흡수, 미만은 신규.
      //
      // mergeThreshold 0.75 — "기존 domain 둘 합병" 경계.
      //   이전 0.88 은 너무 엄격 (24 domain 에서 car/bike/gardening 쌍 합병 안 됨).
      //   0.75 는 의미 가까운 것들 (car maintenance + vehicle maintenance + car detailing) 합병 유도.
      //   시 (broad) 층 목표: 5-10 개. 세부는 구 (DistrictUnit) 로 이관 (Step 2).
      //
      // consolidateInterval 20 — 더 자주 merge. 24 → 8-12 수렴 가속.
      admissionThreshold: opts.admissionThreshold ?? 0.78,
      mergeThreshold: opts.mergeThreshold ?? 0.75,
      consolidateInterval: opts.consolidateInterval ?? 20,
    };
  }

  /**
   * shard 의 embedding 을 받아 가장 가까운 domain 에 배정 또는 신규 생성.
   *
   * Matching 우선순위 (2026-04-19 수정):
   *   1. **LLM 이름 완전 일치** — suggestedName 과 동일 이름의 domain 이 있으면 그리로.
   *                               AI 가 같은 분류라고 판정한 강력한 신호.
   *   2. **Cosine ≥ admissionThreshold** — embedding 매우 유사 (0.78+).
   *      LLM 이 다른 이름을 줬어도 실질적으로 같은 의미면 merge.
   *   3. **신규 domain 생성** — 위 두 조건 모두 실패.
   *
   * @param embedding   — shard 의 query+content 의 embedding vector
   * @param suggestedName — LLM 이 제안한 자연어 이름 (옵션). 매칭 1차 신호 + 신규 시 이름.
   */
  assign(embedding: Float32Array, suggestedName?: string): AssignmentResult {
    const now = Date.now();
    const name = suggestedName?.trim() || '';

    // ── 1차: LLM 이름 완전 일치 매칭 (case-insensitive)
    if (name) {
      const normalized = name.toLowerCase();
      for (const d of this.domains.values()) {
        if (d.name.toLowerCase() === normalized) {
          // 같은 이름 → 기존 domain 에 흡수, centroid 갱신
          const sim = cosine(d.centroid, embedding);
          d.centroid = weightedMean(d.centroid, d.memberCount, embedding);
          d.memberCount += 1;
          d.lastActiveAt = now;
          this.maybeConsolidate();
          return { domainId: d.id, isNew: false, similarity: sim, name: d.name };
        }
      }
    }

    // ── 2차: embedding cosine 매칭 (threshold 이상일 때만)
    let bestId: string | null = null;
    let bestSim = -1;
    for (const [id, d] of this.domains) {
      const sim = cosine(d.centroid, embedding);
      if (sim > bestSim) {
        bestSim = sim;
        bestId = id;
      }
    }
    if (bestId && bestSim >= this.opts.admissionThreshold) {
      const d = this.domains.get(bestId)!;
      d.centroid = weightedMean(d.centroid, d.memberCount, embedding);
      d.memberCount += 1;
      d.lastActiveAt = now;
      this.maybeConsolidate();
      return { domainId: d.id, isNew: false, similarity: bestSim, name: d.name };
    }

    // ── 3차: 신규 domain 생성
    const id = `dom-${this.nextNumericId++}`;
    const entry: DomainEntry = {
      id,
      name: name || id,
      centroid: new Float32Array(embedding), // copy
      memberCount: 1,
      createdAt: now,
      lastActiveAt: now,
      // 공간 영역 — 기존 domain center 들로부터 가장 먼 위치 (Poisson-disk-ish).
      spatialCenter: this.allocateFreshCenter(),
      spatialSumX: 0,
      spatialSumY: 0,
      spatialSumX2: 0,
      spatialSumY2: 0,
      spatialMemberCount: 0,
    };
    this.domains.set(id, entry);
    this.maybeConsolidate();
    return { domainId: id, isNew: true, similarity: -1, name: entry.name };
  }

  /**
   * 신규 도메인의 `spatialCenter` 할당.
   * 전략: 캔버스 후보 격자 (5×5 = 25 포인트) 중 기존 센터들로부터
   *       min-distance 가 최대인 포인트 선택. 첫 도메인은 (0.5, 0.5).
   *
   * Plan D §3 참조 — 수학적으로 불가능한 "1/sqrt(N+1)" 공식 대신
   * 실측 기반 Poisson-disk 샘플링 근사. 격자 해상도 25 는 작은 규모
   * (N ≤ 25 도메인) 에 충분.
   */
  private allocateFreshCenter(): [number, number] {
    const existing = [...this.domains.values()].map((d) => d.spatialCenter);
    if (existing.length === 0) return [0.5, 0.5];

    const candidates: Array<[number, number]> = [];
    const N = 5; // 5×5 grid → 25 points
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < N; j++) {
        const x = 0.12 + (i / (N - 1)) * 0.76;   // [0.12, 0.88]
        const y = 0.12 + (j / (N - 1)) * 0.76;
        candidates.push([x, y]);
      }
    }

    let best: [number, number] = candidates[0];
    let bestMinDist = -1;
    for (const c of candidates) {
      let minDist = Infinity;
      for (const e of existing) {
        const dx = c[0] - e[0];
        const dy = c[1] - e[1];
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d < minDist) minDist = d;
      }
      if (minDist > bestMinDist) {
        bestMinDist = minDist;
        best = c;
      }
    }
    // jitter 0.02 — 동일 후보 반복 시 겹침 회피
    return [
      clamp(best[0] + (Math.random() - 0.5) * 0.02, 0.05, 0.95),
      clamp(best[1] + (Math.random() - 0.5) * 0.02, 0.05, 0.95),
    ];
  }

  /**
   * Shard 의 좌표를 domain 에 누적 — Welford-style running sums.
   * 호출 순서: `assign()` 으로 domainId 얻은 직후 placement 좌표 결정 후 호출.
   *
   * spatialCenter 는 가중평균: `(N × center + (x, y)) / (N + 1)` — 점진 이동.
   * sumX/Y/X2/Y2 는 stdev 계산용.
   */
  attachSpatial(domainId: string, x: number, y: number): void {
    const d = this.domains.get(domainId);
    if (!d) return;
    const n = d.spatialMemberCount;
    // 가중평균 — 신규 member 1/N+1 가중. 초기값 (N=0) 은 영향 크지만 두 번째부터 안정.
    d.spatialCenter = [
      (d.spatialCenter[0] * n + x) / (n + 1),
      (d.spatialCenter[1] * n + y) / (n + 1),
    ];
    d.spatialSumX += x;
    d.spatialSumY += y;
    d.spatialSumX2 += x * x;
    d.spatialSumY2 += y * y;
    d.spatialMemberCount = n + 1;
  }

  /**
   * 도메인의 spatial spread (공간 반지름) — 표준편차 기반 · 실측.
   * 아직 좌표가 없는 도메인은 0.05 반환 (초기 spread).
   */
  getSpatialSpread(domainId: string): number {
    const d = this.domains.get(domainId);
    if (!d || d.spatialMemberCount < 2) return 0.05;
    const n = d.spatialMemberCount;
    const mx = d.spatialSumX / n;
    const my = d.spatialSumY / n;
    const vx = Math.max(0, d.spatialSumX2 / n - mx * mx);
    const vy = Math.max(0, d.spatialSumY2 / n - my * my);
    // 2D 반지름 근사 — 두 축 stdev 의 평균 (원형 가정).
    const sd = Math.sqrt((vx + vy) / 2);
    return Math.max(0.04, 2 * sd);
  }

  /**
   * placement 가 참조할 "이 도메인의 중심 좌표".
   * 존재하지 않으면 undefined (engine 은 새 도메인 생성 경로로 빠짐).
   */
  getSpatialCenter(domainId: string): [number, number] | undefined {
    const d = this.domains.get(domainId);
    return d ? [d.spatialCenter[0], d.spatialCenter[1]] : undefined;
  }

  /**
   * name 으로 domainId 조회 — Plan D replacement pass 에서
   * node.domain (= city name) 으로 spatialCenter 를 찾을 때.
   *
   * 정규화: lowercase + trim. consolidate merged name ("foo / bar") 는
   * 우측/좌측 어디든 부분 매치. 동명이인 도메인이 있으면 첫 매치 반환.
   */
  findDomainIdByName(name: string): string | undefined {
    const target = name.toLowerCase().trim();
    if (!target) return undefined;
    for (const [id, d] of this.domains) {
      const dn = d.name.toLowerCase().trim();
      if (dn === target) return id;
    }
    // 부분 매치 — merged name ("foo / bar") 의 우측이나 좌측
    for (const [id, d] of this.domains) {
      const dn = d.name.toLowerCase();
      if (dn.includes(target) || target.includes(dn)) return id;
    }
    return undefined;
  }

  /** consolidate 자동 트리거. */
  private maybeConsolidate(): void {
    this.shardsSinceConsolidate += 1;
    if (this.shardsSinceConsolidate >= this.opts.consolidateInterval) {
      this.consolidate();
      this.shardsSinceConsolidate = 0;
    }
  }

  /**
   * Domain registry 정리 — 비슷한 domain merge.
   * (split 은 future work · variance 정보 누적 후 v2 에서 도입.)
   */
  consolidate(): { merged: number } {
    let merged = 0;
    const ids = [...this.domains.keys()];
    const removed = new Set<string>();
    for (let i = 0; i < ids.length; i++) {
      if (removed.has(ids[i])) continue;
      const di = this.domains.get(ids[i])!;
      for (let j = i + 1; j < ids.length; j++) {
        if (removed.has(ids[j])) continue;
        const dj = this.domains.get(ids[j])!;
        const sim = cosine(di.centroid, dj.centroid);
        if (sim >= this.opts.mergeThreshold) {
          // merge dj into di — 가중 centroid (embedding)
          const totalN = di.memberCount + dj.memberCount;
          const out = new Float32Array(di.centroid.length);
          for (let k = 0; k < di.centroid.length; k++) {
            out[k] = (di.centroid[k] * di.memberCount + dj.centroid[k] * dj.memberCount) / totalN;
          }
          di.centroid = out;
          di.memberCount = totalN;
          di.lastActiveAt = Math.max(di.lastActiveAt, dj.lastActiveAt);
          // 공간 영역 merge — 가중평균 center + sums 단순 합산
          const sn1 = di.spatialMemberCount;
          const sn2 = dj.spatialMemberCount;
          const sTotal = sn1 + sn2;
          if (sTotal > 0) {
            di.spatialCenter = [
              (di.spatialCenter[0] * sn1 + dj.spatialCenter[0] * sn2) / sTotal,
              (di.spatialCenter[1] * sn1 + dj.spatialCenter[1] * sn2) / sTotal,
            ];
          }
          di.spatialSumX += dj.spatialSumX;
          di.spatialSumY += dj.spatialSumY;
          di.spatialSumX2 += dj.spatialSumX2;
          di.spatialSumY2 += dj.spatialSumY2;
          di.spatialMemberCount = sTotal;
          // 이름은 더 큰 쪽 유지 (혹은 LLM merge 가능 — future)
          if (dj.memberCount > di.memberCount / 2) {
            di.name = `${di.name} / ${dj.name}`.slice(0, 80);
          }
          this.domains.delete(ids[j]);
          removed.add(ids[j]);
          merged++;
        }
      }
    }
    return { merged };
  }

  size(): number {
    return this.domains.size;
  }

  get(id: string): DomainEntry | undefined {
    return this.domains.get(id);
  }

  /**
   * 2026-04-25 · embedding 모드 query 추론용.
   * 주어진 vector 와 cosine 가장 가까운 top-k domain id 반환 (similarity desc).
   * boost 의 queryDomainRanks 채우는 데 사용. assign() 의 매칭 로직과 동일 cosine 계산.
   */
  findNearest(embedding: Float32Array, k: number): Array<{ id: string; similarity: number }> {
    const sims: Array<{ id: string; similarity: number }> = [];
    for (const [id, d] of this.domains) {
      sims.push({ id, similarity: cosine(d.centroid, embedding) });
    }
    sims.sort((a, b) => b.similarity - a.similarity);
    return sims.slice(0, k);
  }

  snapshot(): Array<{
    id: string; name: string; memberCount: number; createdAt: number;
    spatialCenter: [number, number]; spatialMemberCount: number;
  }> {
    return [...this.domains.values()].map((d) => ({
      id: d.id,
      name: d.name,
      memberCount: d.memberCount,
      createdAt: d.createdAt,
      spatialCenter: [d.spatialCenter[0], d.spatialCenter[1]],
      spatialMemberCount: d.spatialMemberCount,
    }));
  }

  /** persistence 직렬화. centroid 는 JSON-safe number array 로.
   *  v2 (2026-04-19 Plan D) 에서 spatial* 필드 추가. v1 데이터는 lazy migration. */
  serialize(): string {
    const data = {
      version: 2,
      nextNumericId: this.nextNumericId,
      domains: [...this.domains.values()].map((d) => ({
        id: d.id,
        name: d.name,
        centroid: Array.from(d.centroid),
        memberCount: d.memberCount,
        createdAt: d.createdAt,
        lastActiveAt: d.lastActiveAt,
        spatialCenter: d.spatialCenter,
        spatialSumX: d.spatialSumX,
        spatialSumY: d.spatialSumY,
        spatialSumX2: d.spatialSumX2,
        spatialSumY2: d.spatialSumY2,
        spatialMemberCount: d.spatialMemberCount,
      })),
    };
    return JSON.stringify(data);
  }

  static deserialize(json: string, opts?: DomainRegistryOptions): DomainRegistry {
    const r = new DomainRegistry(opts);
    try {
      const data = JSON.parse(json) as {
        version: number;
        nextNumericId: number;
        domains: Array<{
          id: string; name: string; centroid: number[]; memberCount: number;
          createdAt: number; lastActiveAt: number;
          spatialCenter?: [number, number];
          spatialSumX?: number; spatialSumY?: number;
          spatialSumX2?: number; spatialSumY2?: number;
          spatialMemberCount?: number;
        }>;
      };
      if (data.version !== 1 && data.version !== 2) return r;
      r.nextNumericId = data.nextNumericId;
      for (const d of data.domains) {
        // v1 → v2 migration: spatial 필드가 없으면 (0.5, 0.5) 센터 + 0 합.
        r.domains.set(d.id, {
          id: d.id,
          name: d.name,
          centroid: new Float32Array(d.centroid),
          memberCount: d.memberCount,
          createdAt: d.createdAt,
          lastActiveAt: d.lastActiveAt,
          spatialCenter: d.spatialCenter ?? [0.5, 0.5],
          spatialSumX: d.spatialSumX ?? 0,
          spatialSumY: d.spatialSumY ?? 0,
          spatialSumX2: d.spatialSumX2 ?? 0,
          spatialSumY2: d.spatialSumY2 ?? 0,
          spatialMemberCount: d.spatialMemberCount ?? 0,
        });
      }
    } catch {
      // 손상된 파일 → 빈 registry 시작
    }
    return r;
  }
}
