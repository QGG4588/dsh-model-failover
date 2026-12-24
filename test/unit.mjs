// dsh-model-failover 单元测试（工作区自测：无宿主依赖，伪 ctx 驱动真实 apply 接线）
// 覆盖：buildPool / isRetryable / applyRoute 纯逻辑 + agent/pre-step → agent/request-error
// → 步骤内 selection 改写 → agent/request 全链路（含 DSH 0.2.2 路由核对守卫的模拟）
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-failover-test-"));

beforeEach(() => {
  try { fs.rmSync(path.join(process.env.DSH_HOME, "model-failover", "state.json"), { force: true }); } catch {}
  mod.resetStateCacheForTest?.();
});

const mod = await import("../index.js");
const { buildPool, isRetryable, applyRoute } = mod;

// ---------------------------------------------------------------------------
// 纯逻辑
// ---------------------------------------------------------------------------
const GROUPS = [
  { id: "wb", models: [{ id: "cn:a" }, { id: "cn:b" }] },
  { id: "agnes", models: [{ id: "agnes-1" }, { id: "agnes-2" }] },
];

test("buildPool: 单供应商 → 该供应商全部模型", () => {
  assert.deepEqual(buildPool(GROUPS, ["wb"]), [
    { provider: "wb", model: "cn:a" },
    { provider: "wb", model: "cn:b" },
  ]);
});

test("buildPool: 多供应商 → 按顺序拼接", () => {
  assert.deepEqual(buildPool(GROUPS, ["wb", "agnes"]), [
    { provider: "wb", model: "cn:a" },
    { provider: "wb", model: "cn:b" },
    { provider: "agnes", model: "agnes-1" },
    { provider: "agnes", model: "agnes-2" },
  ]);
});

test("buildPool: 未知供应商跳过、去重", () => {
  assert.deepEqual(buildPool(GROUPS, ["nope", "wb", "wb"]), [
    { provider: "wb", model: "cn:a" },
    { provider: "wb", model: "cn:b" },
  ]);
});

test("buildPool: 空目录/空列表 → 空池", () => {
  assert.deepEqual(buildPool(null, ["wb"]), []);
  assert.deepEqual(buildPool(GROUPS, []), []);
});

test("isRetryable: 只认机器可路由 code", () => {
  assert.equal(isRetryable("RATE_LIMIT"), true);
  assert.equal(isRetryable("AUTH"), true); // 401/403：供应商密钥/权限失效，切其它供应商可恢复
  assert.equal(isRetryable("QUOTA"), true);
  assert.equal(isRetryable("SERVER"), true);
  assert.equal(isRetryable("TIMEOUT"), true);
  assert.equal(isRetryable("TRANSPORT"), true);
  assert.equal(isRetryable("EMPTY_RESPONSE"), true);
  assert.equal(isRetryable("INVALID_CREDENTIAL"), false); // 恶性凭证不重试
  assert.equal(isRetryable("CONTEXT_WINDOW_EXCEEDED"), false);
  assert.equal(isRetryable(undefined), false);
  assert.equal(isRetryable("WHATEVER", ["WHATEVER"]), true); // 自定义码集
});

test("applyRoute: 改写 provider/model 并丢 reasoningEffort（导出兼容工具）", () => {
  const resolved = { provider: "wb", model: "cn:a", reasoningEffort: "high", tools: [1] };
  const out = applyRoute(resolved, { provider: "agnes", model: "agnes-1" });
  assert.deepEqual(out, { provider: "agnes", model: "agnes-1", tools: [1] });
  assert.deepEqual(applyRoute(resolved, { provider: "wb", model: "cn:a" }), resolved);
  assert.equal(applyRoute(resolved, null), resolved);
});

