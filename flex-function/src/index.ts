const WORKER_VERSION = "1.0.1";

export interface Env {
  EXECUTION_ENV?: string;
  ORIGIN_URL?: string;
  ORIGIN?: {
    fetch(request: Request): Promise<Response>;
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const executionEnv = env.EXECUTION_ENV ?? "unknown";
    const url = new URL(request.url);

    if (url.pathname === "/health" || url.pathname === "/debug") {
      const cfInfo = (request as Request & { cf?: Record<string, unknown> }).cf;
      const body = {
        status: "ok",
        executionEnv,
        workerVersion: WORKER_VERSION,
        path: url.pathname,
        method: request.method,
        timestamp: new Date().toISOString(),
        clientIp:
          request.headers.get("cf-connecting-ip") ??
          request.headers.get("x-forwarded-for") ??
          null,
        httpProtocol: (cfInfo?.httpProtocol as string | undefined) ?? null,
        colo: (cfInfo?.colo as string | undefined) ?? null,
        cfRay: request.headers.get("cf-ray") ?? null,
      };
      return new Response(JSON.stringify(body, null, 2), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "x-execution-env": executionEnv,
          "x-worker-version": WORKER_VERSION,
        },
      });
    }

    const forwardHeaders = new Headers(request.headers);
    forwardHeaders.delete("host");
    forwardHeaders.set("x-execution-env", executionEnv);
    forwardHeaders.set("x-worker-version", WORKER_VERSION);

    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const startMs = Date.now();
    let upstreamResponse: Response;

    if (env.ORIGIN) {
      const upstreamReq = new Request(request.url, {
        method: request.method,
        headers: forwardHeaders,
        body: hasBody ? request.body : undefined,
        redirect: "manual",
      });
      upstreamResponse = await env.ORIGIN.fetch(upstreamReq);
    } else if (env.ORIGIN_URL) {
      const originBase = new URL(env.ORIGIN_URL);
      const targetUrl = new URL(url.pathname + url.search, originBase);
      const upstreamReq = new Request(targetUrl.toString(), {
        method: request.method,
        headers: forwardHeaders,
        body: hasBody ? request.body : undefined,
        redirect: "manual",
      });
      upstreamResponse = await fetch(upstreamReq);
    } else {
      return new Response(
        JSON.stringify({ error: "No ORIGIN or ORIGIN_URL configured" }),
        {
          status: 500,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "x-execution-env": executionEnv,
            "x-worker-version": WORKER_VERSION,
          },
        }
      );
    }

    const upstreamMs = Date.now() - startMs;
    const responseHeaders = new Headers(upstreamResponse.headers);
    responseHeaders.set("x-execution-env", executionEnv);
    responseHeaders.set("x-worker-version", WORKER_VERSION);
    responseHeaders.set("x-upstream-status", String(upstreamResponse.status));
    responseHeaders.set("x-upstream-ms", String(upstreamMs));

    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  },
};
