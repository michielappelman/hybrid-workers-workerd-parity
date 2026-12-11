#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const routesPath = path.join(rootDir, "routes.json");
const outDir = path.join(rootDir, "dist");

const config = JSON.parse(fs.readFileSync(routesPath, "utf8"));
if (!Array.isArray(config.routes)) {
  throw new Error("routes.json must contain a routes array");
}

const exactLines = ["# Generated from flex-function/routes.json — do not edit manually"];
const prefixLines = ["# Generated from flex-function/routes.json — do not edit manually"];

for (const route of config.routes) {
  if (!route.path || !route.path.startsWith("/") || /\s|\*/.test(route.path)) {
    throw new Error(`Invalid route path "${route.path}": must start with "/" and contain no spaces or "*"`);
  }
  if (route.type === "exact") {
    exactLines.push(`${route.path} 1`);
  } else if (route.type === "prefix") {
    if (!route.path.endsWith("/")) {
      throw new Error(`Invalid prefix route "${route.path}": prefix routes must end with "/"`);
    }
    prefixLines.push(`${route.path} 1`);
  } else {
    throw new Error(`Unsupported route type "${route.type}" (expected "exact" or "prefix")`);
  }
}

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "worker-exact.map"), `${exactLines.join("\n")}\n`);
fs.writeFileSync(path.join(outDir, "worker-prefix.map"), `${prefixLines.join("\n")}\n`);

console.log(
  `Generated HAProxy maps: ${exactLines.length - 1} exact, ${prefixLines.length - 1} prefix -> dist/worker-{exact,prefix}.map`
);