// ---------------------------------------------------------------------------
// 接线级测试：伪 ctx 驱动真实 apply，模拟 agent-loop 的
//   preStep（固定本步 selection）→ prepareRequest（agent/request 提案必须等于 selection）
//   → 请求失败 → agent/request-error（可返回 retry 重跑同一步）
// ---------------------------------------------------------------------------
function fakeAgent(id, initial) {
  const state = { current: initial ? { ...initial } : null, selected: [] };
  return {
    session: { id },
    model: {
      current() { return state.current ? { ...state.current } : undefined; },
      select(sel) {
        state.current = {
          provider: sel.provider,
          model: sel.model,
          ...(sel.reasoningEffort === undefined ? {} : { reasoningEffort: sel.reasoningEffort }),
        };
        state.selected.push({ ...state.current });
      },
    },
    _state: state,
  };
}
function freshAgent(initial) {
  sessionCounter += 1;
  return fakeAgent(`sess-${sessionCounter}`, initial);
}
let sessionCounter = 0;

function fakeCtx({ catalog } = {}) {
  const hooks = new Map();
  const tools = { registered: [], register(t) { this.registered.push(t); } };
  const fakeDefineTool = (spec) => ({ ...spec, execute: spec.execute });
  const ctx = {
    on(name, fn) { hooks.set(name, fn); return () => {}; },
    inject(_deps, fn) { fn({ get: () => tools }); },
    get(key) {
      if (key === "sessionController") {
        return { modelCatalog: catalog ? async () => catalog : undefined };
      }
      return undefined;
    },
    logger: { info() {}, warn() {} },
    _hooks: hooks,
    _tools: tools,
  };
  return { ctx, internals: { defineTool: fakeDefineTool } };
}

/**
 * 模拟 agent-loop.step：先 agent/pre-step 把本步 selection 对象固定交给瀑布流，
 * 再循环 prepareRequest（agent/request 提案，必须等于 selection，否则照真实 loop 抛错）
 * → 成功结束 / 失败进 agent/request-error（retry 则用同一个 selection 对象重跑）。
 */
async function runStep(ctx, { agent, failModels, failCode = "RATE_LIMIT", turn = 1, step = 1, maxAttempts = 12 }) {
  const selection = agent.model.current();
  assert.ok(selection, "步骤开始前应已有模型选择");
  // preStep：selection = model.current()；agent/pre-step 瀑布拿到同一个对象
  await ctx._hooks.get("agent/pre-step")(
    { agent, turn, step, messages: [], signal: undefined, modelSelection: selection },
    async () => ({ kind: "enter", messages: [] }),
  );
  const attempts = [];
  for (let i = 0; i < maxAttempts; i++) {
    // prepareRequest：seed 由 selection 当前值克隆；agent/request 瀑布提案
    const seed = {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    };
    const proposed = await ctx._hooks.get("agent/request")({ agent, turn, step, signal: undefined }, async () => seed);
    // 真实 DSH agent-loop.prepareRequest 的路由核对
    if (proposed.provider !== selection.provider || proposed.model !== selection.model) {
      throw new Error(`agent "${agent.session.id}": agent/request proposed "${proposed.provider}/${proposed.model}" after step preparation fixed "${selection.provider}/${selection.model}"; use agent.model.select() before step preparation`);
    }
    attempts.push({ provider: proposed.provider, model: proposed.model });
    if (!failModels.includes(`${proposed.provider}/${proposed.model}`)) {
      return { ok: true, attempts, finalRoute: { provider: proposed.provider, model: proposed.model } };
    }
    // 请求失败 → agent/request-error 瀑布（下游无官方 retry 策略 → undefined）
    const action = await ctx._hooks.get("agent/request-error")(
      {
        agent, turn, step, provider: proposed.provider,
        failure: { message: "boom", code: failCode },
        retryPolicy: undefined, signal: undefined,
      },
      async () => undefined,
    );
    if (action?.kind !== "retry") {
      return { ok: false, attempts, finalRoute: { provider: selection.provider, model: selection.model } };
    }
    // retry：同一个 selection 对象（若被插件改写，下一轮 seed 用新值）
  }
  return { ok: false, attempts, finalRoute: { provider: selection.provider, model: selection.model } };
}

