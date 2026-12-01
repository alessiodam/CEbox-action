import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

export class ActionError extends Error {}

export function input(name, fallback = "") {
  const value = process.env[`INPUT_${name.replaceAll("-", "_").toUpperCase()}`];
  if (value === undefined || value.trim() === "") {
    return fallback;
  }
  return value.trim();
}

export function flag(name, fallback) {
  const value = input(name, fallback ? "true" : "false").toLowerCase();
  if (["true", "yes", "1", "on"].includes(value)) {
    return true;
  }
  if (["false", "no", "0", "off"].includes(value)) {
    return false;
  }
  throw new ActionError(`input ${name} must be true or false, not ${value}`);
}

export function choice(name, fallback, allowed) {
  const value = input(name, fallback).toLowerCase();
  if (!allowed.includes(value)) {
    throw new ActionError(`input ${name} must be one of ${allowed.join(", ")}, not ${value}`);
  }
  return value;
}

export function list(text) {
  return text
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

function fileCommand(variable, name, value) {
  const file = process.env[variable];
  const text = String(value);
  if (!file) {
    process.stdout.write(`${name}=${text}\n`);
    return;
  }
  const delimiter = `cebox_${randomUUID()}`;
  appendFileSync(file, `${name}<<${delimiter}\n${text}\n${delimiter}\n`);
}

export function setOutput(name, value) {
  fileCommand("GITHUB_OUTPUT", name, value);
}

export function exportVariable(name, value) {
  process.env[name] = String(value);
  fileCommand("GITHUB_ENV", name, value);
}

export function addPath(folder) {
  const file = process.env.GITHUB_PATH;
  if (file) {
    appendFileSync(file, `${folder}\n`);
  }
}

export function appendSummary(markdown) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) {
    appendFileSync(file, markdown);
  }
}

export function escapeData(text) {
  return String(text).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

export function escapeProperty(text) {
  return escapeData(text).replaceAll(":", "%3A").replaceAll(",", "%2C");
}

export function command(name, properties, message) {
  const pairs = Object.entries(properties)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => `${key}=${escapeProperty(value)}`);
  const head = pairs.length > 0 ? `${name} ${pairs.join(",")}` : name;
  return `::${head}::${escapeData(message)}`;
}

export function mask(secret) {
  for (const line of String(secret).split(/\r?\n/)) {
    if (line.trim() !== "") {
      process.stdout.write(`::add-mask::${line}\n`);
    }
  }
}

export function info(message) {
  process.stdout.write(`${message}\n`);
}

export function warning(message) {
  process.stdout.write(`${command("warning", {}, message)}\n`);
}

export function group(title, body) {
  process.stdout.write(`::group::${escapeData(title)}\n`);
  return Promise.resolve()
    .then(body)
    .finally(() => process.stdout.write("::endgroup::\n"));
}
