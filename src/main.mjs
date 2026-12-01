import { ActionError, command } from "./github.mjs";
import { install, plan } from "./install.mjs";
import { report } from "./report.mjs";
import { prepare, wipe } from "./rom.mjs";
import { service, session, stopService, tests } from "./run.mjs";

const steps = {
  plan,
  install,
  rom: prepare,
  service,
  test: tests,
  session,
  report,
  cleanup: () => {
    stopService(process.env.SERVICE_PID);
    if (process.env.ROM_TEMPORARY === "true") {
      wipe(process.env.ROM_PATH);
    }
  },
};

const step = steps[process.argv[2]];
if (!step) {
  process.stderr.write(`unknown step ${process.argv[2]}\n`);
  process.exit(2);
}

try {
  await step();
} catch (error) {
  const message = error instanceof ActionError ? error.message : (error?.stack ?? String(error));
  process.stdout.write(`${command("error", { title: "CEbox action" }, message)}\n`);
  process.exit(1);
}