async function turnStopping(ctx, agent, turn = 1) {
  const hook = ctx._hooks.get("agent/turn-stopping");
  if (hook) await hook({ agent, turn, signal: undefined });
}

test("接线: 单供应商池尽后交还原错误（池=2 个模型全挂 → 不再重复尝试）", async () => {
  const { ctx, internals } = fakeCtx({ catalog: { groups: GROUPS } });
  const agent = freshAgent({ provider: "wb", model: "cn:a" });
  await mod.apply(ctx, { providers: ["wb"] }, internals);
  const r = await runStep(ctx, { agent, failModels: ["wb/cn:a", "wb/cn:b"] });
  assert.equal(r.ok, false);
  assert.equal(r.attempts.length, 2);
});

test("接线: 单供应商失败 → 池内轮询直到成功（并 select 新模型）", async () => {
  const { ctx, internals } = fakeCtx({ catalog: { groups: GROUPS } });
  const agent = freshAgent({ provider: "wb", model: "cn:a" });
  await mod.apply(ctx, { providers: ["wb"] }, internals);
  const r = await runStep(ctx, { agent, failModels: ["wb/cn:a"] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.attempts, [
    { provider: "wb", model: "cn:a" },
    { provider: "wb", model: "cn:b" },
  ]);
  assert.deepEqual(agent.model.current(), { provider: "wb", model: "cn:b" });
});

test("接线: AUTH(401/403) 触发跨供应商故障转移", async () => {
  const { ctx, internals } = fakeCtx({ catalog: { groups: GROUPS } });
  const agent = freshAgent({ provider: "wb", model: "cn:a" });
  await mod.apply(ctx, { providers: ["wb", "agnes"] }, internals);
  const r = await runStep(ctx, {
    agent, failModels: ["wb/cn:a"], failCode: "AUTH",
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.attempts, [
    { provider: "wb", model: "cn:a" },
    { provider: "wb", model: "cn:b" },
  ]);
});

test("接线: 多供应商跨池转移", async () => {
  const { ctx, internals } = fakeCtx({ catalog: { groups: GROUPS } });
  const agent = freshAgent({ provider: "wb", model: "cn:a" });
  await mod.apply(ctx, { providers: ["wb", "agnes"] }, internals);
  const r = await runStep(ctx, {
    agent,
    failModels: ["wb/cn:a", "wb/cn:b", "agnes/agnes-1"],
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.attempts, [
    { provider: "wb", model: "cn:a" },
    { provider: "wb", model: "cn:b" },
    { provider: "agnes", model: "agnes-1" },
    { provider: "agnes", model: "agnes-2" },
  ]);
});

test("接线: 池尽交还原错误（重复失败同一池）", async () => {
  const { ctx, internals } = fakeCtx({ catalog: { groups: GROUPS } });
  const agent = freshAgent({ provider: "wb", model: "cn:a" });
  await mod.apply(ctx, { providers: ["wb"] }, internals);
  const r = await runStep(ctx, {
    agent,
    failModels: ["wb/cn:a", "wb/cn:b", "wb/cn:a"],
  });
  assert.equal(r.ok, false);
  assert.equal(r.attempts.length, 2);
});

test("接线: 不可重试 code 不干预", async () => {
  const { ctx, internals } = fakeCtx({ catalog: { groups: GROUPS } });
  await mod.apply(ctx, { providers: ["wb", "agnes"] }, internals);
  const agent = freshAgent({ provider: "wb", model: "cn:a" });
  const requestErrorHook = ctx._hooks.get("agent/request-error");
  const action = await requestErrorHook(
    { agent, provider: "wb", failure: { message: "x", code: "INVALID_CREDENTIAL" }, turn: 1, step: 1 },
    async () => undefined,
  );
  assert.equal(action, undefined);
});

test("接线: 未配池不干预", async () => {
  const { ctx, internals } = fakeCtx({ catalog: { groups: GROUPS } });
  await mod.apply(ctx, {}, internals);
  const agent = freshAgent({ provider: "wb", model: "cn:a" });
  const requestErrorHook = ctx._hooks.get("agent/request-error");
  const action = await requestErrorHook(
    { agent, provider: "wb", failure: { message: "x", code: "RATE_LIMIT" }, turn: 1, step: 1 },
    async () => undefined,
  );
  assert.equal(action, undefined);
});

test("接线: agent/request 不再改写路由（DSH 0.2.2 守卫；熔断中的路由也不在请求瀑布里改）", async () => {
  const { ctx, internals } = fakeCtx({ catalog: { groups: GROUPS } });
  await mod.apply(ctx, { providers: ["wb", "agnes"], failureThreshold: 1, circuitCooldownMs: 60000 }, internals);
  // 预置 wb/cn:a 熔断冷却
  const dir = path.join(process.env.DSH_HOME, "model-failover");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    providers: ["wb", "agnes"],
    circuits: { "wb/cn:a": { failures: 1, firstAt: Date.now(), lastAt: Date.now(), until: Date.now() + 60000, code: "RATE_LIMIT" } },
  }));
  mod.resetStateCacheForTest();
  const agent = freshAgent({ provider: "wb", model: "cn:a" });
  const resolved = await ctx._hooks.get("agent/request")(
    { agent, turn: 1, step: 1 },
    async () => ({ provider: "wb", model: "cn:a" }),
  );
  assert.deepEqual(resolved, { provider: "wb", model: "cn:a" });
});

