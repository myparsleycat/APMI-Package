// Creates a draft GitHub release of the next semantic-release version.
//
// The workflow runs it in two steps around the build provenance attestation:
//   plan     builds and signs the package of the next release into build/draft-release and writes the step outputs.
//   publish  checks that the attestation bundle covers the package, declaration and version, then creates the draft release
//            and uploads the package with the bundle.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import semanticRelease from "semantic-release";

const root = fileURLToPath(new URL("../../", import.meta.url));
const outputDir = join(root, "build", "draft-release");
const releasesPath = `repos/${process.env.GITHUB_REPOSITORY}/releases`;
const signatureSection = /## Signature\r?\n- [^\r\n]*(?:\r?\n)?$/;
// Attesting the version binds the package to its release, so an older attested package cannot be republished
// under a newer tag.
const versionSubject = "apmi-package-release-version";

function archiveName(version, releases) {
  const { requires } = JSON.parse(readFileSync(join(root, "compatibility.json"), "utf8"));
  const protectedName = requires.length > 0 || releases.some(({ assets }) =>
    assets.some(({ name }) => name.endsWith("-nhd.zip")));
  return `APMI-PACKAGE-v${version}${protectedName ? "-nhd" : ""}.zip`;
}

async function checkDraft(releases, version, sha) {
  const tag = `v${version}`;
  const draft = releases.find(({ tag_name }) => tag_name === tag);
  if (draft && (!draft.draft || draft.target_commitish !== sha)) {
    throw new Error(`${tag} is published or targets another commit: ${draft.html_url}`);
  }
  const repo = `repos/${process.env.GITHUB_REPOSITORY}`;
  const refs = await github(`${repo}/git/matching-refs/tags/${tag}`);
  if (refs.some(({ ref }) => ref === `refs/tags/${tag}`)) {
    if (!draft || (await github(`${repo}/commits/refs/tags/${tag}`)).sha !== sha) {
      throw new Error(`Tag ${tag} does not belong to this draft.`);
    }
  }
  const archive = archiveName(version, releases);
  if (draft?.assets.some(({ name }) => name.endsWith(".zip") && name !== archive)) {
    throw new Error(`Conflicting package in draft ${tag}.`);
  }
  return draft;
}

const bundleName = (version) => `APMI-PACKAGE-v${version}.sigstore.json`;

function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

async function github(path, method = "GET", body, headers = {}) {
  const response = await fetch(new URL(path, `${process.env.GITHUB_API_URL}/`), {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      "Content-Type": "application/json",
      ...headers,
    },
    body,
  });
  if (!response.ok) {
    throw new Error(`GitHub ${method} ${path} failed (${response.status}): ${await response.text()}`);
  }
  if (response.status !== 204) {
    return response.json();
  }
}

async function listReleases() {
  const releases = [];
  for (let page = 1; ; page++) {
    const batch = await github(`${releasesPath}?per_page=100&page=${page}`);
    releases.push(...batch);
    if (batch.length < 100) {
      return releases;
    }
  }
}

function report(message) {
  console.log(message);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
  }
}

function setOutputs(outputs) {
  const lines = Object.entries(outputs).map(([name, value]) => `${name}=${value}\n`);
  appendFileSync(process.env.GITHUB_OUTPUT, lines.join(""));
}

async function calculateRelease() {
  const result = await semanticRelease({
    branches: ["main"],
    dryRun: true,
    plugins: [
      ["@semantic-release/commit-analyzer", { preset: "conventionalcommits" }],
      ["@semantic-release/release-notes-generator", { preset: "conventionalcommits" }],
    ],
  });
  return result?.nextRelease;
}

// package_release.py writes its own "## APMI <version>" heading.
function withoutVersionHeading(notes = "") {
  return notes.replace(/^## [^\n]*\n+/, "");
}

// Writes the signed package, its release body and the attested version file into outputDir.
function packageRelease(version, notes, releases) {
  const key = process.env.APMI_SIGNING_KEY?.trim();
  if (!key) {
    throw new Error("APMI_SIGNING_KEY is not set.");
  }
  rmSync(outputDir, { recursive: true, force: true });
  mkdirSync(outputDir, { recursive: true });
  const keyFile = join(outputDir, "signing-key.pem");
  writeFileSync(keyFile, `${key}\n`, { mode: 0o600 });
  const notesFile = join(outputDir, "notes.md");
  writeFileSync(notesFile, notes);

  const script = join(root, "scripts", "package_release.py");
  try {
    execFileSync(
      process.platform === "win32" ? "python" : "python3",
      [script, "--version", version, "--key", keyFile, "--notes-file", notesFile, "--output-dir", outputDir],
      { stdio: "inherit" },
    );
  } finally {
    rmSync(keyFile, { force: true });
  }
  execFileSync(process.platform === "win32" ? "python" : "python3", [
    "-I", join(root, "scripts", "release_compatibility.py"),
    process.env.GITHUB_REPOSITORY ?? "myparsleycat/APMI-Package", version, join(outputDir, "compatibility.json"),
  ], { stdio: "inherit" });
  const archive = archiveName(version, releases);
  if (archive.endsWith("-nhd.zip")) {
    renameSync(join(outputDir, `APMI-PACKAGE-v${version}.zip`), join(outputDir, archive));
  }
  writeFileSync(join(outputDir, versionSubject), version);
}

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function requireAttested(bundle, version, archive, declaration) {
  const statement = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, "base64").toString("utf8"));
  for (const { name, digest } of [archive, declaration, { name: versionSubject, digest: `sha256:${sha256(version)}` }]) {
    const hash = statement.subject.find((subject) => subject.name === name)?.digest?.sha256;
    if (!hash || digest !== `sha256:${hash}`) {
      throw new Error(`${bundleName(version)} does not attest ${name}.`);
    }
  }
}

