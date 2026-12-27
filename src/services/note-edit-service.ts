import type { AppConfig, Env } from "../types/env";
import { Codes } from "../lib/code";
import { mergeFrontmatter, parseFrontmatter, reconstructContent } from "../lib/frontmatter";
import { encodeHash32 } from "../lib/hash";
import { generatePathVariations } from "../lib/path";
import { assertSafeRegex } from "../lib/security";
import { nowMilli } from "../lib/time";
import { NoteService } from "./note-service";
import type { ClientMeta, NoteDTO } from "./types";

export interface NoteLinkItemDTO {
  path: string;
  linkText?: string;
  context?: string;
  isEmbed: boolean;
}

export class NoteEditService {
  private readonly noteSvc: NoteService;

  constructor(
    private readonly env: Env,
    config: AppConfig,
    client: ClientMeta = { clientType: "", clientName: "", clientVersion: "" }
  ) {
    this.noteSvc = new NoteService(env, config, client);
  }

  async patchFrontmatter(
    uid: number,
    params: {
      vault: string;
      path: string;
      pathHash?: string;
      updates?: Record<string, unknown>;
      remove?: string[];
    }
  ): Promise<NoteDTO> {
    const ph = params.pathHash || encodeHash32(params.path);
    const note = await this.noteSvc.get(uid, { vault: params.vault, path: params.path, pathHash: ph });
    const parsed = parseFrontmatter(note.content);
    const merged = mergeFrontmatter(parsed.yamlData ?? {}, params.updates, params.remove);
    const newContent = reconstructContent(merged, parsed.body);

    const { note: updated } = await this.noteSvc.modifyOrCreate(
      uid,
      {
        vault: params.vault,
        path: note.path,
        pathHash: note.pathHash,
        content: newContent,
        contentHash: encodeHash32(newContent),
        ctime: note.ctime,
        mtime: nowMilli(),
      },
      false
    );
    return updated;
  }

  async append(
    uid: number,
    params: { vault: string; path: string; pathHash?: string; content: string }
  ): Promise<NoteDTO> {
    const ph = params.pathHash || encodeHash32(params.path);
    const note = await this.noteSvc.get(uid, { vault: params.vault, path: params.path, pathHash: ph });
    const newContent = note.content + params.content;
    const { note: updated } = await this.noteSvc.modifyOrCreate(
      uid,
      {
        vault: params.vault,
        path: note.path,
        pathHash: note.pathHash,
        content: newContent,
        contentHash: encodeHash32(newContent),
        ctime: note.ctime,
        mtime: nowMilli(),
      },
      false
    );
    return updated;
  }

  async prepend(
    uid: number,
    params: { vault: string; path: string; pathHash?: string; content: string }
  ): Promise<NoteDTO> {
    const ph = params.pathHash || encodeHash32(params.path);
    const note = await this.noteSvc.get(uid, { vault: params.vault, path: params.path, pathHash: ph });
    const parsed = parseFrontmatter(note.content);
    const newContent = parsed.hasFrontmatter && parsed.yamlData
      ? reconstructContent(parsed.yamlData, params.content + parsed.body)
      : params.content + note.content;

    const { note: updated } = await this.noteSvc.modifyOrCreate(
      uid,
      {
        vault: params.vault,
        path: note.path,
        pathHash: note.pathHash,
        content: newContent,
        contentHash: encodeHash32(newContent),
        ctime: note.ctime,
        mtime: nowMilli(),
      },
      false
    );
    return updated;
  }