test("接线: 缺少 pre-step 快照时返回原错误、不返回 retry（避免守卫把整轮判失败）", async () => {
  const { ctx, internals } = fakeCtx({ catalog: { groups: GROUPS } });
  await mod.apply(ctx, { providers: ["wb"] }, internals);
  const agent = freshAgent({ provider: "wb", model: "cn:a" });
  const action = await ctx._hooks.get("agent/request-error")(
    { agent, provider: "wb", failure: { message: "x", code: "RATE_LIMIT" }, turn: 1, step: 1 },
    async () => undefined,
  );
  assert.equal(action, undefined);
});

test("接线: 本步 selection 被冻结时交还原错误（不改写、不 retry）", async () => {
  const { ctx, internals } = fakeCtx({ catalog: { groups: GROUPS } });
  await mod.apply(ctx, { providers: ["wb"] }, internals);
  const agent = freshAgent({ provider: "wb", model: "cn:a" });
  const frozen = Object.freeze({ provider: "wb", model: "cn:a" });
  await ctx._hooks.get("agent/pre-step")(
    { agent, turn: 1, step: 1, modelSelection: frozen },
    async () => ({ kind: "enter", messages: [] }),
  );
  const action = await ctx._hooks.get("agent/request-error")(
    { agent, turn: 1, step: 1, provider: "wb", failure: { message: "x", code: "RATE_LIMIT" } },
    async () => undefined,
  );
  assert.equal(action, undefined);
});

test("接线: model_failover 工具 set/status/clear", async () => {
  const { ctx, internals } = fakeCtx({ catalog: { groups: GROUPS } });
  await mod.apply(ctx, {}, internals);
  const tool = ctx._tools.registered.find((t) => t.name === "model_failover");
  assert.ok(tool, "model_failover 工具应注册");
  const out1 = await tool.execute({ action: "set", providers: ["wb", "agnes"] });
  assert.match(out1, /✅ 运行时池已设置/);
  assert.match(out1, /候选模型 4 个/);
  const out2 = await tool.execute({ action: "status" });
  assert.match(out2, /wb → agnes/);
  const out3 = await tool.execute({ action: "clear" });
  assert.match(out3, /✅ 已清空/);
  const out4 = await tool.execute({ action: "status" });
  assert.match(out4, /未配置/);
});

