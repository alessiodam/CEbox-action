import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

import { ActionError, choice, exportVariable, flag, info, input, list, setOutput } from "./github.mjs";

const POLL_MS = 500;
const SHARD = /^([1-9][0-9]*)\/([1-9][0-9]*)$/;
const SESSION_OPEN_ID = "cebox-action-open";

export function workingDirectory() {
  return path.resolve(process.env.GITHUB_WORKSPACE || ".", input("working-directory", "."));
}

export function resultPaths() {
  const base = workingDirectory();
  const reports = path.resolve(base, input("report-dir", "cebox-report"));
  return {
    base,
    reports,
    artifacts: path.resolve(base, input("artifacts-dir", "cebox-artifacts")),
    json: path.join(reports, "report.json"),
    junit: path.join(reports, "junit.xml"),
    session: path.join(reports, "session.jsonl"),
  };
}

export function checkShard(text) {
  if (!text) {
    return "";
  }
  const match = SHARD.exec(text);
  if (!match || Number(match[1]) > Number(match[2])) {
    throw new ActionError(`shard must be INDEX/COUNT with 1 <= INDEX <= COUNT, not ${text}`);
  }
  return text;
}

export function testArguments(options) {
  const args = ["test", ...options.paths];
  const add = (name, value) => {
    if (value !== "" && value !== undefined) {
      args.push(name, String(value));
    }
  };
  add("--rom", options.rom);
  add("--filter", options.filter);
  add("--jobs", options.jobs);
  add("--timeout", options.timeout);
  add("--shard", options.shard);
  add("--json", options.json);
  add("--junit", options.junit);
  add("--artifacts", options.artifacts);
  return [...args, ...options.extra];
}

export function artifactName(name, shard) {
  return shard ? `${name}-${shard.replace("/", "-of-")}` : name;
}

function aliases() {
  const pairs = list(input("aliases"));
  for (const pair of pairs) {
    if (!/^\d{1,3}(\.\d{1,3}){3}=\d{1,3}(\.\d{1,3}){3}$/.test(pair)) {
      throw new ActionError(`alias ${pair} is not GUEST=HOST with two IPv4 addresses`);
    }
  }
  return pairs.join(",");
}

function cebox() {
  return process.env.CEBOX_PATH || "cebox";
}

export async function tests() {
  const paths = resultPaths();
  const shard = checkShard(input("shard"));
  const jobs = input("jobs");
  if (jobs && !/^[1-9][0-9]*$/.test(jobs)) {
    throw new ActionError(`jobs must be a positive whole number, not ${jobs}`);
  }
  const timeout = input("timeout");
  if (timeout && !(Number(timeout) > 0)) {
    throw new ActionError(`timeout must be a positive number of seconds, not ${timeout}`);
  }
  const alias = aliases();
  if (alias) {
    exportVariable("CEBOX_ALIASES", alias);
  }
  mkdirSync(paths.reports, { recursive: true });
  setOutput("report-json", paths.json);
  setOutput("report-junit", paths.junit);
  setOutput("artifacts-dir", paths.artifacts);
  setOutput("report-dir", paths.reports);
  setOutput("artifact-name", artifactName(input("artifact-name", "cebox-results"), shard));
  if (!flag("run-tests", true)) {
    setOutput("exit-code", "");
    return;
  }
  const args = testArguments({
    paths: list(input("paths", ".")),
    rom: process.env.ROM_PATH,
    filter: input("filter"),
    jobs,
    timeout,
    shard,
    json: paths.json,
    junit: paths.junit,
    artifacts: paths.artifacts,
    extra: list(input("args")),
  });
  info(`cebox ${args.join(" ")}`);
  const code = await new Promise((resolve, reject) => {
    const child = spawn(cebox(), args, { cwd: paths.base, stdio: "inherit", env: process.env });
    child.on("error", (error) => reject(new ActionError(`could not start cebox: ${error.message}`)));
    child.on("exit", (status, signal) => resolve(status ?? (signal ? 128 : 1)));
  });
  setOutput("exit-code", code);
}

function waitForPort(host, port, deadline) {
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.connect({ host, port });
      socket.once("connect", () => {
        socket.destroy();
        resolve();
      });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() > deadline) {
          reject(new ActionError(`nothing listens on ${host}:${port}`));
        } else {
          setTimeout(attempt, POLL_MS);
        }
      });
    };
    attempt();
  });
}

