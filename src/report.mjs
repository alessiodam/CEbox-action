import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { appendSummary, command, flag, info, input, setOutput } from "./github.mjs";
import { resultPaths } from "./run.mjs";

const MAX_ANNOTATIONS = 50;
const MAX_MESSAGE = 4000;
const SLOWEST = 5;

export function outcomeOf(exitCode) {
  if (exitCode === "" || exitCode === undefined) {
    return "skipped";
  }
  if (String(exitCode) === "0") {
    return "passed";
  }
  return String(exitCode) === "1" ? "failed" : "error";
}

export function readReport(file) {
  if (!existsSync(file)) {
    return undefined;
  }
  const report = JSON.parse(readFileSync(file, "utf8"));
  if (!report || typeof report.summary !== "object" || !Array.isArray(report.tests)) {
    throw new Error(`${file} is not a cebox test report`);
  }
  return report;
}

export function counts(report) {
  const summary = report?.summary ?? {};
  const number = (value) => (Number.isFinite(value) ? value : 0);
  return {
    total: number(summary.total),
    passed: number(summary.passed),
    failed: number(summary.failed),
    errors: number(summary.errors),
    skipped: number(summary.skipped),
    duration_ms: number(summary.duration_ms),
  };
}

export function splitLocation(location) {
  const match = /^(.*):(\d+)$/.exec(location ?? "");
  return match ? { file: match[1], line: Number(match[2]) } : undefined;
}

export function annotations(report, base, workspace) {
  const lines = [];
  for (const test of report?.tests ?? []) {
    if (test.status !== "fail" && test.status !== "error") {
      continue;
    }
    if (lines.length >= MAX_ANNOTATIONS) {
      break;
    }
    const where = splitLocation(test.location) ?? { file: test.file };
    const file = where.file
      ? path.relative(workspace, path.resolve(base, where.file)).split(path.sep).join("/")
      : undefined;
    const title = `CEbox ${test.status === "fail" ? "failure" : "error"}: ${test.name}`;
    const message = String(test.message ?? test.status).slice(0, MAX_MESSAGE);
    lines.push(command("error", { file, line: where.line, title }, message));
  }
  return lines;
}

function cell(text) {
  return String(text ?? "").replaceAll("|", "\\|").replace(/\r?\n/g, " ");
}

function seconds(milliseconds) {
  return `${(milliseconds / 1000).toFixed(2)} s`;
}

function fence(text) {
  const longest = Math.max(2, ...[...String(text).matchAll(/`+/g)].map((match) => match[0].length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}text\n${text}\n${ticks}`;
}

export function summary({ report, outcome, exitCode, shard, version, session, base = "." }) {
  const shown = (item) => (path.isAbsolute(item) ? path.relative(base, item).split(path.sep).join("/") : item);
  const total = counts(report);
  const title = shard ? `CEbox tests, shard ${shard}` : "CEbox tests";
  const parts = [`## ${title}: ${outcome}\n`];
  if (report) {
    parts.push(
      "| Total | Passed | Failed | Errors | Skipped | Time |",
      "| ---: | ---: | ---: | ---: | ---: | ---: |",
      `| ${total.total} | ${total.passed} | ${total.failed} | ${total.errors} | ${total.skipped} | ${seconds(total.duration_ms)} |`,
      "",
    );
    const broken = report.tests.filter((test) => test.status === "fail" || test.status === "error");
    for (const test of broken) {
      parts.push(
        `<details><summary><b>${cell(test.status)}</b> ${cell(test.file)} &gt; ${cell(test.name)}</summary>\n`,
        test.location ? `At \`${cell(test.location)}\`\n` : "",
        fence(test.message ?? ""),
        "",
        test.artifacts?.length ? `Artifacts: ${test.artifacts.map((item) => `\`${cell(shown(item))}\``).join(", ")}\n` : "",
        test.output ? `Output:\n\n${fence(test.output)}\n` : "",
        "</details>\n",
      );
    }
    const timed = report.tests.filter((test) => Number.isFinite(test.duration_ms));
    if (timed.length > 1) {
      const slowest = [...timed].sort((left, right) => right.duration_ms - left.duration_ms).slice(0, SLOWEST);
      parts.push("<details><summary>Slowest tests</summary>\n", "| Test | Time | Emulated frames |", "| --- | ---: | ---: |");
      for (const test of slowest) {
        parts.push(`| ${cell(test.file)} &gt; ${cell(test.name)} | ${seconds(test.duration_ms)} | ${test.frames ?? ""} |`);
      }
      parts.push("\n</details>\n");
    }
  } else if (exitCode !== "") {
    parts.push(`cebox exited with code ${exitCode} before writing a report. The log of this step says why.\n`);
  }
  if (session) {
    parts.push(
      `**Session script:** ${session.requests} requests, ${session.failures.length} failed${session.images.length ? `, ${session.images.length} screenshots saved` : ""}.\n`,
    );
    for (const failure of session.failures.slice(0, MAX_ANNOTATIONS)) {
      parts.push(`- request \`${cell(failure.id)}\`: ${cell(failure.error)}`);
    }
    parts.push("");
  }
  if (version) {
    parts.push(`<sub>cebox ${cell(version)}</sub>\n`);
  }
  return `${parts.join("\n")}\n`;
}

export function report() {
  const paths = resultPaths();
  const exitCode = process.env.EXIT_CODE ?? "";
  const data = readReport(paths.json);
  const total = counts(data);
  const outcome = outcomeOf(exitCode);
  const sessionFile = path.join(paths.reports, "session-summary.json");
  const session = existsSync(sessionFile) ? JSON.parse(readFileSync(sessionFile, "utf8")) : undefined;
  for (const [name, value] of Object.entries(total)) {
    setOutput(name.replace("_", "-"), value);
  }
  setOutput("outcome", outcome);
  if (flag("annotations", true)) {
    for (const line of annotations(data, paths.base, process.env.GITHUB_WORKSPACE || paths.base)) {
      info(line);
    }
  }
  if (flag("summary", true) && (data || exitCode !== "" || session)) {
    appendSummary(
      summary({
        report: data,
        outcome,
        exitCode,
        shard: input("shard"),
        version: process.env.CEBOX_VERSION,
        session,
        base: paths.base,
      }),
    );
  }
}