test("接线: 运行时 set 的池立即生效", async () => {
  const { ctx, internals } = fakeCtx({ catalog: { groups: GROUPS } });
  const agent = freshAgent({ provider: "wb", model: "cn:a" });
  await mod.apply(ctx, {}, internals);
  const tool = ctx._tools.registered.find((t) => t.name === "model_failover");
  await tool.execute({ action: "set", providers: ["agnes"] });
  const r = await runStep(ctx, { agent, failModels: ["wb/cn:a"] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.attempts, [
    { provider: "wb", model: "cn:a" },
    { provider: "agnes", model: "agnes-1" },
  ]);
});

test("接线: sticky=false 时回合收尾（原模型已恢复）切回原模型", async () => {
  const { ctx, internals } = fakeCtx({ catalog: { groups: GROUPS } });
  const agent = freshAgent({ provider: "wb", model: "cn:a" });
  await mod.apply(ctx, { providers: ["wb", "agnes"], failureThreshold: 5 }, internals);
  const r = await runStep(ctx, { agent, failModels: ["wb/cn:a"], turn: 7, step: 2 });
  assert.equal(r.ok, true);
  assert.deepEqual(agent.model.current(), { provider: "wb", model: "cn:b" }, "失败转移后本回合内用新模型");
  await turnStopping(ctx, agent, 7);
  assert.deepEqual(agent.model.current(), { provider: "wb", model: "cn:a" }, "回合结束后原模型已恢复 → 切回");
});

test("接线: sticky=true 时回合结束后保持新模型", async () => {
  const { ctx, internals } = fakeCtx({ catalog: { groups: GROUPS } });
  const agent = freshAgent({ provider: "wb", model: "cn:a" });
  await mod.apply(ctx, { providers: ["wb", "agnes"], sticky: true }, internals);
  const r = await runStep(ctx, { agent, failModels: ["wb/cn:a"] });
  assert.equal(r.ok, true);
  await turnStopping(ctx, agent, 1);
  assert.deepEqual(agent.model.current(), { provider: "wb", model: "cn:b" });
});

test("接线: sticky=false 但原模型仍在熔断 → 回合结束保持候选；冷却过期后收尾切回", async () => {
  const { ctx, internals } = fakeCtx({ catalog: { groups: GROUPS } });
  const agent = freshAgent({ provider: "wb", model: "cn:a" });
  await mod.apply(ctx, { providers: ["wb", "agnes"], failureThreshold: 1, circuitCooldownMs: 600000 }, internals);
  const r = await runStep(ctx, { agent, failModels: ["wb/cn:a"] });
  assert.equal(r.ok, true);
  assert.deepEqual(agent.model.current(), { provider: "wb", model: "cn:b" });
  await turnStopping(ctx, agent, 1);
  assert.deepEqual(agent.model.current(), { provider: "wb", model: "cn:b" }, "原模型仍在冷却 → 不切回");
  // 模拟冷却到期
  const sf = path.join(process.env.DSH_HOME, "model-failover", "state.json");
  const st = JSON.parse(fs.readFileSync(sf, "utf8"));
  st.circuits["wb/cn:a"].until = Date.now() - 1000;
  fs.writeFileSync(sf, JSON.stringify(st));
  mod.resetStateCacheForTest();
  await turnStopping(ctx, agent, 2);
  assert.deepEqual(agent.model.current(), { provider: "wb", model: "cn:a" }, "冷却过期后收尾切回原模型");
});

test("接线: 用户已手动改选时回合收尾不覆盖", async () => {
  const { ctx, internals } = fakeCtx({ catalog: { groups: GROUPS } });
  const agent = freshAgent({ provider: "wb", model: "cn:a" });
  await mod.apply(ctx, { providers: ["wb", "agnes"], failureThreshold: 5 }, internals);
  const r = await runStep(ctx, { agent, failModels: ["wb/cn:a"] });
  assert.equal(r.ok, true);
  agent.model.select({ provider: "agnes", model: "agnes-1" }); // 用户/其它插件改选
  await turnStopping(ctx, agent, 1);
  assert.deepEqual(agent.model.current(), { provider: "agnes", model: "agnes-1" });
});

test("接线: 状态文件持久化（重启后快照兜底）", async () => {
  const home = process.env.DSH_HOME;
  const { ctx: ctx1, internals } = fakeCtx({ catalog: { groups: GROUPS } });
  await mod.apply(ctx1, {}, internals);
  const tool1 = ctx1._tools.registered.find((t) => t.name === "model_failover");
  await tool1.execute({ action: "set", providers: ["wb"] });
  // 模拟重启：新 ctx，无 catalog（sessionController 不可用）→ 快照兜底
  const { ctx: ctx2, internals: internals2 } = fakeCtx({});
  await mod.apply(ctx2, {}, internals2);
  const tool2 = ctx2._tools.registered.find((t) => t.name === "model_failover");
  const out = await tool2.execute({ action: "status" });
  assert.match(out, /wb/); // 快照里还有 wb 的模型
  const agent = freshAgent({ provider: "wb", model: "cn:a" });
  const r = await runStep(ctx2, { agent, failModels: ["wb/cn:a"] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.attempts, [
    { provider: "wb", model: "cn:a" },
    { provider: "wb", model: "cn:b" },
  ]);
  process.env.DSH_HOME = home;
});

// ---------------------------------------------------------------------------
// Web UI 路由（右下角面板后端）：status / set / clear / toggle
// ---------------------------------------------------------------------------
function fakeCtxWithWeb({ catalog } = {}) {
  const hooks = new Map();
  const routes = new Map();
  const tools = { registered: [], register(t) { this.registered.push(t); } };
  const fakeDefineTool = (spec) => ({ ...spec });
  const webServer = {
    register(route) { routes.set(route.path, route); },
  };
  const ctx = {
    on(name, fn) { hooks.set(name, fn); return () => {}; },
    inject(deps, fn) {
      // 同时满足 tools / webServer 两个 inject 块
      fn({
        get(key) {
          if (key === "tools") return tools;
          if (key === "webServer") return webServer;
          return undefined;
        },
      });
    },
    get(key) {
      if (key === "sessionController") {
        return { modelCatalog: catalog ? async () => catalog : undefined };
      }
      return undefined;
    },
    logger: { info() {}, warn() {} },
    _hooks: hooks,
    _routes: routes,
    _tools: tools,
  };
  return { ctx, internals: { defineTool: fakeDefineTool } };
}

function fakeRes() {
  return {
    status: 0,
    body: "",
    writeHead(code) { this.status = code; },
    end(s) { this.body = s; },
  };
}

async function callRoute(ctx, path, { method = "GET", body } = {}) {
  const route = ctx._routes.get(path);
  assert.ok(route, `route ${path} 应注册`);
  const req = {
    method,
    async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)); },
  };
  const res = fakeRes();
  await route.handler(req, res);
  return { status: res.status, json: JSON.parse(res.body || "{}") };
}