export function parseEndpoint(text) {
  const match = /^(.+):(\d{1,5})$/.exec(text);
  if (!match || Number(match[2]) > 65535) {
    throw new ActionError(`wait-for entries must be host:port, not ${text}`);
  }
  return { host: match[1].replace(/^\[(.*)\]$/, "$1"), port: Number(match[2]) };
}

export async function service() {
  const commandLine = input("service");
  const endpoints = list(input("wait-for")).map(parseEndpoint);
  const seconds = Number(input("wait-timeout", "60"));
  if (!(seconds > 0)) {
    throw new ActionError("wait-timeout must be a positive number of seconds");
  }
  const paths = resultPaths();
  mkdirSync(paths.reports, { recursive: true });
  if (commandLine) {
    const log = openSync(path.join(paths.reports, "service.log"), "a");
    const child = spawn("bash", ["-c", commandLine], {
      cwd: paths.base,
      detached: true,
      stdio: ["ignore", log, log],
      env: process.env,
    });
    closeSync(log);
    child.unref();
    info(`Started the service (pid ${child.pid}), its output goes to service.log`);
    setOutput("pid", child.pid);
  }
  const deadline = Date.now() + seconds * 1000;
  for (const { host, port } of endpoints) {
    await waitForPort(host, port, deadline);
    info(`${host}:${port} is ready`);
  }
}

export function stopService(pid) {
  if (!pid) {
    return;
  }
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore" });
    return;
  }
  try {
    process.kill(-Number(pid), "SIGTERM");
  } catch {
    return;
  }
}

export function sessionRequests(text, rom, openRom) {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  const requests = lines.map((line, index) => {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      throw new ActionError(`session line ${index + 1} is not JSON`);
    }
    if (request === null || typeof request !== "object" || Array.isArray(request) || typeof request.command !== "string") {
      throw new ActionError(`session line ${index + 1} needs a "command"`);
    }
    return request;
  });
  if (openRom && rom && !requests.some((request) => request.command === "open")) {
    requests.unshift({ id: SESSION_OPEN_ID, command: "open", arguments: { rom } });
  }
  return requests;
}

export function sessionFailures(output) {
  const failures = [];
  for (const line of output.split(/\r?\n/)) {
    if (line.trim() === "") {
      continue;
    }
    let response;
    try {
      response = JSON.parse(line);
    } catch {
      failures.push({ id: null, error: `not JSON: ${line.slice(0, 200)}` });
      continue;
    }
    if (response.ok === false) {
      failures.push({ id: response.id ?? null, error: String(response.error ?? "failed") });
    }
  }
  return failures;
}

export function saveSessionImages(output, folder) {
  const saved = [];
  for (const line of output.split(/\r?\n/)) {
    let response;
    try {
      response = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof response?.png_base64 === "string") {
      const name = `session-${String(response.id ?? saved.length).replace(/[^A-Za-z0-9_.-]/g, "_")}.png`;
      writeFileSync(path.join(folder, name), Buffer.from(response.png_base64, "base64"));
      saved.push(name);
    }
  }
  return saved;
}

export async function session() {
  const script = input("session-script");
  const paths = resultPaths();
  const file = path.resolve(paths.base, script);
  if (!existsSync(file)) {
    throw new ActionError(`session-script ${script} does not exist`);
  }
  const requests = sessionRequests(readFileSync(file, "utf8"), process.env.ROM_PATH, flag("session-open-rom", true));
  const protocol = choice("session-protocol", "serve", ["serve"]);
  mkdirSync(paths.reports, { recursive: true });
  const result = spawnSync(cebox(), [protocol], {
    cwd: paths.base,
    input: requests.map((request) => JSON.stringify(request)).join("\n") + "\n",
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    env: process.env,
  });
  if (result.error) {
    throw new ActionError(`could not run cebox ${protocol}: ${result.error.message}`);
  }
  writeFileSync(paths.session, result.stdout);
  const images = saveSessionImages(result.stdout, paths.reports);
  const failures = sessionFailures(result.stdout);
  writeFileSync(
    path.join(paths.reports, "session-summary.json"),
    JSON.stringify({ requests: requests.length, failures, images, exit_code: result.status }, null, 2),
  );
  setOutput("session-output", paths.session);
  setOutput("session-failures", failures.length);
  for (const failure of failures) {
    info(`session request ${failure.id} failed: ${failure.error}`);
  }
}
