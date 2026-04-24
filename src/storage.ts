/**
 * JSON 파일 기반 영속 스토리지.
 *
 * IndexedDB 대신 단순 JSON 파일. MCP 서버는 Node.js에서 실행되므로
 * fs를 직접 사용. 변경 시 debounced write.
 *
 * Naming (2026-04-20 정리, docs/SCENE-NAMING.md):
 *   · TS 인터페이스: ShardCluster (v1 shard-cluster), Scene (v2 spatial region · engine-only)
 *   · JSON 파일·필드명: 'scenes.json' / 'anchorSceneIds' / 'parentSceneId' 유지
 *     → load/save 시 translate. 기존 persist 그대로 재사용 가능.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import type { MemoryGraph, Shard, ShardCluster, GraphNode, GraphEdge, SpatialAddress, StreetMembership } from './types.js';

const SAVE_DEBOUNCE_MS = 500;

// ── JSON 호환 (persist 레거시 키) ──────────────────────────
//
// persist 파일에 박혀 있는 legacy 필드명:
//   Shard JSON       : anchorSceneIds  (TS: anchorClusterIds)
//   ShardCluster JSON: parentSceneId   (TS: parentClusterId)
//
// 양방향 translate 함수. 새 필드는 추가만, 제거는 하지 않음 (forward compat).

interface ShardJson {
  id: string;
  content: string;
  anchorNodeIds: string[];
  anchorSceneIds: string[];
  query: string;
  parentShardIds: string[];
  createdAt: number;
  consolidated?: boolean;
}

interface ShardClusterJson {
  id: string;
  summary: string;
  street?: string;
  district?: string;
  shardIds: string[];
  parentSceneId?: string;
  spatialNodeIds: string[];
  createdAt: number;
  updatedAt: number;
}

function shardFromJson(j: ShardJson): Shard {
  return {
    id: j.id,
    content: j.content,
    anchorNodeIds: j.anchorNodeIds ?? [],
    anchorClusterIds: j.anchorSceneIds ?? [],
    query: j.query,
    parentShardIds: j.parentShardIds ?? [],
    createdAt: j.createdAt,
    consolidated: j.consolidated,
  };
}

function shardToJson(s: Shard): ShardJson {
  return {
    id: s.id,
    content: s.content,
    anchorNodeIds: s.anchorNodeIds ?? [],
    anchorSceneIds: s.anchorClusterIds ?? [],
    query: s.query,
    parentShardIds: s.parentShardIds ?? [],
    createdAt: s.createdAt,
    consolidated: s.consolidated,
  };
}

function clusterFromJson(j: ShardClusterJson): ShardCluster {
  return {
    id: j.id,
    summary: j.summary,
    street: j.street,
    district: j.district,
    shardIds: j.shardIds ?? [],
    parentClusterId: j.parentSceneId,
    spatialNodeIds: j.spatialNodeIds ?? [],
    createdAt: j.createdAt,
    updatedAt: j.updatedAt,
  };
}

function clusterToJson(c: ShardCluster): ShardClusterJson {
  return {
    id: c.id,
    summary: c.summary,
    street: c.street,
    district: c.district,
    shardIds: c.shardIds ?? [],
    parentSceneId: c.parentClusterId,
    spatialNodeIds: c.spatialNodeIds ?? [],
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

export class JsonStore {
  private graphPath: string;
  private shardsPath: string;
  private clustersPath: string;
  private graph: MemoryGraph;
  private shards: Shard[];
  private clusters: ShardCluster[];
  private _saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bulk ingest mode — true이면 scheduleSave no-op (호출자가 flush() 명시). */
  private _bulkMode = false;

  setBulkMode(enabled: boolean): void {
    this._bulkMode = enabled;
  }

  /** Bulk mode 종료 후 메모리 상태를 디스크에 일괄 기록. */
  flush(): void {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this.persistAll();
  }

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.graphPath = join(dataDir, 'graph.json');
    this.shardsPath = join(dataDir, 'shards.json');
    // Legacy 파일명 'scenes.json' 유지 (persist 호환).
    this.clustersPath = join(dataDir, 'scenes.json');
    this.graph = this.loadJson(this.graphPath, {
      nodes: [],
      edges: [],
      domains: {},
    } as MemoryGraph);
    const shardsRaw = this.loadJson(this.shardsPath, [] as ShardJson[]);
    this.shards = shardsRaw.map(shardFromJson);
    const clustersRaw = this.loadJson(this.clustersPath, [] as ShardClusterJson[]);
    this.clusters = clustersRaw.map(clusterFromJson);
  }

  // ── Graph ──────────────────────────────────────

  getNodes(): GraphNode[] {
    return this.graph.nodes;
  }

  getEdges(): GraphEdge[] {
    return this.graph.edges;
  }

  getDomains(): Record<string, { label: string; color: string }> {
    return this.graph.domains;
  }

  getNode(id: string): GraphNode | undefined {
    return this.graph.nodes.find((n) => n.id === id);
  }

  addNode(node: GraphNode): void {
    const existing = this.graph.nodes.findIndex((n) => n.id === node.id);
    if (existing >= 0) {
      this.graph.nodes[existing] = node;
    } else {
      this.graph.nodes.push(node);
    }
    this.scheduleSave('graph');
  }

  removeNode(id: string): boolean {
    const before = this.graph.nodes.length;
    this.graph.nodes = this.graph.nodes.filter((n) => n.id !== id);
    this.graph.edges = this.graph.edges.filter(
      (e) => e.source !== id && e.target !== id
    );
    if (this.graph.nodes.length !== before) {
      this.scheduleSave('graph');
      return true;
    }
    return false;
  }

  addEdge(edge: GraphEdge): void {
    if (this._bulkMode) {
      // bulk 호출자가 중복 체크 책임 — O(edges) 스캔 생략
      this.graph.edges.push(edge);
      return;
    }
    const exists = this.graph.edges.some(
      (e) => e.source === edge.source && e.target === edge.target
    );
    if (!exists) {
      this.graph.edges.push(edge);
      this.scheduleSave('graph');
    }
  }

  setDomain(
    name: string,
    meta: { label: string; color: string }
  ): void {
    this.graph.domains[name] = meta;
    this.scheduleSave('graph');
  }

  touchNode(id: string): void {
    const node = this.graph.nodes.find((n) => n.id === id);
    if (node) {
      node.lastReferencedAt = Date.now();
      this.scheduleSave('graph');
    }
  }

  /** 노드에 주소 기록. */
  updateNodeAddress(id: string, address: SpatialAddress): void {
    const node = this.graph.nodes.find((n) => n.id === id);
    if (node) {
      node.address = address;
      this.scheduleSave('graph');
    }
  }

  /** 노드에 스트리트 소속 기록. */
  updateNodeStreet(id: string, street: StreetMembership): void {
    const node = this.graph.nodes.find((n) => n.id === id);
    if (node) {
      node.street = street;
      this.scheduleSave('graph');
    }
  }

  // ── ShardClusters (v1 legacy · 구 Scene API) ─────────────

  getShardClusters(): ShardCluster[] {
    return this.clusters;
  }

  getShardCluster(id: string): ShardCluster | undefined {
    return this.clusters.find((c) => c.id === id);
  }

  addShardCluster(cluster: ShardCluster): void {
    const existing = this.clusters.findIndex((c) => c.id === cluster.id);
    if (existing >= 0) {
      this.clusters[existing] = cluster;
    } else {
      this.clusters.push(cluster);
    }
    this.scheduleSave('clusters');
  }

  /** cluster 에 shard 를 추가 (양방향 연결). */
  linkShardToCluster(shardId: string, clusterId: string): void {
    const cluster = this.clusters.find((c) => c.id === clusterId);
    if (cluster && !cluster.shardIds.includes(shardId)) {
      cluster.shardIds.push(shardId);
      cluster.updatedAt = Date.now();
      this.scheduleSave('clusters');
    }
    const shard = this.shards.find((s) => s.id === shardId);
    if (shard && !shard.anchorClusterIds.includes(clusterId)) {
      shard.anchorClusterIds.push(clusterId);
      this.scheduleSave('shards');
    }
  }

  /** shard 가 속한 cluster 목록. */
  getClustersForShard(shardId: string): ShardCluster[] {
    return this.clusters.filter((c) => c.shardIds.includes(shardId));
  }

  /** cluster 에 속한 shard 목록. */
  getShardsForCluster(clusterId: string): Shard[] {
    const cluster = this.clusters.find((c) => c.id === clusterId);
    if (!cluster) return [];
    return this.shards.filter((s) => cluster.shardIds.includes(s.id));
  }

  // ── Shards ─────────────────────────────────────

  getShards(): Shard[] {
    return this.shards;
  }

  addShard(shard: Shard): void {
    this.shards.push(shard);
    this.scheduleSave('shards');
  }

  getShardsForNode(nodeId: string): Shard[] {
    return this.shards.filter((s) => s.anchorNodeIds.includes(nodeId));
  }

  getRecentShards(limit = 20): Shard[] {
    return [...this.shards]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  // ── Persistence ────────────────────────────────

  /** 즉시 저장 (shutdown 시) */
  saveNow(): void {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this.persistAll();
  }

  private persistAll(): void {
    this.writeJson(this.graphPath, this.graph);
    this.writeJson(this.shardsPath, this.shards.map(shardToJson));
    this.writeJson(this.clustersPath, this.clusters.map(clusterToJson));
  }

  private scheduleSave(target: 'graph' | 'shards' | 'clusters'): void {
    if (this._bulkMode) return; // bulk 모드에선 flush() 수동 호출 시에만 기록
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      // 전부 저장 (단순화). target 인자는 future 분리 저장용 hook.
      void target;
      this.persistAll();
      this._saveTimer = null;
    }, SAVE_DEBOUNCE_MS);
  }

  private loadJson<T>(path: string, fallback: T): T {
    if (!existsSync(path)) return fallback;
    try {
      const raw = readFileSync(path, 'utf-8');
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  private writeJson(path: string, data: unknown): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(data, null, 2), 'utf-8');
  }

  // ── Backward-compat shims (deprecated) ─────────────────────
  // 외부 코드 (diag·tools) 에서 옛 API 를 직접 호출하는 곳이 남아있을 경우.
  // 새 코드는 위 ShardClusters API 만 사용해야 함.

  /** @deprecated use getShardClusters */
  getScenes(): ShardCluster[] { return this.getShardClusters(); }
  /** @deprecated use getShardCluster */
  getScene(id: string): ShardCluster | undefined { return this.getShardCluster(id); }
  /** @deprecated use addShardCluster */
  addScene(c: ShardCluster): void { this.addShardCluster(c); }
  /** @deprecated use linkShardToCluster */
  linkShardToScene(shardId: string, sceneId: string): void { this.linkShardToCluster(shardId, sceneId); }
  /** @deprecated use getClustersForShard */
  getScenesForShard(shardId: string): ShardCluster[] { return this.getClustersForShard(shardId); }
  /** @deprecated use getShardsForCluster */
  getShardsForScene(sceneId: string): Shard[] { return this.getShardsForCluster(sceneId); }
}
