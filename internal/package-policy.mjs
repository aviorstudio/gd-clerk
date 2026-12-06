// Package, provenance, and Godot result checks for gd-clerk.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

function owned(root, name) {
  if (typeof name !== "string" || !name || name.includes("\\") || name.includes("\0")) throw new Error("invalid provenance source path");
  const path = resolve(root, name);
  const rel = relative(resolve(root), path);
  if (isAbsolute(name) || rel === ".." || rel.startsWith("../")) throw new Error("provenance paths must stay inside the checkout");
  return path;
}

export function loadPolicy(root) {
  const policy = readSource(join(root, "package-provenance.toml"));
  for (const key of ["name", "candidate_schema", "description", "archive", "registry_archive", "vendor", "allowlist", "browser_entry", "vendor_package", "vendor_digest_field", "vendor_version_field"])
    if (typeof policy[key] !== "string" || !policy[key]) throw new Error("missing native package provenance: " + key);
  const allowlist = readSource(owned(root, policy.allowlist));
  if (!Number.isSafeInteger(allowlist.zip_entries) || allowlist.zip_entries < 2) throw new Error("invalid closed package entry count");
  const parts = policy.forbidden_token_parts || [];
  if (!Array.isArray(parts) || parts.some((token) => !Array.isArray(token) || !token.length || token.some((part) => typeof part !== "string" || !part)))
    throw new Error("invalid candidate boundary token policy");
  return { ...policy, zip_entries: allowlist.zip_entries,
    forbidden_tokens: [...(policy.forbidden_tokens || []), ...parts.map((token) => token.join(""))] };
}

export function loadProvenance(root, policy = loadPolicy(root)) {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const vendor = JSON.parse(readFileSync(owned(root, policy.vendor), "utf8"));
  return { version: pkg.version, vendorVersion: vendor.version, integrity: vendor.integrity, entries: policy.zip_entries };
}

export function assertMainRef({ ref, head, originMain }) {
  if (ref !== "refs/heads/main") throw new Error("release only runs from main");
  if (!/^[0-9a-f]{40}$/.test(head || "") || head !== originMain) throw new Error("release commit is not origin/main");
}

export function assertChecksum(actual, expected) {
  if (!/^[0-9a-f]{64}$/.test(expected || "") || !/^[0-9a-f]{64}$/.test(actual || "") || actual !== expected)
    throw new Error("tested ZIP checksum does not match");
}

export function assertReleaseIdentity({ tag, commit, version }) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag || "")) throw new Error("tag is not a version tag");
  if (tag !== `v${version}`) throw new Error(`tag ${tag} does not match package version ${version}`);
  if (!/^[0-9a-f]{40}$/.test(commit || "")) throw new Error("commit is not a full SHA");
}

export function zipEntrySha256(zipPath, entry) {
  if (!zipPath || !entry || entry.split("/").includes("..") || entry.startsWith("/") || entry.includes("\\")) throw new Error("zip entry is invalid");
  return createHash("sha256").update(execFileSync("unzip", ["-p", zipPath, entry], { maxBuffer: 64 * 1024 * 1024 })).digest("hex");
}

export function buildCandidate(info, policy) {
  for (const key of ["zipSha256", "vendorBrowserSha256"])
    if (!/^[0-9a-f]{64}$/.test(info[key] || "")) throw new Error(key + " sha256 is invalid");
  if (!/^[0-9a-f]{40}$/.test(info.commit || "")) throw new Error("commit is not a full SHA");
  if (info.entries !== policy.zip_entries) throw new Error("candidate ZIP entry count differs from its closed policy");
  const doc = { schema: policy.candidate_schema, release: false, isolated_test_only: true,
    commit: info.commit, package_sha256: info.zipSha256, [policy.vendor_digest_field]: info.vendorBrowserSha256,
    plugin_version: info.version, zip_entries: info.entries, [policy.vendor_version_field]: info.vendorVersion };
  const text = JSON.stringify(doc);
  if ((policy.forbidden_tokens || []).some((value) => text.toLowerCase().includes(value.toLowerCase())) || /sk_|pk_live_|pk_test_/.test(text))
    throw new Error("candidate provenance must stay generic");
  return doc;
}