test("Web UI: status 返回目录/池/事件", async () => {
  const { ctx, internals } = fakeCtxWithWeb({ catalog: { groups: GROUPS } });
  await mod.apply(ctx, {}, internals);
  const { status, json } = await callRoute(ctx, "/api/model-failover/status");
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.deepEqual(json.providersCatalog.map((p) => p.id), ["wb", "agnes"]);
  assert.equal(json.providersCatalog[0].models, 2);
});

test("Web UI: set 生效并回传池", async () => {
  const { ctx, internals } = fakeCtxWithWeb({ catalog: { groups: GROUPS } });
  await mod.apply(ctx, {}, internals);
  const { status, json } = await callRoute(ctx, "/api/model-failover/set", { method: "POST", body: { providers: ["wb"] } });
  assert.equal(status, 200);
  assert.deepEqual(json.providers, ["wb"]);
  assert.deepEqual(json.pool, [
    { provider: "wb", model: "cn:a" },
    { provider: "wb", model: "cn:b" },
  ]);
  // 后续 status 读到的是同一份状态
  const snap = await callRoute(ctx, "/api/model-failover/status");
  assert.deepEqual(snap.json.providers, ["wb"]);
});

test("Web UI: toggle / clear", async () => {
  const { ctx, internals } = fakeCtxWithWeb({ catalog: { groups: GROUPS } });
  await mod.apply(ctx, {}, internals);
  const off = await callRoute(ctx, "/api/model-failover/toggle", { method: "POST", body: { enabled: false } });
  assert.equal(off.json.enabled, false);
  assert.equal(off.json.runtimeDisabled, true);
  const on = await callRoute(ctx, "/api/model-failover/toggle", { method: "POST", body: { enabled: true } });
  assert.equal(on.json.enabled, true);
  await callRoute(ctx, "/api/model-failover/set", { method: "POST", body: { providers: ["agnes"] } });
  const cleared = await callRoute(ctx, "/api/model-failover/clear", { method: "POST", body: {} });
  assert.deepEqual(cleared.json.providers, []);
  assert.deepEqual(cleared.json.pool, []);
});

