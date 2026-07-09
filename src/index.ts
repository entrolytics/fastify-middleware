import { randomUUID } from "node:crypto";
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

const VISITOR_COOKIE_NAME = "entrolytics_vid";
const SESSION_COOKIE_NAME = "entrolytics_sid";
const VISITOR_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;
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
): {
  sessionId: string;
  visitorId: string;
} {
  const cookies = parseCookies(request.headers.cookie);
  const secure = requestProtocol(request) === "https";

  const visitorId = cookies[VISITOR_COOKIE_NAME] || randomUUID();
  const sessionId = cookies[SESSION_COOKIE_NAME] || randomUUID();

  if (!cookies[VISITOR_COOKIE_NAME]) {
    appendSetCookie(
      reply,
      buildCookie(VISITOR_COOKIE_NAME, visitorId, secure, VISITOR_COOKIE_MAX_AGE),
    );
  }

  appendSetCookie(
    reply,
    buildCookie(SESSION_COOKIE_NAME, sessionId, secure, SESSION_COOKIE_MAX_AGE),
  );

  return { sessionId, visitorId };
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
          ip: req.ip,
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

  const noopTrackingMethods: TrackingMethods = {
    track: async () => {},
    identify: async () => {},
    page: async () => {},
  };

  // Initial decoration with no-op implementation (replaced per-request in hook)
  fastify.decorateRequest("entrolytics", noopTrackingMethods);

  fastify.addHook("onRequest", async (request, reply) => {
    request.entrolyticsIds = getTrackingIds(request, reply);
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
    fastify.addHook("onRequest", async (request, _reply) => {
      trackEvent(request, "page", {
        page_name: request.url,
        referrer: request.headers.referer,
      }).catch((err) => {
        if (debug) {
          fastify.log.error({ err }, "[Entrolytics] Page view tracking failed");
        }
      });
    });
  }

  if (trackErrors) {
    fastify.addHook("onResponse", async (request, reply) => {
      if (reply.statusCode >= 400) {
        trackEvent(request, "error", {
          status_code: reply.statusCode,
          path: request.url,
        }).catch((err) => {
          if (debug) {
            fastify.log.error({ err }, "[Entrolytics] Error tracking failed");
          }
        });
      }
    });
  }
};

export default fp(entrolyticsPlugin, {
  fastify: ">=4.x",
  name: "@entrolytics/fastify-middleware",
});

export const entrolyticsFastify = entrolyticsPlugin;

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