  async replace(
    uid: number,
    params: {
      vault: string;
      path: string;
      pathHash?: string;
      find: string;
      replace: string;
      regex?: boolean;
      all?: boolean;
      failIfNoMatch?: boolean;
    }
  ): Promise<{ matchCount: number; note: NoteDTO }> {
    const ph = params.pathHash || encodeHash32(params.path);
    const note = await this.noteSvc.get(uid, { vault: params.vault, path: params.path, pathHash: ph });

    let matchCount = 0;
    let newContent = note.content;

    if (params.regex) {
      assertSafeRegex(params.find);
      let re: RegExp;
      try {
        re = new RegExp(params.find, params.all ? "g" : "");
      } catch {
        throw Codes.ErrorInvalidRegex;
      }
      const expandDollar = params.replace.includes("$");
      newContent = note.content.replace(re, (...args: unknown[]) => {
        matchCount++;
        if (!expandDollar) return params.replace;
        const match = String(args[0]);
        const offset = args[args.length - 2] as number;
        const fullStr = String(args[args.length - 1]);
        const groups = args.slice(1, -2);
        return params.replace.replace(
          /\$([$&`']|\d{1,2})/g,
          (tok, code: string) => {
            if (code === "$") return "$";
            if (code === "&") return match;
            if (code === "`") return fullStr.slice(0, offset);
            if (code === "'") return fullStr.slice(offset + match.length);
            const idx = Number.parseInt(code, 10) - 1;
            if (idx >= 0 && idx < groups.length) {
              return groups[idx] === undefined ? "" : String(groups[idx]);
            }
            return tok;
          }
        );
      });
    } else if (params.all) {
      const parts = note.content.split(params.find);
      matchCount = parts.length - 1;
      newContent = parts.join(params.replace);
    } else {
      const idx = note.content.indexOf(params.find);
      if (idx !== -1) {
        matchCount = 1;
        newContent =
          note.content.slice(0, idx) +
          params.replace +
          note.content.slice(idx + params.find.length);
      }
    }

    if (matchCount === 0) {
      if (params.failIfNoMatch) throw Codes.ErrorNoMatchFound;
      return { matchCount: 0, note };
    }

    const { note: updated } = await this.noteSvc.modifyOrCreate(
      uid,
      {
        vault: params.vault,
        path: note.path,
        pathHash: note.pathHash,
        content: newContent,
        contentHash: encodeHash32(newContent),
        ctime: note.ctime,
        mtime: nowMilli(),
      },
      false
    );
    return { matchCount, note: updated };
  }

  async getBacklinks(
    uid: number,
    params: { vault: string; path: string; pathHash?: string }
  ): Promise<NoteLinkItemDTO[]> {
    const vaultId = await this.noteSvc.vaultSvc.mustGetId(uid, params.vault);
    const variations = generatePathVariations(params.path);
    if (variations.length === 0) return [];
    const hashes = variations.map((v) => encodeHash32(v));

    const rows = await this.env.DB.prepare(
      `SELECT nl.link_text, nl.is_embed, n.path AS source_path
       FROM note_link nl
       JOIN note n ON n.id = nl.source_note_id AND n.uid = nl.uid
       WHERE nl.uid = ? AND nl.vault_id = ? AND n.action != 'delete'
         AND nl.target_path_hash IN (${hashes.map(() => "?").join(",")})`
    )
      .bind(uid, vaultId, ...hashes)
      .all<{ link_text: string; is_embed: number; source_path: string }>();

    return (rows.results ?? []).map((r) => ({
      path: r.source_path,
      linkText: r.link_text || undefined,
      isEmbed: r.is_embed === 1,
    }));
  }

  async getOutlinks(
    uid: number,
    params: { vault: string; path: string; pathHash?: string }
  ): Promise<NoteLinkItemDTO[]> {
    const ph = params.pathHash || encodeHash32(params.path);
    const note = await this.noteSvc.get(uid, { vault: params.vault, path: params.path, pathHash: ph });

    const rows = await this.env.DB.prepare(
      "SELECT target_path, link_text, is_embed FROM note_link WHERE source_note_id = ? AND uid = ?"
    )
      .bind(note.id, uid)
      .all<{ target_path: string; link_text: string; is_embed: number }>();

    return (rows.results ?? []).map((r) => ({
      path: r.target_path,
      linkText: r.link_text || undefined,
      isEmbed: r.is_embed === 1,
    }));
  }
}