export function renderNotes(info, policy) {
  return [`# ${policy.name} ${info.tag}`, "", policy.description, "", `- Plugin version: ${info.version}`,
    `- Package: ${basename(policy.archive)}`, `- SHA256: ${info.zipSha256}`, `- ZIP entries: ${info.entries}`,
    `- ${policy.vendor_package}: ${info.vendorVersion}`, `- Integrity: ${info.integrity}`,
    `- Commit: ${info.commit}`, `- Tag: ${info.tag}`, ""].join("\n");
}

export function assertNotes(text, info) {
  for (const field of [info.tag, info.commit, info.zipSha256, info.vendorVersion, info.integrity, String(info.entries), info.version])
    if (!field || !text.includes(field)) throw new Error("release notes missing package provenance");
  if (text.includes("ACCEPTED") || text.includes("# Release failure recovery")) throw new Error("release notes must be feature and package provenance");
}

export function stripAnsi(text) { return text.replace(/\u001b\[[0-9;]*m/g, ""); }
export function godotLogProblems(text) {
  return stripAnsi(text).split(/\r?\n/).filter((line) => /^ERROR:/.test(line) || line.includes("SCRIPT ERROR") || line.includes("Parse Error") || line.includes("ObjectDB instances were leaked") || /RID allocations of type/.test(line));
}
export function assertGodotLog(text, { requireOk = false } = {}) {
  const problems = godotLogProblems(text);
  if (problems.length) throw new Error(problems.join("\n"));
  if (requireOk && !/^ok /m.test(stripAnsi(text))) throw new Error("godot log did not report an ok result");
}


export function readSource(path) {
  const script = "import json,sys,tomllib; print(json.dumps(tomllib.loads(open(sys.argv[1], encoding='utf-8').read())))";
  return JSON.parse(execFileSync("python3", ["-I", "-B", "-c", script, path], {
    encoding: "utf8", maxBuffer: 1024 * 1024,
  }));
}

function digest(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function verify(root, policy) {
  const allow = readSource(owned(root, policy.allowlist));
  const names = readFileSync(join(root, "package.files"), "utf8").trimEnd().split("\n");
  if (allow.addon_files !== names.length || allow.zip_entries !== names.length + 1
      || JSON.stringify([...allow.files].sort()) !== JSON.stringify(names)) {
    throw new Error("Package allowlist differs from the closed source list");
  }
  execFileSync("akros", ["package", "--verify-addon", policy.archive, "--script-uids", "true", "--embedded-addon", "true"], {
    cwd: root, stdio: "inherit",
  });
}

function main() {
  const [operation, target, commit] = process.argv.slice(2);
  if (operation === "log") {
    assertGodotLog(readFileSync(target, "utf8"), { requireOk: commit === "--require-ok" });
    return;
  }
  const root = process.cwd();
  const policy = loadPolicy(root);
  const native = loadProvenance(root, policy);
  if (operation === "identity") {
    if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(target) || target !== `v${native.version}`) {
      throw new Error("The requested tag must match the stable package version");
    }
  } else if (operation === "verify") {
    verify(root, policy);
  } else if (operation === "notes" || operation === "candidate") {
    verify(root, policy);
    const archive = owned(root, policy.archive);
    const info = {
      ...native, commit, tag: target, zipSha256: digest(archive),
      vendorBrowserSha256: zipEntrySha256(archive, policy.browser_entry),
    };
    if (operation === "notes") {
      assertReleaseIdentity(info);
      const notes = renderNotes(info, policy);
      assertNotes(notes, info);
      writeFileSync(join(root, "dist/release-notes.md"), notes);
    } else {
      writeFileSync(owned(root, target), JSON.stringify(buildCandidate(info, policy), null, 2) + "\n");
    }
  } else {
    throw new Error("Expected log, identity, verify, notes, or candidate");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
