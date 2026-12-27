import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import type { D1Database, R2Bucket, DurableObjectNamespace } from "@cloudflare/workers-types";
import type { Env } from "../../src/types/env";

/** 基于 Node 24 原生 node:sqlite 的本地内存 D1 模拟器，用于全链路 SQL 集成测试（加载全部迁移并模拟原子 batch 事务） */
export function createMockD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  const migrationsDir = path.resolve("migrations");
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of migrationFiles) {
    db.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
  }

  const makeStmt = (sql: string, bound: unknown[] = []) => {
    const stmtObj = {
      bind(...params: unknown[]) {
        return makeStmt(sql, params.map((p) => (p === undefined ? null : p)));
      },
      async first<T = unknown>(colName?: string): Promise<T | null> {
        const s = db.prepare(sql);
        const row = s.get(...(bound as never[])) as Record<string, unknown> | undefined;
        if (!row) return null;
        if (colName) return (row[colName] as T) ?? null;
        return row as T;
      },
      async all<T = unknown>() {
        const s = db.prepare(sql);
        const rows = s.all(...(bound as never[])) as T[];
        return { results: rows, success: true, meta: {} };
      },
      async run() {
        const s = db.prepare(sql);
        const info = s.run(...(bound as never[]));
        return {
          success: true,
          meta: {
            changes: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
          },
        };
      },
      async raw() {
        return [];
      },
    };
    return stmtObj;
  };

  return {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    async batch(stmts: { run: () => Promise<unknown> }[]) {
      db.exec("BEGIN");
      try {
        const results = [];
        for (const s of stmts) {
          results.push(await s.run());
        }
        db.exec("COMMIT");
        return results;
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore rollback error
        }
        throw err;
      }
    },
    async exec(sql: string) {
      db.exec(sql);
      return { count: 1, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;
}

/** 内存 R2 模拟器（支持 put / get + range / head / delete / list） */
export function createMockR2(): R2Bucket & {
  _setUploadedAt?: (key: string, date: Date) => void;
  _getCount?: () => number;
  _keys?: () => string[];
} {
  const store = new Map<string, { bytes: Uint8Array; contentType?: string; uploaded: Date }>();
  let getCount = 0;

  return {
    _setUploadedAt(key: string, date: Date) {
      const item = store.get(key);
      if (item) item.uploaded = date;
    },
    _getCount() {
      return getCount;
    },
    _keys() {
      return Array.from(store.keys());
    },
    async put(key: string, value: ArrayBuffer | Uint8Array | string | ReadableStream, opts?: { httpMetadata?: { contentType?: string } }) {
      let bytes: Uint8Array;
      if (typeof value === "string") {
        bytes = new TextEncoder().encode(value);
      } else if (value instanceof Uint8Array) {
        bytes = new Uint8Array(value);
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value);
      } else {
        const reader = value.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (true) {
          const { done, value: v } = await reader.read();
          if (done) break;
          const u = v instanceof Uint8Array ? v : new Uint8Array(v);
          chunks.push(u);
          total += u.byteLength;
        }
        bytes = new Uint8Array(total);
        let offset = 0;
        for (const c of chunks) {
          bytes.set(c, offset);
          offset += c.byteLength;
        }
      }
      const uploaded = new Date();
      store.set(key, { bytes, contentType: opts?.httpMetadata?.contentType, uploaded });
      return { key, size: bytes.byteLength, uploaded };
    },
    async head(key: string) {
      const item = store.get(key);
      if (!item) return null;
      return { key, size: item.bytes.byteLength, uploaded: item.uploaded };
    },
    async get(key: string, opts?: { range?: { offset?: number; length?: number } }) {
      getCount++;
      const item = store.get(key);
      if (!item) return null;
      const offset = opts?.range?.offset ?? 0;
      const length = opts?.range?.length ?? (item.bytes.byteLength - offset);
      const slice = item.bytes.subarray(offset, offset + length);
      return {
        key,
        size: slice.byteLength,
        uploaded: item.uploaded,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(slice);
            controller.close();
          },
        }),
        async arrayBuffer() {
          return slice.slice().buffer;
        },
      };
    },
    async list(opts?: { prefix?: string; limit?: number; cursor?: string }) {
      const prefix = opts?.prefix ?? "";
      const limit = opts?.limit ?? 1000;
      const start = opts?.cursor ? Number.parseInt(opts.cursor, 10) || 0 : 0;
      const matched = Array.from(store.entries())
        .filter(([k]) => k.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b));
      const slice = matched.slice(start, start + limit);
      const truncated = start + limit < matched.length;
      return {
        objects: slice.map(([key, item]) => ({
          key,
          size: item.bytes.byteLength,
          uploaded: item.uploaded,
        })),
        truncated,
        cursor: truncated ? String(start + limit) : undefined,
        delimitedPrefixes: [],
      };
    },
    async delete(key: string | string[]) {
      const keys = Array.isArray(key) ? key : [key];
      for (const k of keys) store.delete(k);
    },
  } as unknown as R2Bucket & {
    _setUploadedAt?: (key: string, date: Date) => void;
    _getCount?: () => number;
    _keys?: () => string[];
  };
}

