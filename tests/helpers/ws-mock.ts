import type { AppConfig, Env } from "../../src/types/env";
import type { UploadChunkSession, WsClientContext, WsClientMeta } from "../../src/ws/types";

export function ensureWebSocketPairGlobal(): void {
  if (typeof (globalThis as Record<string, unknown>).WebSocketRequestResponsePair === "undefined") {
    (globalThis as Record<string, unknown>).WebSocketRequestResponsePair = class {
      constructor(
        public req: string,
        public res: string
      ) {}
    };
  }
}

export class MockSocket {
  attachment: unknown = null;
  sent: (string | Uint8Array)[] = [];
  closed = false;
  closeReason = "";

  serializeAttachment(v: unknown): void {
    this.attachment = structuredClone(v);
  }
  deserializeAttachment(): unknown {
    return this.attachment ? structuredClone(this.attachment) : null;
  }
  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (typeof data === "string") {
      this.sent.push(data);
    } else if (data instanceof ArrayBuffer) {
      this.sent.push(new Uint8Array(data.slice(0)));
    } else {
      this.sent.push(
        new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
      );
    }
  }
  close(_code = 1000, reason = ""): void {
    this.closed = true;
    this.closeReason = reason;
  }
}

export function makeWsMeta(traceId: string, overrides: Partial<WsClientMeta> = {}): WsClientMeta {
  return {
    traceId,
    uid: 0,
    nickname: "",
    tokenId: 0,
    scope: "",
    vaults: "",
    clientName: traceId,
    clientType: "obsidianPlugin",
    clientVersion: "2.5.0",
    clientPlatform: {},
    offlineSyncStrategy: "",
    protocol: "",
    protoVersion: 2,
    pbEnabled: false,
    useProtobuf: false,
    lang: "en",
    remoteAddr: "127.0.0.1",
    userAgent: "Obsidian/1.8",
    startTime: "2026-12-27 00:00:00",
    isAuth: false,
    isFirstSync: false,
    ...overrides,
  };
}

export function makeMockWsClientContext(opts: {
  env: Env;
  config: AppConfig;
  meta: Partial<WsClientMeta>;
  sessions?: Map<string, UploadChunkSession>;
  diffPaths?: Set<string>;
  onText?: (msg: { action: string; code: number; excludeSelf?: boolean; data?: unknown }) => void;
  onBinary?: (frame: Uint8Array) => void;
}): WsClientContext {
  const sessions = opts.sessions ?? new Map<string, UploadChunkSession>();
  const diffSet = opts.diffPaths ?? new Set<string>();
  const meta = makeWsMeta(opts.meta.traceId ?? "t-mock", {
    uid: 1,
    nickname: "u",
    tokenId: 1,
    scope: "p:ws c:* f:*",
    clientName: "Mac",
    isAuth: true,
    ...opts.meta,
  });

  return {
    ws: {} as WebSocket,
    env: opts.env,
    config: opts.config,
    meta,
    saveMeta: () => {},
    clientMeta: () => ({
      clientType: meta.clientType,
      clientName: meta.clientName,
      clientVersion: meta.clientVersion,
    }),
    toResponse: (c, action = "") => opts.onText?.({ action, code: c.code, data: c.data }),
    broadcastResponse: (c, excludeSelf, action) =>
      opts.onText?.({ action: `B:${action}`, code: c.code, excludeSelf, data: c.data }),
    sendBinaryFrame: (frame) => opts.onBinary?.(frame),
    markDiffMergePath: (p) => diffSet.add(p),
    consumeDiffMergePath: (p) => {
      const ok = diffSet.has(p);
      diffSet.delete(p);
      return ok;
    },
    getUploadSession: (_uid, sid) => sessions.get(sid),
    getUploadSessionByPathHash: (_uid, ph) =>
      Array.from(sessions.values()).find((s) => s.pathHash === ph),
    setUploadSession: (_uid, s) => sessions.set(s.id, s),
    removeUploadSession: (_uid, sid) => sessions.delete(sid),
    cleanUploadSessionsByPathHash: async () => {},
    getBatchCache: () => new Map(),
    getDownloadCache: () => new Map(),
    dispatchAction: async () => {},
  };
}

export function makeMemoryDOState(
  kv: Map<string, unknown>,
  getSockets: () => unknown[]
): DurableObjectState {
  return {
    storage: {
      async get<T>(k: string) {
        return kv.get(k) as T | undefined;
      },
      async put(k: string, v: unknown) {
        kv.set(k, structuredClone(v));
      },
      async delete(k: string) {
        return kv.delete(k);
      },
      async list<T>(opts?: { prefix?: string }) {
        const out = new Map<string, T>();
        const prefix = opts?.prefix ?? "";
        for (const [k, v] of kv.entries()) {
          if (k.startsWith(prefix)) out.set(k, structuredClone(v) as T);
        }
        return out;
      },
      async getAlarm() {
        return null;
      },
      async setAlarm() {},
    },
    setWebSocketAutoResponse: () => {},
    acceptWebSocket: () => {},
    getWebSockets: () => getSockets(),
    waitUntil: (p: Promise<unknown>) => {
      void p;
    },
  } as unknown as DurableObjectState;
}