async function completeDraft(release, version, archiveName) {
  const uploaded = (name) => release?.assets.find((asset) =>
    asset.name === name && asset.state === "uploaded" && asset.size > 0);
  const archive = uploaded(archiveName);
  const declaration = uploaded("compatibility.json");
  const bundle = uploaded(bundleName(version));
  if (!archive || !declaration || !bundle) return false;
  const data = await github(`${releasesPath}/assets/${bundle.id}`, "GET", undefined, { Accept: "application/octet-stream" });
  requireAttested(data, version, archive, declaration);
  return true;
}

function requireWorkflowCommit() {
  const sha = process.env.GITHUB_SHA;
  if (git("rev-parse", "HEAD") !== sha) {
    throw new Error(`The checkout is not the workflow commit ${sha}.`);
  }
  return sha;
}

async function plan() {
  const sha = requireWorkflowCommit();
  const releases = await listReleases();
  const drafts = releases.filter(({ draft, tag_name }) => draft && /^v\d+\.\d+\.\d+$/.test(tag_name));
  const release = drafts.find(({ target_commitish }) => target_commitish === sha);
  const candidate = release
    ? { gitHead: sha, gitTag: release.tag_name, version: release.tag_name.slice(1) }
    : await calculateRelease();
  if (!candidate) {
    report("No release candidate for this run.");
    setOutputs({ version: "" });
    return;
  }

  const { gitHead, gitTag, notes, version } = candidate;
  if (gitHead !== sha) {
    throw new Error(`Release candidate ${gitHead} does not match the workflow commit ${sha}.`);
  }
  await checkDraft(releases, version, sha);
  const conflictingDraft = drafts.find((draft) => draft !== release);
  if (conflictingDraft) {
    throw new Error(`Publish or delete the existing draft before running this workflow again: ${conflictingDraft.html_url}`);
  }
  if (await completeDraft(release, version, archiveName(version, releases))) {
    report(`Draft release ${gitTag} already has all assets: ${release.html_url}`);
    setOutputs({ version: "" });
    return;
  }

  // A draft left by a failed run keeps its notes; its package is built, signed and attested again.
  packageRelease(version, withoutVersionHeading(notes), releases);
  setOutputs({
    version,
    archive: join(outputDir, archiveName(version, releases)),
    compatibility: join(outputDir, "compatibility.json"),
    "version-file": join(outputDir, versionSubject),
  });
}

async function publish() {
  const sha = requireWorkflowCommit();
  const version = process.env.RELEASE_VERSION;
  if (!version || !process.env.ATTESTATION_BUNDLE) {
    throw new Error("RELEASE_VERSION and ATTESTATION_BUNDLE must be set.");
  }
  const gitTag = `v${version}`;
  const releases = await listReleases();
  let release = await checkDraft(releases, version, sha);
  const archive = join(outputDir, archiveName(version, releases));
  const notice = archive.endsWith("-nhd.zip") ? `Use a compatibility-aware Nahida Desktop build to install ${basename(archive)}.\n\n` : "";
  const compatibility = join(outputDir, "compatibility.json");
  const bundle = join(outputDir, bundleName(version));
  copyFileSync(process.env.ATTESTATION_BUNDLE, bundle);
  const asset = (path) => ({ name: basename(path), digest: `sha256:${sha256(readFileSync(path))}` });
  requireAttested(JSON.parse(readFileSync(bundle, "utf8")), version, asset(archive), asset(compatibility));
  const body = notice + readFileSync(join(outputDir, `release-v${version}.md`), "utf8");

  try {
    if (release) {
      // The previous run's signature belongs to a zip that this run replaces.
      if (!signatureSection.test(release.body ?? "")) {
        throw new Error(`Draft body has no trailing "## Signature" section: ${release.html_url}`);
      }
      release = await github(`${releasesPath}/${release.id}`, "PATCH", JSON.stringify({
        body: release.body.replace(signatureSection, body.match(signatureSection)[0]),
      }));
    } else {
      release = await github(releasesPath, "POST", JSON.stringify({
        tag_name: gitTag,
        target_commitish: sha,
        name: `APMI ${gitTag}`,
        body,
        draft: true,
      }));
    }

    // Remove the old bundle first so a partial upload cannot pass the retry check.
    const uploadUrl = release.upload_url.split("{")[0];
    const assets = [[archive, "application/zip"], [compatibility, "application/json"], [bundle, "application/json"]];
    for (const [path] of assets.toReversed()) {
      const existing = release.assets?.find((asset) => asset.name === basename(path));
      if (existing) {
        await github(`${releasesPath}/assets/${existing.id}`, "DELETE");
      }
    }
    for (const [path, contentType] of assets) {
      const name = basename(path);
      const url = new URL(uploadUrl);
      url.searchParams.set("name", name);
      const data = readFileSync(path);
      const uploaded = await github(url, "POST", data, { "Content-Type": contentType });
      if (uploaded.name !== name || uploaded.state !== "uploaded" || uploaded.digest !== `sha256:${sha256(data)}`) {
        throw new Error(`Upload verification failed for ${name}.`);
      }
    }
    report(`Draft release ${gitTag} with ${basename(archive)}, compatibility and provenance: ${release.html_url}`);
  } catch (error) {
    if (release) {
      console.error(`Draft release: ${release.html_url}`);
    }
    throw error;
  }
}

const commands = { plan, publish };
const command = commands[process.argv[2]];
try {
  if (!command) {
    throw new Error(`Usage: draft-release.mjs ${Object.keys(commands).join(" | ")}`);
  }
  await command();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
