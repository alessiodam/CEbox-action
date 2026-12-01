#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const [command, ...rest] = process.argv.slice(2);

function option(name) {
  const index = rest.indexOf(name);
  return index >= 0 ? rest[index + 1] : undefined;
}

function test() {
  const mode = process.env.FAKE_CEBOX_RESULT ?? "pass";
  if (mode === "usage") {
    process.stderr.write("no *.test.lua files found\n");
    return 2;
  }
  const failing = mode === "fail";
  const tests = [
    { file: "lua/home.test.lua", name: "home > adds", status: "pass", duration_ms: 12, message: null, location: null, artifacts: [], frames: 40, cycles: 9000, output: "" },
    {
      file: "lua/home.test.lua",
      name: "home > draws",
      status: failing ? "fail" : "pass",
      duration_ms: 30,
      message: failing ? "expected 4 but got 5" : null,
      location: failing ? "lua/home.test.lua:7" : null,
      artifacts: failing ? ["cebox-artifacts/home/draws/screenshot.png"] : [],
      frames: 90,
      cycles: 20000,
      output: failing ? "debug line" : "",
    },
  ];
  const report = {
    summary: { total: 2, passed: failing ? 1 : 2, failed: failing ? 1 : 0, errors: 0, skipped: 0, duration_ms: 42 },
    tests,
    arguments: rest,
    aliases: process.env.CEBOX_ALIASES ?? null,
    rom: option("--rom") ? readFileSync(option("--rom"), "utf8") : null,
  };
  for (const [name, text] of [
    ["--json", JSON.stringify(report, null, 2)],
    ["--junit", '<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="cebox"/>\n'],
  ]) {
    const file = option(name);
    if (file) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
  }
  if (failing && option("--artifacts")) {
    const folder = path.join(option("--artifacts"), "home", "draws");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "trace.txt"), "trace\n");
  }
  process.stdout.write(`${report.summary.passed} passed, ${report.summary.failed} failed\n`);
  return failing ? 1 : 0;
}

function serve() {
  const lines = readFileSync(0, "utf8").split("\n").filter((line) => line.trim() !== "");
  for (const line of lines) {
    const request = JSON.parse(line);
    const answer = { id: request.id ?? null, ok: request.command !== "fail" };
    if (answer.ok) {
      answer.result = { command: request.command, arguments: request.arguments ?? {} };
    } else {
      answer.error = "fail always fails";
    }
    if (request.command === "screenshot") {
      answer.png_base64 = PIXEL_PNG;
    }
    process.stdout.write(`${JSON.stringify(answer)}\n`);
  }
  return 0;
}

if (command === "--version") {
  process.stdout.write("cebox 0.0.0-fake\n");
  process.exit(0);
}
process.exit(command === "test" ? test() : command === "serve" ? serve() : 2);
