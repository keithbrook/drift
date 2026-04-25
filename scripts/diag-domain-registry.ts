#!/usr/bin/env node
/**
 * 2026-04-25 · embedding 모드 검증 (TODO).
 *
 * 현재 DomainRegistry 는 persistence 가 없음. 인제스트가 끝나면 in-memory 에서만 존재.
 * test-retrieval-scale.ts 가 ingest 직후 console.log 로 분포 요약 출력 (engine.getDomainRegistrySnapshot 호출).
 * 따로 분리된 진단 도구가 필요하면 engine.flushStore 가 domain-registry.json 도 함께 저장하도록 확장 후
 * 이 파일을 활성화. 지금은 placeholder.
 */
console.error('not yet implemented — DomainRegistry persistence 추가 시 활성화. 현재는 test-retrieval-scale.ts 의 ingest 직후 출력 참고.');
process.exit(1);