export function createMockEnv(): {
  env: Env;
  broadcasts: { uid: number; action: string; res: unknown }[];
  kickedUsers: { uid: number; exceptTokenId?: number }[];
  tokenScopeUpdates: { uid: number; tokenId: number; scope: string; vaults?: string }[];
  schedulerSyncs: number;
} {
  const broadcasts: { uid: number; action: string; res: unknown }[] = [];
  const kickedUsers: { uid: number; exceptTokenId?: number }[] = [];
  const tokenScopeUpdates: { uid: number; tokenId: number; scope: string; vaults?: string }[] = [];
  const state = { schedulerSyncs: 0 };
  const fakeSyncHub = {
    idFromName: () => ({ toString: () => "default" }),
    get: () => ({
      async fetch(input: RequestInfo | URL, init?: RequestInit) {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/internal/broadcast") && init?.body) {
          broadcasts.push(JSON.parse(String(init.body)));
          return Response.json({ ok: true });
        }
        if (url.includes("/internal/user/kick") && init?.body) {
          kickedUsers.push(JSON.parse(String(init.body)));
          return Response.json({ ok: true });
        }
        if (url.includes("/internal/token/scope") && init?.body) {
          tokenScopeUpdates.push(JSON.parse(String(init.body)));
          return Response.json({ ok: true });
        }
        if (url.includes("/internal/scheduler/sync")) {
          state.schedulerSyncs++;
          return Response.json({ ok: true });
        }
        if (url.includes("/internal/clients")) {
          return Response.json([]);
        }
        if (url.includes("/internal/token/active/")) {
          return Response.json({});
        }
        return Response.json({ ok: true });
      },
    }),
  } as unknown as DurableObjectNamespace;

  const env: Env = {
    DB: createMockD1(),
    BUCKET: createMockR2(),
    SYNC_HUB: fakeSyncHub,
    RUN_MODE: "release",
    AUTH_TOKEN_KEY: "test-auth-key",
    SHARE_TOKEN_KEY: "test-share-key",
    MACHINE_ID: "test-machine-id",
    REGISTER_IS_ENABLE: "true",
    PASSWORD_LOGIN_IS_ENABLE: "true",
    ADMIN_UID: "0",
    FILE_CHUNK_SIZE: "4B", // 小分片便于测试多分片上传与下载
    SYNC_UP_CHUNK_NUM: "2",
    SYNC_DOWN_CHUNK_NUM: "2",
    PIPELINE_WINDOW_UP: "4",
    PIPELINE_WINDOW_DOWN: "2",
  };
  return {
    env,
    broadcasts,
    kickedUsers,
    tokenScopeUpdates,
    get schedulerSyncs() {
      return state.schedulerSyncs;
    },
  };
}
