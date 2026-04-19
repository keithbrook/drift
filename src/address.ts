/**
 * Address — 공간 주소 산출 + 감쇠 모델 (2026-04-18 재정의).
 *
 * 주소체계:
 *   시 (domain)       = 상위 topic 범주 (외부 분류, inferDomain)
 *   구 (districtId)   = 시 안의 DistrictUnit id — 능동 배정 (DistrictRegistry)
 *
 * 폐기 (2026-04-18):
 *   · 동 (dong)   — MUNGI 검증 결과 retrieval 기여 없음.
 *   · 번지 (bunji) — 시각화 전용, 추론 미사용. MUNGI 에서 좌표(x,y) 로 대체.
 *
 * 감쇠 모델 (주소 거리 기반):
 *   같은 구         → 0.80
 *   같은 시 다른 구  → 0.50
 *   다른 시         → 0.30
 */

import type { GraphNode, SpatialAddress } from './types.js';

// ── 주소 산출 ───────────────────────────────────

/**
 * 노드에 주소 부여.
 *
 * domain 은 node.domain 에서 직접 파생.
 * districtId 는 DistrictRegistry 가 별도로 주입 (storeMemoryChunked 훅).
 * 이 함수는 districtId 미할당 상태의 기본 주소만 반환.
 */
export function assignAddress(node: GraphNode): SpatialAddress {
  return { domain: node.domain };
}

/** 전체 노드에 대해 일괄 주소 산출 (districtId 는 DistrictRegistry 소관). */
export function assignAllAddresses(nodes: GraphNode[]): Map<string, SpatialAddress> {
  const result = new Map<string, SpatialAddress>();
  for (const node of nodes) {
    result.set(node.id, assignAddress(node));
  }
  return result;
}

// ── 주소 거리 ───────────────────────────────────

/**
 * 두 주소 간 계층 거리.
 *   0 = 같은 구 (districtId 일치, 양쪽 모두 할당됨)
 *   1 = 같은 시 · 다른 구 (혹은 한쪽 미할당)
 *   2 = 다른 시
 */
export function addressDistance(a: SpatialAddress, b: SpatialAddress): number {
  if (a.districtId && b.districtId && a.districtId === b.districtId) return 0;
  if (a.domain === b.domain) return 1;
  return 2;
}

/**
 * 주소 거리 기반 감쇠 계수.
 *   같은 구       → 0.80
 *   같은 시 다른 구 → 0.50
 *   다른 시        → 0.30
 */
export function addressDecay(a: SpatialAddress, b: SpatialAddress): number {
  const d = addressDistance(a, b);
  return [0.80, 0.50, 0.30][d] ?? 0.10;
}

// ── 주소 포맷 ───────────────────────────────────

/**
 * 주소를 사람이 읽는 형태로 변환 (프롬프트용).
 *   "{domain}시 / {districtId}구" · districtId 미할당이면 "{domain}시"
 */
export function formatAddress(addr: SpatialAddress): string {
  if (!addr.districtId) return `${addr.domain}시`;
  return `${addr.domain}시 · ${addr.districtId}구`;
}

/**
 * 노드의 position digest — 프롬프트용 주소 표기.
 * 예: "'자전거 타기' @ health시 · outdoor-fitness구 · 길: main-1"
 */
export function addressDigest(node: GraphNode): string {
  if (!node.address) return `'${node.label}' (주소 미배정)`;
  const base = `'${node.label}' @ ${formatAddress(node.address)}`;
  if (node.street) {
    return `${base} · 길: ${node.street.substreet}`;
  }
  return base;
}
