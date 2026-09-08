import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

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
});