test("Web UI: 非 POST 拒绝（405）", async () => {
  const { ctx, internals } = fakeCtxWithWeb({ catalog: { groups: GROUPS } });
  await mod.apply(ctx, {}, internals);
  const { status } = await callRoute(ctx, "/api/model-failover/set", { method: "GET" });
  assert.equal(status, 405);
});

// ---------------------------------------------------------------------------
// 熔断器（两级：模型级 + 供应商级）
// ---------------------------------------------------------------------------
test("熔断: 达到阈值后路由冷却且 status 可见（失败转移仍成功）", async () => {
  const { ctx, internals } = fakeCtxWithWeb({ catalog: { groups: GROUPS } });
  const agent = freshAgent({ provider: "wb", model: "cn:a" });
  await mod.apply(ctx, { providers: ["wb", "agnes"], failureThreshold: 1, circuitCooldownMs: 60000 }, internals);
  const r = await runStep(ctx, { agent, failModels: ["wb/cn:a"] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.attempts, [
    { provider: "wb", model: "cn:a" },
    { provider: "wb", model: "cn:b" },
  ]);
  const { json } = await callRoute(ctx, "/api/model-failover/status");
  assert.ok(json.circuits["wb/cn:a"], "wb/cn:a 应进入熔断");
  assert.ok(json.circuits["wb/cn:a"].until > json.now, "冷却时间应晚于现在");
});

test("熔断: 故障转移的候选跳过熔断冷却中的路由", async () => {
  const { ctx, internals } = fakeCtxWithWeb({ catalog: { groups: GROUPS } });
  await mod.apply(ctx, { providers: ["wb", "agnes"], failureThreshold: 1, circuitCooldownMs: 60000 }, internals);
  // 先让 wb/cn:b 熔断（第一步失败即开闸）
  const a1 = freshAgent({ provider: "wb", model: "cn:b" });
  const r1 = await runStep(ctx, { agent: a1, failModels: ["wb/cn:b"] });
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.attempts, [
    { provider: "wb", model: "cn:b" },
    { provider: "wb", model: "cn:a" },
  ]);
  // 换一个会话从 wb/cn:a 失败 → 候选 wb/cn:b 在熔断中，跳过它选 agnes/agnes-1
  const a2 = freshAgent({ provider: "wb", model: "cn:a" });
  const r2 = await runStep(ctx, { agent: a2, failModels: ["wb/cn:a"] });
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.attempts, [
    { provider: "wb", model: "cn:a" },
    { provider: "agnes", model: "agnes-1" },
  ]);
});

