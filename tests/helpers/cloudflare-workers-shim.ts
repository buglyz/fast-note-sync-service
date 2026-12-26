/**
 * Node / Vitest 测试环境下对 `cloudflare:workers` 虚拟模块的轻量垫片。
 * 生产环境由 Cloudflare workerd 原生提供 `cloudflare:workers`。
 */
export class DurableObject<Env = unknown> {
  protected readonly ctx: unknown;
  protected readonly env: Env;

  constructor(ctx: unknown, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}
