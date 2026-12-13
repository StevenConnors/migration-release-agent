import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { activityView, formatActivity } from "./activity.js";
import { candidate, liveProposal } from "./candidate.js";
import { resolveLatestGitHubHandoff } from "./handoff.js";
import { advance, mockUrl, startRun, status } from "./rollout.js";
import { dropDatabase } from "../bot/lib/db.js";
import { liveTraffic, trafficLine } from "../bot/lib/traffic.js";

const { values } = parseArgs({ options: {
  ui: { type: "boolean" }, github: { type: "boolean" }, live: { type: "boolean" },
  latest: { type: "boolean" }, proposal: { type: "string" }, resume: { type: "string" },
} });
if (values.live && (values.proposal || values.github || values.latest || values.resume || !values.ui)) {
  throw new Error("Use --live --ui for a new SDK playground run, --github --latest --ui for a GitHub SDK review, or --github --proposal FILE --ui for a GitHub artifact.");
}
if (values.latest && values.proposal) {
  throw new Error("Use either --latest or --proposal FILE, not both.");
}
if (values.latest && !values.github) {
  throw new Error("Use --github --latest to load the latest GitHub SDK review.");
}
if (values.live) {
  candidate(); // Check environment and local files before starting a paid model turn.
  values.proposal = await liveProposal();
}
const resolved = values.latest ? resolveLatestGitHubHandoff() : null;
if (resolved) values.proposal = resolved.file;
const load = () => candidate(values.github, values.proposal);
const input = load();
const activity = activityView(!!values.live, values.proposal, resolved ? {
  githubLatest: { pullNumber: input.request.pullNumber, headSha: input.request.headSha, record: resolved.activity },
} : undefined);
if (values.resume && !values.ui) throw new Error("Resume requires --ui for interactive approvals.");
const id = values.resume ?? await startRun(input);
const label = values.live ? "Live SDK review" : values.latest ? "GitHub SDK review" : input.imported ? "Imported proposal" : "Cloud Agent proposal replay";
console.log(`${label} · ${input.github ? "pinned GitHub PR" : "offline request"} · live local PostgreSQL · ${id}`);
if (!values.live) console.log(activity.record ? `${activity.label}\n${formatActivity(activity.record)}` : `[agent] ${activity.label}`);
let result = await status(id, input);
if (!values.ui) {
  try {
    console.log("Simulated approvals · isolated run only");
    for (const step of ["investigate", "approve", "resume", "fault", "repair", "cutover", "revert"] as const) {
      result = await advance(id, input, result.current.seq, step);
      const { stage, checks, probes } = result.current.state;
      console.log(`\n${step} → ${stage}`);
      if (step === "investigate") console.log(probes, input.patch);
      console.log(checks.join("\n"));
      const { traffic } = result.current.state;
      if (traffic) console.log(trafficLine(traffic));
      if (!traffic || traffic.errors) throw new Error(`Traffic failed during ${step}: ${traffic?.failures.join("; ")}`);
    }
    console.log(result.current.state.report);
  } finally {
    await dropDatabase(mockUrl(id));
  }
} else {
  let host: string;
  // Provenance comes from this invocation, never a field in an imported file.
  const page = readFileSync(new URL("./review.html", import.meta.url), "utf8")
    .replace("<!--review-mode-->", label);
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'");
    if (req.headers.host !== host) return res.writeHead(403).end();
    if (req.url === "/" && req.method === "GET") return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page);
    res.setHeader("Content-Type", "application/json");
    try {
      if (req.url === "/run" && req.method === "GET") {
        res.end(JSON.stringify({ ...await status(id, input), activity }));
      } else if (req.url === "/traffic" && req.method === "GET") {
        res.end(JSON.stringify(liveTraffic(mockUrl(id))));
      } else if (req.url === "/run" && req.method === "POST" && req.headers.origin === `http://${host}` &&
                 req.headers["content-type"] === "application/json" && Number(req.headers["content-length"]) < 1024) {
        let data = "";
        for await (const chunk of req) data += chunk;
        const { action, seq, hash } = JSON.parse(data);
        if (hash !== input.hash || load().hash !== hash) throw new Error("Candidate changed. Restart review.");
        res.end(JSON.stringify({ ...await advance(id, input, seq, action), activity }));
      } else res.writeHead(404).end();
    } catch (err) {
      res.writeHead(409).end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  });
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing local review port.");
    host = `127.0.0.1:${address.port}`;
    console.log(`Review at http://${host} · to reopen this database add --resume ${id}`);
  });
}
