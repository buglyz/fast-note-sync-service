import { Codes } from "../lib/code";
import { generatePasswordHash } from "../lib/password";
import { formatTimex, nowTimex } from "../lib/time";
import type { UserDTO } from "./types";

export interface UserRow {
  uid: number;
  email: string;
  username: string;
  password: string;
  salt: string;
  token: string;
  avatar: string;
  is_deleted: number;
  updated_at: string | null;
  created_at: string | null;
  deleted_at: string | null;
}

const USERNAME_RE = /^[A-Za-z0-9_]{3,15}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_PASSWORD_LENGTH = 128;

export function isValidUsername(username: string): boolean {
  return USERNAME_RE.test(username);
}

export function isValidEmail(email: string): boolean {
  return email.length > 0 && email.length <= 254 && EMAIL_RE.test(email);
}

export function isValidPassword(password: string): boolean {
  return password.length >= 6 && password.length <= MAX_PASSWORD_LENGTH;
}

export function toUserDTO(row: UserRow, token = "", tokenId = 0): UserDTO {
  return {
    uid: row.uid,
    email: row.email,
    username: row.username,
    token,
    tokenId,
    avatar: row.avatar,
    isDeleted: row.is_deleted === 1,
    updatedAt: formatTimex(row.updated_at),
    createdAt: formatTimex(row.created_at),
  };
}

/** 校验唯一性并插入活跃用户记录（捕获并发 UNIQUE 冲突并映射为业务错误码） */
export async function insertActiveUser(
  db: D1Database,
  params: { email: string; username: string; password: string }
): Promise<UserRow> {
  if (!isValidUsername(params.username)) {
    throw Codes.ErrorUserUsernameNotValid;
  }
  const emailLower = params.email.trim().toLowerCase();
  if (!isValidEmail(emailLower)) {
    throw Codes.ErrorInvalidParams.withDetails("Invalid email address");
  }
  if (!params.password || !isValidPassword(params.password)) {
    throw Codes.ErrorPasswordNotValid;
  }

  const byEmail = await db
    .prepare("SELECT uid FROM user WHERE LOWER(email) = ? AND is_deleted = 0")
    .bind(emailLower)
    .first<{ uid: number }>();
  if (byEmail) throw Codes.ErrorUserEmailAlreadyExists;

  const byName = await db
    .prepare("SELECT uid FROM user WHERE username = ? AND is_deleted = 0")
    .bind(params.username)
    .first<{ uid: number }>();
  if (byName) throw Codes.ErrorUserAlreadyExists;

  const passwordHash = await generatePasswordHash(params.password);
  const now = nowTimex();
  let res: D1Result;
  try {
    res = await db
      .prepare(
        `INSERT INTO user (email, username, password, salt, token, avatar, is_deleted, created_at, updated_at)
         VALUES (?, ?, ?, '', '', '', 0, ?, ?)`
      )
      .bind(emailLower, params.username, passwordHash, now, now)
      .run();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/UNIQUE/i.test(msg)) {
      throw /email/i.test(msg) ? Codes.ErrorUserEmailAlreadyExists : Codes.ErrorUserAlreadyExists;
    }
    throw err;
  }

  const uid = Number(res.meta?.last_row_id ?? 0);
  const row = await db.prepare("SELECT * FROM user WHERE uid = ?").bind(uid).first<UserRow>();
  return row!;
}
