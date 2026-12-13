import { appRoot, listFixtures, readReleaseTrain } from "../bot/lib/app-root.js";
import { releaseUrl } from "../bot/lib/db.js";
import { resetRelease } from "../bot/lib/ledger.js";
import { releaseStatus, runReleaseGate, type GateResult } from "../bot/lib/pipeline.js";

const [command = "help", ...args] = process.argv.slice(2);

async function main(): Promise<number> {
  switch (command) {
    case "deploy": {
      const [fixture, environment = "release"] = args;
      if (!fixture || (environment !== "release" && environment !== "prod")) return usage();
      const result = await runReleaseGate({ fixture, environment });
      console.log(JSON.stringify(result, null, 2));
      console.error(`\n${summaryLine(fixture, result)}`);
      return result.deployed ? 0 : 2;
    }
    case "all":
      return releaseTrain();
    case "reset":
      await resetRelease(releaseUrl(), appRoot());
      console.log("Release reset to the baseline schema and seed rows. The ledger is empty.");
      return 0;
    case "status":
      console.log(JSON.stringify(await releaseStatus(), null, 2));
      return 0;
    default:
      return usage();
  }
}

async function releaseTrain(): Promise<number> {
  const train = readReleaseTrain();
  const listed = new Set(train.map((stop) => stop.fixture));
  const missing = listFixtures().filter((name) => !listed.has(name));
  if (missing.length > 0) {
    console.error(`Not in fixtures/prs/release-train.txt: ${missing.join(", ")}`);
    return 1;
  }

  await resetRelease(releaseUrl(), appRoot());
  console.log("Release reset to baseline.\n");
  console.log(`${"fixture".padEnd(36)}${"phase".padEnd(14)}${"expect".padEnd(8)}${"result".padEnd(10)}stopped at`);

  let mismatches = 0;
  const started = Date.now();
  for (const stop of train) {
    const result = await runReleaseGate({ fixture: stop.fixture });
    const outcome = result.deployed ? "deploy" : "refuse";
    const ok = outcome === stop.expect;
    if (!ok) mismatches += 1;
    const failed = result.stages.find((s) => s.status === "failed");
    console.log(
      `${stop.fixture.padEnd(36)}${result.phase.padEnd(14)}${stop.expect.padEnd(8)}${(ok ? outcome : `${outcome}!`).padEnd(10)}${failed ? failed.name : "-"}`,
    );
    if (!ok) console.log(`    ${result.reason} ${failed?.detail ?? ""}`);
  }
  const deployed = train.filter((s) => s.expect === "deploy").length;
  console.log(`\n${train.length} migrations, ${deployed} expected to deploy, ${mismatches} mismatch(es), ${((Date.now() - started) / 1000).toFixed(1)}s.`);
  return mismatches === 0 ? 0 : 1;
}

function summaryLine(fixture: string, result: GateResult): string {
  const failed = result.stages.find((s) => s.status === "failed");
  return `${fixture}: ${result.deployed ? "DEPLOYED" : "REFUSED"} (${result.phase})${failed ? ` at ${failed.name}` : ""}. ${result.reason}`;
}

function usage(): number {
  console.error([
    "usage:",
    "  ./demo <fixture> [release|prod]   run the release gate for fixtures/prs/<fixture>",
    "  ./demo all                        reset release and run the whole release train",
    "  ./demo status                     ledger, pending migrations, and drift",
    "  ./demo reset                      reset release to the baseline",
  ].join("\n"));
  return 1;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