test("熔断: 冷却过期的记录不再阻塞候选选择", async () => {
  const { ctx, internals } = fakeCtxWithWeb({ catalog: { groups: GROUPS } });
  await mod.apply(ctx, { providers: ["wb"], failureThreshold: 2, circuitCooldownMs: 60000 }, internals);
  // 直接写一条已过期的熔断记录（wb/cn:b）
  fs.mkdirSync(path.join(process.env.DSH_HOME, "model-failover"), { recursive: true });
  fs.writeFileSync(path.join(process.env.DSH_HOME, "model-failover", "state.json"), JSON.stringify({
    providers: ["wb"],
    circuits: { "wb/cn:b": { failures: 2, firstAt: Date.now() - 120000, lastAt: Date.now() - 120000, until: Date.now() - 60000, code: "RATE_LIMIT" } },
  }));
  mod.resetStateCacheForTest();
  const agent = freshAgent({ provider: "wb", model: "cn:a" });
  const r = await runStep(ctx, { agent, failModels: ["wb/cn:a"] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.attempts, [
    { provider: "wb", model: "cn:a" },
    { provider: "wb", model: "cn:b" },
  ]);
});

test("平台级熔断: 同供应商多个模型熔断", async () => {
  const { ctx, internals } = fakeCtxWithWeb({ catalog: { groups: GROUPS } });
  const agent = freshAgent({ provider: "wb", model: "cn:a" });
  await mod.apply(ctx, { providers: ["wb"], failureThreshold: 1, providerThreshold: 2, circuitCooldownMs: 60000 }, internals);
  const r = await runStep(ctx, { agent, failModels: ["wb/cn:a", "wb/cn:b"] });
  assert.equal(r.ok, false);
  assert.equal(r.attempts.length, 2);
  const { json } = await callRoute(ctx, "/api/model-failover/status");
  assert.ok(json.circuits["wb/cn:a"] && json.circuits["wb/cn:b"], "两个模型都应熔断");
});

test("llm/stream: 成功 finish 记录今日可用", async () => {
  const { ctx, internals } = fakeCtxWithWeb({ catalog: { groups: GROUPS } });
  await mod.apply(ctx, { providers: ["wb"] }, internals);
  const llmHook = ctx._hooks.get("llm/stream");
  assert.ok(llmHook, "llm/stream 观察者应注册");
  const stream = llmHook({ provider: "wb", model: "cn:a" }, () => (async function* () {
    yield { type: "finish", reason: { kind: "stop" } };
  })());
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  assert.equal(chunks.length, 1);
  const { json } = await callRoute(ctx, "/api/model-failover/status");
  assert.ok(json.success["wb/cn:a"], "成功路由应标记可用");
});

test("llm/stream: 必须同步返回 AsyncIterable（否则上游 yield* next() 崩溃）", async () => {
  const { ctx, internals } = fakeCtxWithWeb({ catalog: { groups: GROUPS } });
  await mod.apply(ctx, { providers: ["wb"] }, internals);
  const llmHook = ctx._hooks.get("llm/stream");
  // 同步调用：监听器不得是 async 函数，否则返回 Promise；上游
  // dsh-session-checkpoint-policy 的 afterCheckpoint 会 `yield* next()`，
  // 对 Promise 做 yield* 抛 “yield* (intermediate value) is not async iterable”，整轮请求失败。
  const ret = llmHook({ provider: "wb", model: "cn:a" }, () => (async function* () {
    yield { type: "finish", reason: { kind: "stop" } };
  })());
  assert.equal(typeof ret?.then, "undefined", "llm/stream 监听器不能声明为 async");
  assert.equal(typeof ret?.[Symbol.asyncIterator], "function", "应直接返回 AsyncIterable");
  // 复刻 afterCheckpoint 的包装方式
  const wrapped = (async function* () { yield* ret; })();
  const chunks = [];
  for await (const c of wrapped) chunks.push(c);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].type, "finish");
});
