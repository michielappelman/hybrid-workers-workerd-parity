# Hybrid Active-Active Worker Parity Demo (`flex-function`)

Reference implementation demonstrating **feature and routing parity** for a single TypeScript Worker codebase running simultaneously on **Cloudflare Workers** and **on-prem `workerd`** (Kubernetes / `k3s`), where **most traffic goes directly to the origin application** and only specific paths declared in `flex-function/routes.json` invoke the Worker.

## Architecture

```mermaid
flowchart LR
    Client[Client]
    DNS[Authoritative DNS<br/>flex-function.example.com<br/>A <CF_EDGE_IP> / A <ONPREM_IP>]

    Client -- DNS lookup --> DNS

    subgraph CF[Cloudflare — Partial or Full Zone]
        Edge[CDN / WAF<br/><CF_EDGE_IP>:443]
        CFWorker[Cloudflare Worker<br/>X-Execution-Env: cloudflare-worker]
        Edge -- "Worker routes (routes.json)" --> CFWorker
    end

    subgraph OnPrem[On-Prem Kubernetes / k3s Cluster]
        HAProxy[HAProxy :443<br/>TLS SNI + Map Path Routing]
        Workerd[workerd :8080<br/>X-Execution-Env: onprem-workerd]
        App[Application :8080<br/>Echo / Mock Service]

        HAProxy -- "flex-function.example.com + worker-{exact,prefix}.map" --> Workerd
        Workerd --> App
        HAProxy -- "All other paths & origin-flex.example.net<br/>(direct-to-origin, bypasses workerd)" --> App
    end

    Repo[Shared Worker + routes.json<br/>flex-function/]

    Client -- "<CF_EDGE_IP>:443" --> Edge
    Client -- "<ONPREM_IP>:443" --> HAProxy
    Edge -- "Non-Worker paths (direct pass-through)" --> HAProxy
    CFWorker -- "Direct HTTPS to origin-flex.example.net:443" --> HAProxy
    Repo -. "cf deploy (triggers)" .-> CFWorker
    Repo -. "esbuild + HAProxy maps + k8s ConfigMaps" .-> Workerd
```

### Selective Path Routing (Single Source of Truth)
`flex-function/routes.json` defines the `exact` and `prefix` paths that invoke the Worker:
- **Worker-routed paths:** `/health`, `/debug`, `/api/payments/*`, `/flex/*` → execute in `cloudflare-worker` (on `<CF_EDGE_IP>`) or `onprem-workerd` (on `<ONPREM_IP>`).
- **Direct-to-origin paths:** `/` and all other paths → bypass the Worker completely on both Cloudflare and on-prem HAProxy, hitting `application:8080` directly (no `X-Execution-Env` header).

`flex-function/cloudflare.config.ts` imports `routes.json` directly to generate Cloudflare Worker `triggers.fetch(...)` routes, while `flex-function/scripts/generate-haproxy-maps.mjs` generates `worker-exact.map` and `worker-prefix.map` mounted into HAProxy via the `haproxy-routes` ConfigMap.

## Repository Layout

| Path | Purpose |
|---|---|
| `flex-function/routes.json` | Single source of truth for Worker-routed paths (`exact` & `prefix`) |
| `flex-function/scripts/generate-haproxy-maps.mjs` | Generates `dist/worker-{exact,prefix}.map` from `routes.json` |
| `flex-function/src/index.ts` | Shared Worker logic (upstream forwarding, observability headers) |
| `flex-function/cloudflare.config.ts` | Typed `cf` CLI config deriving Worker triggers from `routes.json` |
| `flex-function/vite.config.ts` | `@cloudflare/vite-plugin` build integration for `cf deploy` |
| `flex-function/workerd/config.capnp` | On-prem `workerd` runtime configuration (`ORIGIN` binding + `EXECUTION_ENV`) |
| `k8s/application.yaml` | Lightweight HTTP echo backend (`ClusterIP` `:8080`) |
| `k8s/workerd.yaml` | On-prem `workerd` Deployment & Service (`ClusterIP` `:8080`) |
| `k8s/haproxy.yaml` | HAProxy 3.0 edge router (`hostNetwork: true`, `:443`, SNI TLS, map-based path routing) |
| `docs/SOLUTION_DESCRIPTION.md` | Customer-facing solution description & production hardening guide |
| `AGENTS.md` | Operational guide and invariants for AI coding agents |

## Getting Started

### Prerequisites
- Node.js 22.18+ and the Cloudflare [`cf` CLI](https://developers.cloudflare.com/cf/) (`npm i -g cf && cf auth login`)
- A Cloudflare zone for your public hostname (e.g., `example.com`) and a DNS-only origin hostname (e.g., `origin-flex.example.net` → `<ONPREM_IP>`)
- A Linux VM / Kubernetes (`k3s`) cluster with:
  - `workerd` binary installed at `/usr/local/bin/workerd` (from [cloudflare/workerd releases](https://github.com/cloudflare/workerd/releases))
  - Publicly trusted TLS certificates for both hostnames stored as combined PEMs (`fullchain + privkey`) in a Kubernetes Secret named `haproxy-tls`

### 1. Configure Your Hostnames
1. Update `hostname` and `zone` in `flex-function/routes.json`.
2. Update `is_origin` and `is_flex` ACLs in `k8s/haproxy.yaml` to match your origin and public hostnames.

### 2. Deploy Cloudflare Worker
All Cloudflare deployments use the official `cf` CLI with `cloudflare.config.ts` (no Wrangler config files):

```bash
cd flex-function
npm install
npm run typecheck

export ORIGIN_URL="https://origin-flex.example.net"
# Optional if not using your default cf profile account:
# export CLOUDFLARE_ACCOUNT_ID="<YOUR_ACCOUNT_ID>"

npm run deploy:cf
```

### 3. Deploy On-Prem Stack (`k3s`)
```bash
# Apply base Kubernetes manifests (after creating the haproxy-tls Secret)
kubectl apply -f k8s/application.yaml -f k8s/workerd.yaml -f k8s/haproxy.yaml

# Build Worker bundle + HAProxy route maps and roll out to k3s
cd flex-function
ONPREM_HOST=user@your-k3s-node npm run deploy:onprem
```

## Verification

```bash
# Direct-to-origin bypass paths (no X-Execution-Env on either path)
curl -sS -I --resolve flex-function.example.com:443:<CF_EDGE_IP> https://flex-function.example.com/
curl -sS -I --resolve flex-function.example.com:443:<ONPREM_IP>  https://flex-function.example.com/

# Worker-routed prefix path (cloudflare-worker vs onprem-workerd, same X-Worker-Version)
curl -sS -I --resolve flex-function.example.com:443:<CF_EDGE_IP> https://flex-function.example.com/api/payments/authorize
curl -sS -I --resolve flex-function.example.com:443:<ONPREM_IP>  https://flex-function.example.com/api/payments/authorize

# Worker-routed exact path (/health)
curl -sS -I --resolve flex-function.example.com:443:<CF_EDGE_IP> https://flex-function.example.com/health
curl -sS -I --resolve flex-function.example.com:443:<ONPREM_IP>  https://flex-function.example.com/health
```

## Further Reading

- **Solution Description & Production Hardening:** [`docs/SOLUTION_DESCRIPTION.md`](docs/SOLUTION_DESCRIPTION.md)
- **Agent Instructions:** [`AGENTS.md`](AGENTS.md)
