# Changelog

## [Unreleased]

## [3.0.4] - 2026-12-10

### Changed

- Dependencies updated to their latest releases; built and released with pnpm 12.29.0.

### Removed

- Automated test suite and the Vitest dev dependency.

## [3.0.3] - 2026-11-26

### Changed

- Built and released with pnpm 12.24.0. No code changes.

## [3.0.2] - 2026-11-26

### Fixed

- Every tracked response waited for the page view's `/collect` round-trip in the `onRequest` hook.
  The page view is now sent without delaying the response.
- A failed send was logged only with `debug: true` and otherwise swallowed. It is now always logged
  at error level through `request.log`.
- The session id came from an `entrolytics_sid` cookie the plugin set on every response, and a
  request without it started a new session. The session id is now derived from the visitor's IP
  address and user agent per 30-minute UTC window, cookieless like the visitor id, and the plugin
  no longer sets a cookie.
- Every event sent the visitor's raw user agent in `properties.user_agent`, storing it with the
  event's custom properties. It is no longer sent there; the API still receives it in
  `X-Forwarded-User-Agent` for attribution and bot screening.
- Events did not say how long their `visitorId` identifies the visitor, so the API's retention
  report, which counts only persistent visitor ids, could not use them. They now send
  `visitorIdScope: "daily"` for the id derived from the IP address and user agent.

[Unreleased]: https://github.com/entrolytics/fastify-middleware/compare/v3.0.4...HEAD
[3.0.4]: https://github.com/entrolytics/fastify-middleware/compare/v3.0.3...v3.0.4
[3.0.3]: https://github.com/entrolytics/fastify-middleware/compare/v3.0.2...v3.0.3
[3.0.2]: https://github.com/entrolytics/fastify-middleware/releases/tag/v3.0.2
