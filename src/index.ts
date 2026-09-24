import { createHmac, randomUUID } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";

export interface EntrolyticsConfig {
  endpoint: string;
  apiKey: string;
  websiteId: string;
  debug?: boolean;
  trackPageViews?: boolean;
  trackErrors?: boolean;
}

export interface TrackingMethods {
  track: (event: string, properties?: Record<string, unknown>) => Promise<void>;
  identify: (userId: string, traits?: Record<string, unknown>) => Promise<void>;
  page: (name?: string, properties?: Record<string, unknown>) => Promise<void>;
}

declare module "fastify" {
  interface FastifyRequest {
    entrolytics: TrackingMethods;
    entrolyticsIds?: {
      sessionId: string;
      visitorId: string;
    };
  }
}

const SESSION_COOKIE_NAME = "entrolytics_sid";
const SESSION_COOKIE_MAX_AGE = 60 * 30;

function parseCookies(header?: string): Record<string, string> {
  if (!header) {
    return {};
  }

  return header.split(";").reduce<Record<string, string>>((cookies, part) => {
    const [rawKey, ...rawValue] = part.trim().split("=");
    if (!rawKey || rawValue.length === 0) {
      return cookies;
    }

    cookies[rawKey] = decodeURIComponent(rawValue.join("="));
    return cookies;
  }, {});
}

function appendSetCookie(reply: FastifyReply, cookie: string): void {
  const existing = reply.getHeader("set-cookie");

  if (Array.isArray(existing)) {
    reply.header("set-cookie", [...existing.map(String), cookie]);
    return;
  }

  if (typeof existing === "string") {
    reply.header("set-cookie", [existing, cookie]);
    return;
  }

  reply.header("set-cookie", cookie);
}

function buildCookie(name: string, value: string, secure: boolean, maxAge?: number): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "SameSite=Lax"];
  if (typeof maxAge === "number") {
    parts.push(`Max-Age=${maxAge}`);
  }
  if (secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function getTrackingIds(
  request: FastifyRequest,
  reply: FastifyReply,
  apiKey: string,
  websiteId: string,
): {
  sessionId: string;
  visitorId: string;
} {
  const cookies = parseCookies(request.headers.cookie);
  const secure = requestProtocol(request) === "https";

  const sessionId = cookies[SESSION_COOKIE_NAME] || randomUUID();
  const visitorId = deriveDailyVisitorId(request, apiKey, websiteId);

  appendSetCookie(
    reply,
    buildCookie(SESSION_COOKIE_NAME, sessionId, secure, SESSION_COOKIE_MAX_AGE),
  );

  return { sessionId, visitorId };
}

/**
 * A site-scoped visitor id that rotates at midnight UTC, derived from the visitor's IP address and
 * user agent. The API identifies browser visitors the same way, with a daily keyed hash and no
 * cookie; the message matches the other Entrolytics server SDKs so one visitor gets one id.
 */
function deriveDailyVisitorId(request: FastifyRequest, apiKey: string, websiteId: string): string {
  const day = new Date().toISOString().slice(0, 10);
  const digest = createHmac("sha256", apiKey)
    .update(`${websiteId}\0${day}\0${request.ip}\0${request.headers["user-agent"] ?? ""}`)
    .digest();
  digest[6] = (digest[6] & 0x0f) | 0x40;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const entrolyticsPlugin: FastifyPluginAsync<EntrolyticsConfig> = async (fastify, options) => {
  const {
    endpoint,
    apiKey,
    websiteId,
    debug = false,
    trackPageViews = true,
    trackErrors = true,
  } = options;

  const trackEvent = async (
    req: FastifyRequest,
    event: string,
    properties?: Record<string, unknown>,
  ): Promise<void> => {
    try {
      const payload = {
        websiteId,
        eventId: randomUUID(),
        sessionId: req.entrolyticsIds?.sessionId ?? randomUUID(),
        visitorId: req.entrolyticsIds?.visitorId ?? randomUUID(),
        url: `${requestProtocol(req)}://${requestHost(req)}${req.url}`,
        eventType: event === "page" ? "pageview" : event === "click" ? "click" : "custom_event",
        eventName: event,
        timestamp: new Date().toISOString(),
        properties: {
          ...properties,
          method: req.method,
          user_agent: req.headers["user-agent"],
          framework: "fastify",
        },
      };

      if (debug) {
        fastify.log.info({ payload }, "[Entrolytics] Tracking event");
      }

      const response = await fetch(`${endpoint}/collect`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": apiKey,
          // The API attributes and bot-screens the visitor only from these headers.
          ...(req.headers["user-agent"] && { "X-Forwarded-User-Agent": req.headers["user-agent"] }),
          "X-Forwarded-For": req.ip,
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok && debug) {
        fastify.log.error({ status: response.status }, "[Entrolytics] Tracking failed");
      }
    } catch (error) {
      if (debug) {
        fastify.log.error({ error }, "[Entrolytics] Tracking error");
      }
    }
  };

  fastify.decorateRequest("entrolytics");

  fastify.addHook("onRequest", async (request, reply) => {
    request.entrolyticsIds = getTrackingIds(request, reply, apiKey, websiteId);
    request.entrolytics = {
      track: (event: string, properties?: Record<string, unknown>) =>
        trackEvent(request, event, properties),
      identify: async (userId: string, traits?: Record<string, unknown>) => {
        await trackEvent(request, "identify", { userId, ...traits });
      },
      page: async (name?: string, properties?: Record<string, unknown>) => {
        await trackEvent(request, "page", { page_name: name, ...properties });
      },
    };
  });

  if (trackPageViews) {
    fastify.addHook("onRequest", async (request) => {
      await trackEvent(request, "page", {
        page_name: request.url,
        referrer: request.headers.referer,
      });
    });
  }

  if (trackErrors) {
    fastify.addHook("onResponse", async (request, reply) => {
      if (reply.statusCode >= 400) {
        await trackEvent(request, "error", {
          status_code: reply.statusCode,
          path: request.url,
        });
      }
    });
  }
};

const entrolyticsFastifyPlugin: FastifyPluginAsync<EntrolyticsConfig> = fp(entrolyticsPlugin, {
  fastify: ">=5.8.5",
  name: "@entrolytics/fastify-middleware",
});

export default entrolyticsFastifyPlugin;

export const entrolyticsFastify: FastifyPluginAsync<EntrolyticsConfig> = entrolyticsPlugin;

function requestProtocol(req: FastifyRequest): string {
  const forwardedProto = req.headers["x-forwarded-proto"];
  if (typeof forwardedProto === "string" && forwardedProto.length > 0) {
    return forwardedProto.split(",")[0]?.trim() || "https";
  }

  return req.protocol || "https";
}

function requestHost(req: FastifyRequest): string {
  const host = req.headers.host;
  if (typeof host === "string" && host.length > 0) {
    return host;
  }

  return "localhost";
}
