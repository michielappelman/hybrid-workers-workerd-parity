# Solution Description: Hybrid Active-Active Edge Compute with Cloudflare Workers & On-Prem `workerd`

> **Audience:** Solutions Architects, Enterprise Architects, and Customer Engineering teams evaluating a hybrid active-active architecture that runs identical edge logic on Cloudflare Workers and customer-managed infrastructure.

---

## 1. Executive Summary

Organizations operating latency-sensitive, high-availability workloads (such as payments, APIs, and financial gateways) often require **active-active traffic splitting** across Cloudflare's global network and their own on-premises data centers. Historically, running custom request-processing logic at the edge meant maintaining two separate implementations—one for the CDN/edge provider and a second in on-prem proxies or microservices—creating feature drift, double testing effort, and operational risk during traffic shifts.

This reference architecture proves **true code and runtime parity** by executing a **single TypeScript codebase** on both:
1. **Cloudflare Workers** at the global edge, and
2. **`workerd`** (Cloudflare's open-source Workers runtime) inside the customer's on-prem Kubernetes cluster.

Both execution paths enforce identical request/response behavior, emit consistent observability headers, and forward traffic to the same origin application—eliminating logic drift while preserving full on-prem independence.

---

### 2.1 Dual Active-Active Traffic Paths (Default Direct-to-Origin + Selective Worker Routes)

In typical enterprise deployments, **most HTTP traffic goes directly to the origin application**, and only specific paths (for example `/api/payments/*`, `/flex/*`, `/health`) execute edge Worker logic. Public authoritative DNS publishes both the Cloudflare edge IP and the on-prem ingress IP for the public hostname:

| Traffic Class | Path | Ingress | Worker Runtime | Backend |
|---|---|---|---|---|
| **Direct-to-Origin (default)** | Cloudflare | Cloudflare Edge / WAF | *Bypassed* | On-prem Application via HAProxy |
| **Direct-to-Origin (default)** | On-Prem | HAProxy (`:443`) | *Bypassed* | On-prem Application directly |
| **Worker-Routed (`routes.json`)** | Cloudflare | Cloudflare Edge / WAF | Cloudflare Worker (`X-Execution-Env: cloudflare-worker`) → `origin-flex.*:443` | On-prem Application (bypasses `workerd`) |
| **Worker-Routed (`routes.json`)** | On-Prem | HAProxy (`:443`, map match) | On-prem `workerd` (`X-Execution-Env: onprem-workerd`) | On-prem Application |

### 2.2 Single-Source-of-Truth Route Parity (`routes.json` → Cloudflare Triggers & HAProxy Maps)

To prevent route drift between Cloudflare and on-prem HAProxy, Worker-routed paths are declared once in `flex-function/routes.json` using a portable subset (`exact` and `prefix` paths, both case-sensitive and query-string-agnostic on both platforms):

- **Cloudflare (`cloudflare.config.ts`):** Imports `routes.json` directly and maps each entry to `triggers.fetch({ pattern, zone })` (`exact` → `<host><path>`, `prefix` → `<host><path>*`). Unmatched paths never invoke the Worker.
- **On-Prem HAProxy (`k8s/haproxy.yaml`):** `scripts/generate-haproxy-maps.mjs` compiles `routes.json` into two HAProxy map files (`worker-exact.map` and `worker-prefix.map`) mounted via the `haproxy-routes` ConfigMap. HAProxy routes `flex-function.*` to `workerd_be` only when `path,map(...)` or `path,map_beg(...)` matches; `default_backend` is `origin_app_be`.
- **Why HAProxy ACLs/Maps Instead of Routing All Traffic to `workerd`:** Bypass traffic incurs zero extra HTTP hop or V8 isolate overhead, and a `workerd` outage does not affect non-Worker routes.

### 2.3 Path Isolation & Loop Prevention

A critical design requirement in hybrid active-active setups is ensuring that **a failure in the on-prem Worker tier does not impact Cloudflare-routed traffic**, and that Cloudflare's origin fetch never loops back into `workerd`:

- **Dedicated Origin Hostname:** Cloudflare Workers connects directly over HTTPS to a DNS-only origin hostname (`origin-flex.*`) pointing to the on-prem load balancer.
- **SNI & Host-Based Routing at HAProxy:**
  - `Host: origin-flex.*` → always routes directly to `application`, bypassing `workerd`.
  - `Host: flex-function.*` + match in `worker-{exact,prefix}.map` → routes to `workerd` → `application`.
  - `Host: flex-function.*` (all other paths) → routes directly to `application`.
- **Defense in Depth for Production:** Add a Cloudflare Origin Rule rewriting the origin `Host`/SNI header to `origin-flex.*` for proxied bypass traffic so Cloudflare-routed requests can never hit on-prem `workerd`, even briefly during a route rollout.
- **Verified Fault Isolation:** Scaling the on-prem `workerd` deployment to zero causes direct on-prem Worker-routed requests to return `503`, while Cloudflare-routed requests and on-prem direct-to-origin requests continue returning `200 OK`.

---

## 3. Single Codebase, Dual Runtime Abstraction

The shared Worker (`flex-function/src/index.ts`) requires **zero conditional branching on platform internals** and uses standard WinterCG / Web Fetch APIs (`Request`, `Response`, `Headers`, `URL`). The only environment difference is cleanly injected through standard Worker bindings:

| Capability | Cloudflare Workers (`cloudflare.config.ts`) | On-Prem `workerd` (`workerd/config.capnp`) |
|---|---|---|
| **Runtime Identifier** | `EXECUTION_ENV = "cloudflare-worker"` (`bindings.text`) | `EXECUTION_ENV = "onprem-workerd"` (Cap'n Proto text binding) |
| **Origin Upstream** | `ORIGIN_URL = "https://origin-flex.example.net"` (`fetch()`) | `ORIGIN` external HTTP service binding (`application.default.svc.cluster.local:8080`) |
| **Build Artifact** | `@cloudflare/vite-plugin` via `cf deploy` | Single ESM bundle (`dist/worker.js`) via `esbuild` |
| **Deployment** | `cf deploy` (Cloudflare API) | Kubernetes ConfigMap + rolling restart (or immutable container image in production) |

### Observability Parity

Both runtimes inject identical diagnostic headers on every response and forwarded request:
- `X-Execution-Env`: identifies which runtime executed the request (`cloudflare-worker` vs `onprem-workerd`).
- `X-Worker-Version`: confirms code parity across both environments after every release.
- `X-Upstream-Status` & `X-Upstream-Ms`: reports origin HTTP status and latency from the Worker's perspective.
- `/health` & `/debug`: lightweight local endpoints handled directly inside the Worker without touching the origin.

---

## 4. Key Engineering Findings from the PoC

The following practical lessons were validated during implementation and should be factored into customer architecture designs:

1. **Module Export Discipline in `workerd`:**
   `workerd` validates every named export of a Worker entrypoint module and expects named exports to be Worker handlers or RPC entrypoints (`ExportedHandler` / `WorkerEntrypoint`). Exporting plain constants (such as `export const WORKER_VERSION = "..."`) succeeds in some bundlers but throws `TypeError: Incorrect type for map entry` in `workerd`. Keep non-handler constants module-private.
2. **System CA Certificates for `workerd`:**
   When running `workerd` in minimal container images (e.g., `debian:trixie-slim` or distroless), `workerd` requires a populated system CA trust store at `/etc/ssl/certs` at startup—even when only using plain HTTP service bindings—otherwise TLS initialization fails. Mount `/etc/ssl/certs` or bake `ca-certificates` into the image.
3. **Kubernetes `hostNetwork` DNS Resolution:**
   If the on-prem ingress (HAProxy) runs with `hostNetwork: true` to bind `:443` directly, set `dnsPolicy: ClusterFirstWithHostNet` and configure dynamic `resolvers` (`parse-resolv-conf`) so HAProxy resolves in-cluster Kubernetes Services (`workerd.default.svc.cluster.local`, `application.default.svc.cluster.local`) cleanly across pod restarts.
4. **TLS Certificate Issuance in Split-DNS Active-Active Setups:**
   When the public hostname resolves to both Cloudflare and on-prem IPs simultaneously, HTTP-01 and TLS-ALPN-01 ACME challenges for the public hostname are unreliable because CA multi-perspective validation may hit Cloudflare's IP. **DNS-01 with CNAME delegation** (`_acme-challenge.<public-host>` → `_acme-challenge.<automation-zone>`) solves this cleanly and enables fully automated certificate renewal without exposing primary DNS credentials to the on-prem cluster.
5. **Typed Cloudflare Configuration (`cf` CLI):**
   Using `cloudflare.config.ts` with `cf deploy` and `@cloudflare/vite-plugin` provides strongly typed bindings, triggers, and built-in Workers Logs + Traces (`observability.enabled` & `observability.traces.enabled`).
## 5. Verification Summary (PoC Evidence)

| Path | Expected Behavior | Cloudflare (`<CF_EDGE_IP>`) | On-Prem (`<ONPREM_IP>`) |
|---|---|---|---|
| `/` | Direct-to-origin (bypass Worker) | `HTTP/2 200`, no `X-Execution-Env`, `application` pod | `HTTP/2 200`, no `X-Execution-Env`, `application` pod |
| `/direct/order` | Direct-to-origin (bypass Worker) | `HTTP/2 200`, no `X-Execution-Env`, `application` pod | `HTTP/2 200`, no `X-Execution-Env`, `application` pod |
| `/health` | Exact Worker route (local response) | `HTTP/2 200`, `cloudflare-worker`, `v1.0.1` | `HTTP/2 200`, `onprem-workerd`, `v1.0.1` |
| `/api/payments/authorize` | Prefix Worker route → origin | `HTTP/2 200`, `cloudflare-worker`, `v1.0.1`, `application` pod | `HTTP/2 200`, `onprem-workerd`, `v1.0.1`, `application` pod |
| `/flex/demo` | Prefix Worker route → origin | `HTTP/2 200`, `cloudflare-worker`, `v1.0.1`, `application` pod | `HTTP/2 200`, `onprem-workerd`, `v1.0.1`, `application` pod |
| **Version Parity** | Bump `1.0.0` → `1.0.1` (`cf deploy` + `deploy:onprem`) | `X-Worker-Version: 1.0.1` | `X-Worker-Version: 1.0.1` |
| **Fault Isolation** | Scale `workerd` to `0` | Stays `200` via `origin-flex.*` | Worker routes return `503`; direct routes stay `200` |

---

## 6. Production Hardening Roadmap (PoC → Production)

To take this pattern from PoC to customer production:

- **Origin Security:** Enable **Authenticated Origin Pulls (AOP)** / mTLS on the `origin-flex.*` HAProxy frontend and restrict `origin-flex.*` ingress to Cloudflare IP ranges so only Cloudflare Workers can bypass `workerd`.
- **Immutable Artifacts & CI/CD:** Build a single CI pipeline that runs unit/integration tests once, deploys to Cloudflare via `cf deploy` (with staged rollouts / versions), and builds a versioned OCI container image embedding `workerd` + `dist/worker.js` + `config.capnp` for GitOps rollout on-prem.
- **High Availability & Networking:** Replace single-node `k3s` and ephemeral VM IPs with multi-replica Kubernetes Deployments (`PodDisruptionBudget`, HPA), static/Anycast on-prem VIPs (BGP/MetalLB or hardware LB), and automated certificate renewal (`cert-manager` with DNS-01).
- **State & Bindings Parity:** Where Workers require KV, caching, or rate-limiting state, abstract storage behind standard interfaces (e.g., Cloudflare KV/R2 at the edge, Redis/S3-compatible backing services bound into `workerd` on-prem) or keep edge Workers stateless and delegate state to regional origins.
- **Unified Telemetry:** Export Cloudflare Workers Logs/Traces (Logpush / OTLP) alongside on-prem `workerd` and HAProxy structured logs into the customer's central SIEM/APM, correlating requests via `X-Request-Id` / `CF-Ray` and `X-Execution-Env`.
