import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import type { D1Database, R2Bucket, DurableObjectNamespace } from "@cloudflare/workers-types";
import type { Env } from "../../src/types/env";

/** 基于 Node 24 原生 node:sqlite 的本地内存 D1 模拟器，用于全链路 SQL 集成测试 */
export function createMockD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  const initSql = fs.readFileSync(path.resolve("migrations/0001_init.sql"), "utf8");
  db.exec(initSql);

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
      const results = [];
      for (const s of stmts) {
        results.push(await s.run());
      }
      return results;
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

/** 内存 R2 模拟器（支持 put / get + range / head / delete） */
export function createMockR2(): R2Bucket {
  const store = new Map<string, { bytes: Uint8Array; contentType?: string }>();

  return {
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
      store.set(key, { bytes, contentType: opts?.httpMetadata?.contentType });
      return { key, size: bytes.byteLength };
    },
    async head(key: string) {
      const item = store.get(key);
      if (!item) return null;
      return { key, size: item.bytes.byteLength };
    },
    async get(key: string, opts?: { range?: { offset?: number; length?: number } }) {
      const item = store.get(key);
      if (!item) return null;
      const offset = opts?.range?.offset ?? 0;
      const length = opts?.range?.length ?? (item.bytes.byteLength - offset);
      const slice = item.bytes.subarray(offset, offset + length);
      return {
        key,
        size: slice.byteLength,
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
    async delete(key: string | string[]) {
      const keys = Array.isArray(key) ? key : [key];
      for (const k of keys) store.delete(k);
    },
  } as unknown as R2Bucket;
}

export function createMockEnv(): {
  env: Env;
  broadcasts: { uid: number; action: string; res: unknown }[];
  schedulerSyncs: number;
} {
  const broadcasts: { uid: number; action: string; res: unknown }[] = [];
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
    get schedulerSyncs() {
      return state.schedulerSyncs;
    },
  };
}
