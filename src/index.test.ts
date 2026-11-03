import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import { entrolyticsFastify } from "./index";

const websiteId = "6f1c7c8e-5d3b-4f5a-9d1e-2b6f0c9a7e41";
const browser = "Mozilla/5.0 (Macintosh) Safari/605.1.15";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function collectedBody([, request]: Parameters<typeof fetch>): Record<string, unknown> {
  if (typeof request?.body !== "string") throw new Error("Expected a JSON request body");
  return JSON.parse(request.body) as Record<string, unknown>;
}

describe("Fastify middleware", () => {
  it("tracks page views without setting a cookie or sending the raw IP", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", fetchFn);
    const app = Fastify();
    await app.register(entrolyticsFastify, {
      apiKey: "server-secret",
      endpoint: "https://api.example.test",
      websiteId: "website-id",
    });
    app.get("/hello", async () => ({ ok: true }));

    const response = await app.inject({
      headers: { "user-agent": "test-agent" },
      method: "GET",
      url: "/hello",
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["set-cookie"]).toBeUndefined();
    const [, request] = fetchFn.mock.calls[0]!;
    if (typeof request?.body !== "string") throw new Error("Expected a JSON request body");
    const payload: unknown = JSON.parse(request.body);
    expect(payload).toMatchObject({ eventType: "pageview", websiteId: "website-id" });
    expect(payload).not.toHaveProperty("properties.ip");
    expect(payload).toHaveProperty("visitorId");

    await app.close();
  });

  it("derives the visitor id like the other server SDKs and forwards the visitor", async () => {
    vi.useFakeTimers({ now: new Date("2026-09-24T08:00:00Z"), toFake: ["Date"] });
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", fetchFn);
    const app = Fastify();
    await app.register(entrolyticsFastify, {
      apiKey: "ent_test",
      endpoint: "https://api.example.test",
      trackErrors: false,
      websiteId: "6f1c7c8e-5d3b-4f5a-9d1e-2b6f0c9a7e41",
    });
    app.get("/hello", async () => ({ ok: true }));

    await app.inject({
      headers: { "user-agent": "Mozilla/5.0 (Macintosh) Safari/605.1.15" },
      method: "GET",
      remoteAddress: "203.0.113.7",
      url: "/hello",
    });
    vi.useRealTimers();

    const [, request] = fetchFn.mock.calls[0]!;
    if (typeof request?.body !== "string") throw new Error("Expected a JSON request body");
    const payload: unknown = JSON.parse(request.body);
    // Same inputs as the Next.js and Python SDKs' deriveVisitorId / _derive_visitor_id.
    expect(payload).toHaveProperty("visitorId", "cb36ddfc-3c30-41b4-8d6a-f3928d890509");
    // The derived id rotates daily, so the API's retention report does not count it.
    expect(payload).toHaveProperty("visitorIdScope", "daily");
    expect(request.headers).toMatchObject({
      "X-Forwarded-For": "203.0.113.7",
      "X-Forwarded-User-Agent": "Mozilla/5.0 (Macintosh) Safari/605.1.15",
    });
    expect(request.headers).not.toHaveProperty("User-Agent");

    await app.close();
  });

  it("keeps the raw IP and user agent out of event properties", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", fetchFn);
    const app = Fastify();
    await app.register(entrolyticsFastify, {
      apiKey: "ent_test",
      endpoint: "https://api.example.test",
      trackErrors: false,
      trackPageViews: false,
      websiteId,
    });
    app.get("/signup", async (request) => {
      await request.entrolytics.track("signup", { plan: "pro" });
      return { ok: true };
    });

    await app.inject({
      headers: { "user-agent": browser },
      method: "GET",
      remoteAddress: "203.0.113.7",
      url: "/signup",
    });

    const body = collectedBody(fetchFn.mock.calls[0]!);
    expect(body.properties).toEqual({ framework: "fastify", method: "GET", plan: "pro" });
    expect(JSON.stringify(body.properties)).not.toContain(browser);
    expect(JSON.stringify(body.properties)).not.toContain("203.0.113.7");

    await app.close();
  });

  it("derives one session per visitor per half hour like the other server SDKs", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", fetchFn);
    const app = Fastify();
    await app.register(entrolyticsFastify, {
      apiKey: "ent_test",
      endpoint: "https://api.example.test",
      trackErrors: false,
      websiteId,
    });
    app.get("/hello", async () => ({ ok: true }));

    for (const time of [
      "2026-09-24T14:30:00Z",
      "2026-09-24T14:47:00Z",
      "2026-09-24T14:59:59Z",
      "2026-09-24T15:00:00Z",
    ]) {
      vi.setSystemTime(new Date(time));
      await app.inject({
        headers: { "user-agent": browser },
        method: "GET",
        remoteAddress: "203.0.113.7",
        url: "/hello",
      });
    }
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(4));

    const bodies = fetchFn.mock.calls.map(collectedBody);
    expect(bodies.map((body) => body.sessionId)).toEqual([
      "6e75928f-813d-49ee-a4dc-5d2e299d7eb2",
      "6e75928f-813d-49ee-a4dc-5d2e299d7eb2",
      "6e75928f-813d-49ee-a4dc-5d2e299d7eb2",
      "f656564a-ee6c-4cc1-8309-0b69c73bfd3d",
    ]);
    expect(bodies[0]).toHaveProperty("visitorId", "cb36ddfc-3c30-41b4-8d6a-f3928d890509");

    await app.close();
  });

  it("responds before a slow collect endpoint answers", async () => {
    let answerCollect = (): void => {};
    const fetchFn = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve) => {
          answerCollect = () => resolve(new Response(null, { status: 202 }));
        }),
    );
    vi.stubGlobal("fetch", fetchFn);
    const app = Fastify();
    await app.register(entrolyticsFastify, {
      apiKey: "ent_test",
      endpoint: "https://api.example.test",
      websiteId,
    });
    app.get("/hello", async () => ({ ok: true }));

    const outcome = await Promise.race([
      app.inject({ method: "GET", url: "/hello" }).then((response) => response.statusCode),
      new Promise((resolve) => setTimeout(() => resolve("still waiting on collect"), 1000)),
    ]);

    expect(outcome).toBe(200);
    expect(fetchFn).toHaveBeenCalledOnce();
    answerCollect();
    await app.close();
  });

  it("logs a failed collect through the request logger", async () => {
    const lines: Record<string, unknown>[] = [];
    const stream = { write: (line: string) => lines.push(JSON.parse(line)) };
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockRejectedValueOnce(new TypeError("fetch failed"))
        .mockResolvedValueOnce(new Response(null, { status: 503 })),
    );
    const app = Fastify({ logger: { level: "error", stream } });
    await app.register(entrolyticsFastify, {
      apiKey: "ent_test",
      endpoint: "https://api.example.test",
      websiteId,
    });
    app.get("/hello", async () => ({ ok: true }));

    const first = await app.inject({ method: "GET", url: "/hello" });
    await app.inject({ method: "GET", url: "/hello" });

    expect(first.statusCode).toBe(200);
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    expect(lines[0]).toMatchObject({
      err: { message: "fetch failed" },
      msg: "[Entrolytics] Tracking error",
      reqId: expect.any(String),
    });
    expect(lines[1]).toMatchObject({ msg: "[Entrolytics] Tracking failed", status: 503 });

    await app.close();
  });
});
