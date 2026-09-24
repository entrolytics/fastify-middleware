import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import { entrolyticsFastify } from "./index";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Fastify middleware", () => {
  it("tracks page views without persisting a visitor cookie or raw IP", async () => {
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
    expect(response.headers["set-cookie"]).toContain("entrolytics_sid=");
    expect(response.headers["set-cookie"]).toContain("Max-Age=1800");
    expect(response.headers["set-cookie"]).not.toContain("visitor");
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
    expect(request.headers).toMatchObject({
      "X-Forwarded-For": "203.0.113.7",
      "X-Forwarded-User-Agent": "Mozilla/5.0 (Macintosh) Safari/605.1.15",
    });
    expect(request.headers).not.toHaveProperty("User-Agent");

    await app.close();
  });
});
