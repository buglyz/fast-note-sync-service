import { Hono } from "hono";
import type { Env } from "../../types/env";
import { Codes, isAppCode } from "../../lib/code";
import { UserService } from "../../services/user-service";
import { TokenService } from "../../services/token-service";
import {
  getClientIP,
  getClientType,
  parseBodyOrQuery,
  respond,
  toNum,
  type AppVariables,
} from "../context";
import { requireWebGUIMiddleware, userAuthMiddleware } from "../middleware";

export function createAuthUserRoutes(): Hono<{ Bindings: Env; Variables: AppVariables }> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  // 注册（WebGUI 限制）
  router.post("/user/register", requireWebGUIMiddleware, async (c) => {
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const email = String(body.email ?? "");
    const username = String(body.username ?? "");
    const password = String(body.password ?? "");
    const confirmPassword = String(body.confirmPassword ?? "");
    if (!email || !username || !password || !confirmPassword) {
      return respond(c, Codes.ErrorInvalidParams);
    }
    try {
      const svc = new UserService(c.env, c.get("config"));
      const user = await svc.register(
        { email, username, password, confirmPassword },
        {
          clientType: getClientType(c) || "webgui",
          ip: getClientIP(c),
          userAgent: c.req.header("User-Agent") || "",
        }
      );
      return respond(c, Codes.SuccessCreate.withData(user));
    } catch (e) {
      return respond(c, isAppCode(e) ? e : Codes.ErrorUserRegister.withDetails(String(e)));
    }
  });

  // 登录（WebGUI 限制）
  router.post("/user/login", requireWebGUIMiddleware, async (c) => {
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const credentials = String(body.credentials ?? "");
    const password = String(body.password ?? "");
    const tokenId = toNum(body.tokenId, 0);
    if (!credentials || !password) {
      return respond(c, Codes.ErrorInvalidParams);
    }
    try {
      const svc = new UserService(c.env, c.get("config"));
      const user = await svc.login(
        { credentials, password, tokenId },
        {
          clientType: getClientType(c) || "webgui",
          ip: getClientIP(c),
          userAgent: c.req.header("User-Agent") || "",
        }
      );
      return respond(c, Codes.Success.withData(user));
    } catch (e) {
      return respond(c, isAppCode(e) ? e : Codes.ErrorUserLoginFailed.withDetails(String(e)));
    }
  });

  // OIDC 配置探测接口（WebGUI 登录页初始化会请求，未配置时返回 enabled: false）
  router.get("/user/auth/oidc/config", requireWebGUIMiddleware, (c) => {
    return respond(
      c,
      Codes.Success.withData({
        enabled: false,
        providers: [],
      })
    );
  });

  // 登出（吊销当前登录 Token）
  router.post("/auth/logout", userAuthMiddleware, async (c) => {
    const user = c.get("user")!;
    if (user.tokenId > 0) {
      await new TokenService(c.env, c.get("config")).revoke(user.uid, user.tokenId);
    }
    return respond(c, Codes.Success);
  });

  // 获取当前用户信息
  router.get("/user/info", userAuthMiddleware, async (c) => {
    const user = c.get("user")!;
    const info = await new UserService(c.env, c.get("config")).getInfo(user.uid);
    if (!info) return respond(c, Codes.ErrorUserNotFound);
    return respond(c, Codes.Success.withData(info));
  });

  // 修改密码（WebGUI 限制）
  router.post("/user/change_password", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    try {
      await new UserService(c.env, c.get("config")).changePassword(user.uid, {
        oldPassword: String(body.oldPassword ?? ""),
        password: String(body.password ?? ""),
        confirmPassword: String(body.confirmPassword ?? ""),
      });
      return respond(c, Codes.SuccessPasswordUpdate);
    } catch (e) {
      return respond(c, isAppCode(e) ? e : Codes.Failed.withDetails(String(e)));
    }
  });

  return router;
}
