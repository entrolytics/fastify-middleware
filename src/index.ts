import { createHmac, randomUUID } from "node:crypto";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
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

function getTrackingIds(
  request: FastifyRequest,
  apiKey: string,
  websiteId: string,
  now: Date,
): {
  sessionId: string;
  visitorId: string;
} {
  return {
    sessionId: deriveSessionId(request, apiKey, websiteId, now),
    visitorId: deriveDailyVisitorId(request, apiKey, websiteId, now),
  };
}

function hmacUuid(apiKey: string, message: string): string {
  const digest = createHmac("sha256", apiKey).update(message).digest();
  digest[6] = (digest[6] & 0x0f) | 0x40;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * A site-scoped visitor id that rotates at midnight UTC, derived from the visitor's IP address and
 * user agent. The API identifies browser visitors the same way, with a daily keyed hash and no
 * cookie; the message matches the other Entrolytics server SDKs so one visitor gets one id.
 */
function deriveDailyVisitorId(
  request: FastifyRequest,
  apiKey: string,
  websiteId: string,
  now: Date,
): string {
  const day = now.toISOString().slice(0, 10);
  return hmacUuid(
    apiKey,
    `${websiteId}\0${day}\0${request.ip}\0${request.headers["user-agent"] ?? ""}`,
  );
}

const SESSION_WINDOW_MS = 30 * 60 * 1000;

/**
 * A session id for the visitor's 30-minute UTC window (starting on the hour and the half hour),
 * derived like the visitor id from the IP address and user agent, with no cookie. A visit that
 * crosses a window boundary counts as two sessions.
 */
function deriveSessionId(
  request: FastifyRequest,
  apiKey: string,
  websiteId: string,
  now: Date,
): string {
  const slot = new Date(Math.floor(now.getTime() / SESSION_WINDOW_MS) * SESSION_WINDOW_MS)
    .toISOString()
    .slice(0, 16);
  return hmacUuid(
    apiKey,
    `${websiteId}\0session\0${slot}\0${request.ip}\0${request.headers["user-agent"] ?? ""}`,
  );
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
        // The derived visitor id rotates daily; the random fallback has no defined lifetime.
        ...(req.entrolyticsIds && { visitorIdScope: "daily" }),
        url: `${requestProtocol(req)}://${requestHost(req)}${req.url}`,
        eventType: event === "page" ? "pageview" : event === "click" ? "click" : "custom_event",
        eventName: event,
        timestamp: new Date().toISOString(),
        properties: {
          ...properties,
          method: req.method,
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

      if (!response.ok) {
        req.log.error({ status: response.status }, "[Entrolytics] Tracking failed");
      }
    } catch (error) {
      req.log.error({ err: error }, "[Entrolytics] Tracking error");
    }
  };

  fastify.decorateRequest("entrolytics");

  fastify.addHook("onRequest", async (request) => {
    request.entrolyticsIds = getTrackingIds(request, apiKey, websiteId, new Date());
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
      // Not awaited, so the analytics round-trip never delays the response; trackEvent logs its
      // own failures and never rejects.
      void trackEvent(request, "page", {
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
