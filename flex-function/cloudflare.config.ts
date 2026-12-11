import { bindings, defineConfig, triggers } from "cf/config";
import routeConfig from "./routes.json" with { type: "json" };
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

declare const process: { env: Record<string, string | undefined> };

const fetchTriggers = routeConfig.routes.map((route) => {
  const pattern =
    route.type === "prefix"
      ? `${routeConfig.hostname}${route.path}*`
      : `${routeConfig.hostname}${route.path}`;
  return triggers.fetch({
    pattern,
    zone: routeConfig.zone,
  });
});

export default defineConfig({
  ...(process.env.CLOUDFLARE_ACCOUNT_ID
    ? { accountId: process.env.CLOUDFLARE_ACCOUNT_ID }
    : {}),
  worker: {
    name: "flex-function",
    entrypoint,
    compatibilityDate: "2026-12-10",
    observability: {
      enabled: true,
      traces: {
        enabled: true,
      },
    },
    env: {
      EXECUTION_ENV: bindings.text("cloudflare-worker"),
      ORIGIN_URL: bindings.text(
        process.env.ORIGIN_URL ?? "https://origin-flex.example.net"
      ),
    },
    triggers: fetchTriggers,
  },
});
