import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { readSource } from "../../internal/package-policy.mjs";

const registryPublisher = "aviorstudio/gdam-actions/publish@8ba1115d581b1cd154aa1c7ad8c8e22cd3b2910e";
const exactRegistryInputs = {
  tag: "${{ needs.identity.outputs.tag }}",
  asset: "${{ needs.publish.outputs.asset }}",
  "expected-sha256": "${{ needs.publish.outputs.sha256 }}",
  "expected-commit": "${{ needs.publish.outputs.commit }}",
};

export function assertWorkflows(root) {
  const read = (file) => readFileSync(join(root, file), "utf8");
  const release = parse(read(".github/workflows/release.yml"));
  const ci = parse(read(".github/workflows/ci.yml"));
  const { identity, validate, accept, publish, registry } = release.jobs;
  assert.deepEqual(Object.keys(release.on), ["workflow_dispatch"], "publication is manual");
  assert.deepEqual(release.permissions, {}, "publication-wide permissions must be empty");
  assert.deepEqual(Object.keys(release.jobs), ["identity", "validate", "accept", "publish", "registry"],
    "publication runs only the declared jobs");
  assert.equal(identity.if, "github.ref == 'refs/heads/main'", "publication dispatch is restricted to main");
  assert.ok(identity.steps.at(-1).run.includes('test "$TAG" = "$(akros release plan'),
    "publication binds the workflow input to the declared add-on version");
  assert.deepEqual(validate.permissions, { contents: "read" }, "publication tests have read authority");
  assert.deepEqual(accept.permissions, { contents: "read", "id-token": "write", attestations: "write" },
    "only the signer job has attestation write authority");
  assert.deepEqual(publish.permissions, { contents: "write", attestations: "read" },
    "GitHub publishing authority stays separate from registry OIDC");
  assert.deepEqual(registry.permissions, { contents: "read", "id-token": "write" },
    "registry publishing uses the narrow OIDC permissions");
  assert.deepEqual(registry.needs, ["identity", "publish"], "registry publishing depends on GitHub publishing");
  assert.equal(registry.steps.length, 3, "registry publishing has only the declared checkout, SDK, and publisher");
  assert.deepEqual(registry.steps.at(-1), { uses: registryPublisher, with: exactRegistryInputs },
    "registry publishing uses the pinned trusted action and exact release ZIP identity");
  assert.ok(!JSON.stringify(release).includes("secrets."), "publication needs no configured secret");

  for (const [verb, job] of [["accept", accept], ["publish", publish]]) {
    assert.ok(job.steps.some((step) => step.run ===
      `akros release ${verb} --tag "$TAG" --assets release-dist --addon '@aviorstudio_gd-clerk' --embedded-addon true --notes-file release-notes.md`),
    "publication must verify and carry both assembled ZIP forms");
  }
  assert.deepEqual(validate.needs, "identity", "publication validates the admitted source");
  assert.deepEqual(accept.needs, ["identity", "validate"], "publication signs only the validated package");
  assert.deepEqual(publish.needs, ["identity", "accept"], "publication requires the signed package");
  const validation = ["mise run setup", "mise run build", "mise run test"];
  assert.deepEqual(validate.steps.map((step) => step.run).filter((run) => validation.includes(run)), validation,
    "release runs the complete native gate before publication");

  const build = ci.jobs.test;
  assert.deepEqual(ci.permissions, {}, "CI-wide permissions must be empty");
  assert.equal(build.if, "github.event.pull_request.draft != true", "the complete native gate skips drafts");
  assert.deepEqual(build.permissions, { contents: "read" }, "the complete native gate has read authority");
  assert.equal(build.uses, undefined, "the complete native gate uses the owned workflow");
  assert.deepEqual(build.steps.map((step) => step.run).filter((run) => validation.includes(run)), validation,
    "CI runs the complete native gate");
  assert.ok(build.steps.some((step) => step.uses === "./.akros"), "the complete native gate uses the signed pin");

  const mise = readSource(join(root, "mise.toml"));
  const e2e = mise.tasks["test:e2e"].run;
  for (const command of [
    "npm run test:browser",
    "node --test tests/web/origin_export.test.mjs",
    "node --test tests/web/configure_export.test.mjs",
    "node --test tests/web/revoke_export.test.mjs",
  ]) {
    assert.ok(e2e.includes(`timeout 300s ${command}`), "run every native/browser/web export regression");
  }
  assert.deepEqual(mise.tasks["test:integration"].run, [
    "timeout 300s bash tests/native/run_tests.sh",
    "timeout 300s node tests/editor/lifecycle.mjs",
  ], "run both native regressions and the installed lifecycle");
  assert.ok(mise.tasks.build.run.some((run) => run.includes("--embedded-addon true")),
    "the build must produce both assembled ZIP forms");
  const platforms = readSource(join(root, "mise.lock")).tools;
  for (const [name, digest] of [
    ["github:godotengine/godot", mise.env.GODOT_BINARY_CHECKSUM],
    ["github:aviorstudio/gdam", "sha256:ae3d8c6926faf4712f4d652e02deabe5ca4f35148d47db5bbc6bf13a53ba7874"],
  ]) {
    assert.equal(platforms[name][0]["platforms.linux-x64"].checksum, digest,
      "the native gate uses the checksum-verified Godot and GDAM SDKs");
  }
}
