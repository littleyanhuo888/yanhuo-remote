#!/usr/bin/env node
// Scanner: desktop-needed control-plane tRPC procedures vs controld-implemented cases.
// Methodology (honest limits documented in the output artifact):
//  - needed: `trpc.<ns>.<proc>`, `cloudTrpc.<ns>.<proc>`, `apiTrpcClient.<ns>.<proc>`
//    references in yanhuo-desktop renderer+packages non-test source. All three clients
//    target the cloud API (control plane in self-hosted mode): bare `trpc` inside
//    components is conventionally `cloudTrpc.useUtils()`. Host-service procedures go
//    through workspaceTrpc/electronTrpc and are intentionally NOT captured.
//  - three-segment procedures (automation.versions.list) are captured in full;
//    a two-segment capture followed by `.<segment>` is re-joined.
//  - implemented: `case "<ns>.<proc>"` literals in internal/control/trpc.go.
//  - classification: RFC-declared pure-SaaS namespaces are tagged saas-exempt;
//    the honest net-narrowing metric counts only non-exempt missing as real gaps.
import fs from "node:fs";
import path from "node:path";

const [,, desktopRootArg, controldTrpcArg, outArg] = process.argv;
const desktopRoot = desktopRootArg ?? path.resolve(process.cwd(), "../yanhuo-desktop");
const controldTrpc = controldTrpcArg ?? path.resolve(process.cwd(), "internal/control/trpc.go");
const outFile = outArg ?? path.resolve(process.cwd(), "tools/desktop-trpc-missing.json");

// RFC §4: "pure SaaS 项（billing/leaderboard/linear 等）继续 NOT_IMPLEMENTED/空降级，
// 不算本次缺口消灭" — these namespaces are exempt by contract, not gaps.
const SAAS_EXEMPT_NAMESPACES = new Set([
  "billing", "leaderboard", "integration", "cloudWorkspace", "support", "analytics",
]);
// Individual SaaS-flavored procedures inside otherwise-meaningful namespaces.
const SAAS_EXEMPT_PROCEDURES = new Set([
  "user.completeOnboarding", // SaaS funnel step; self-hosted has no onboarding wizard backend state
  "organization.uploadLogo", // SaaS CDN asset pipeline; self-hosted orgs are local-team scoped
]);

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git" || entry.name === "out") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) yield full;
  }
}

// Capture chains of two or three lowercase-dot segments after the client root.
// `trpc.automation.versions.list` must count as automation.versions.list, not
// automation.versions (a namespace, not a procedure).
const patterns = [
  /\btrpc\.([a-zA-Z][\w]*)\.([a-zA-Z][\w]*)(?:\.([a-zA-Z][\w]*))?\s*(?:\.|\(|\[|,|\)|$)/g,
  /\bcloudTrpc\.([a-zA-Z][\w]*)\.([a-zA-Z][\w]*)(?:\.([a-zA-Z][\w]*))?\s*(?:\.|\(|\[|,|\)|$)/g,
  /\bapiTrpcClient\.([a-zA-Z][\w]*)\.([a-zA-Z][\w]*)(?:\.([a-zA-Z][\w]*))?\s*(?:\.|\()/g,
];
// Third-segment names that are hook/method modifiers rather than procedure
// segments — `trpc.chat.byId.useQuery` means procedure chat.byId, not chat.byId.useQuery.
const NON_PROCEDURE_THIRD = new Set([
  "useQuery", "useMutation", "useSuspenseQuery", "useInfiniteQuery", "useSubscription",
  "useUtils", "useContext", "queryOptions", "mutationOptions", "infiniteQueryOptions",
  "fetch", "prefetch", "invalidate", "cancel", "setData", "getData", "subscribe",
]);
// Known nested namespaces where the third segment IS the procedure.
const NESTED_NAMESPACES = new Set(["automation.versions"]);

const needed = new Map(); // proc -> Set of files
const searchRoots = [
  path.join(desktopRoot, "apps/desktop/src"),
  path.join(desktopRoot, "packages"),
];
for (const root of searchRoots) {
  if (!fs.existsSync(root)) continue;
  for (const file of walk(root)) {
    const text = fs.readFileSync(file, "utf8");
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(text))) {
        const two = `${match[1]}.${match[2]}`;
        let proc = two;
        if (match[3] && NESTED_NAMESPACES.has(two) && !NON_PROCEDURE_THIRD.has(match[3])) {
          proc = `${two}.${match[3]}`;
        }
        if (!needed.has(proc)) needed.set(proc, new Set());
        needed.get(proc).add(path.relative(desktopRoot, file));
      }
    }
  }
}

const trpcGo = fs.readFileSync(controldTrpc, "utf8");
const implemented = new Set();
for (const match of trpcGo.matchAll(/case "([a-zA-Z][\w]*\.[a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*)?)"/g)) implemented.add(match[1]);

function classify(proc) {
  const ns = proc.split(".")[0];
  if (SAAS_EXEMPT_NAMESPACES.has(ns)) return "saas-exempt";
  if (SAAS_EXEMPT_PROCEDURES.has(proc)) return "saas-exempt";
  return "real-gap";
}

const missing = [];
const covered = [];
for (const [proc, files] of [...needed.entries()].sort()) {
  const entry = {
    procedure: proc,
    classification: classify(proc),
    referencedBy: [...files].slice(0, 5),
    referenceCount: files.size,
  };
  if (implemented.has(proc)) covered.push(entry); else missing.push(entry);
}
const realGaps = missing.filter((m) => m.classification === "real-gap");
const saasExempt = missing.filter((m) => m.classification === "saas-exempt");
const artifact = {
  generatedAt: new Date().toISOString(),
  methodology: "needed=trpc./cloudTrpc./apiTrpcClient. references in yanhuo-desktop non-test source (all control-plane clients; host-service uses workspaceTrpc/electronTrpc, not captured); three-segment procedures joined for known nested namespaces; implemented=case literals in controld trpc.go; type-only references not captured",
  counts: {
    needed: needed.size,
    implementedTotal: implemented.size,
    covered: covered.length,
    missing: missing.length,
    missingRealGaps: realGaps.length,
    missingSaasExempt: saasExempt.length,
  },
  missing,
  covered: covered.map((entry) => entry.procedure),
};
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(artifact, null, 2));
console.log(`needed=${needed.size} implemented=${implemented.size} covered=${covered.length} missing=${missing.length} (real-gaps=${realGaps.length} saas-exempt=${saasExempt.length})`);
console.log(`artifact: ${outFile}`);
