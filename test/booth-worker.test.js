// hosting/deploy.sh and booth-worker/worker.py against a fake cPanel (test/fake-cpanel.js).
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { fakeCpanel, copySite, run, until } = require("./fake-cpanel");

test("deploy.sh publishes api.php, its styles and the redirects, and touches nothing else", async () => {
  const cp = await fakeCpanel();
  const root = copySite();
  const env = { ...process.env, ...cp.env, CV_TARGET: "cv-preview" };
  const r = await run("bash", [path.join(root, "hosting/deploy.sh"), "targi-pracy/orlen-preview"], { env });
  cp.server.close();
  assert.equal(r.code, 0, r.out);
  assert.deepEqual([...cp.dirs].sort(), ["public_html/cv-preview", "public_html/targi-pracy", "public_html/targi-pracy/orlen-preview"]);
  assert.deepEqual([...cp.files.keys()].sort(), [
    "public_html/cv-preview/.htaccess",
    ...[".htaccess", "api.php", "styles.json"].map((f) => "public_html/targi-pracy/orlen-preview/" + f),
  ]);
  assert.deepEqual(cp.uploads, ["styles.json", "api.php", ".htaccess", ".htaccess"], "the redirects go after api.php");
  const same = (remote, local) => assert.ok(cp.files.get(remote).body.equals(fs.readFileSync(path.join(root, local))), remote);
  same("public_html/targi-pracy/orlen-preview/api.php", "targi-pracy/orlen/api.php");
  same("public_html/targi-pracy/orlen-preview/.htaccess", "hosting/orlen.htaccess");
  same("public_html/cv-preview/.htaccess", "hosting/cv.htaccess");
});

test("deploy.sh fails while the host still serves the previous api.php", async () => {
  const cp = await fakeCpanel();
  cp.state.staleApi = true;
  const root = copySite();
  const r = await run("bash", [path.join(root, "hosting/deploy.sh")], { env: { ...process.env, ...cp.env, SMOKE_TRIES: "2" } });
  cp.server.close();
  assert.notEqual(r.code, 0);
  assert.match(r.out, /does not serve revision/);
  assert.ok(!cp.uploads.includes(".htaccess"), "no redirect while the old api.php is served");
});

test("deploy.sh writes no redirect while the pages on GitHub Pages do not answer", async () => {
  const cp = await fakeCpanel();
  cp.state.pagesMissing = true;
  const root = copySite();
  const r = await run("bash", [path.join(root, "hosting/deploy.sh")], { env: { ...process.env, ...cp.env } });
  cp.server.close();
  assert.notEqual(r.code, 0);
  assert.match(r.out, /not 200; no redirect written/);
  assert.ok(!cp.uploads.includes(".htaccess"));
});

test("deploy.sh fails loudly on a refused upload or missing keys", async () => {
  const cp = await fakeCpanel();
  cp.state.failUploads = true;
  const root = copySite();
  const refused = await run("bash", [path.join(root, "hosting/deploy.sh")], { env: { ...process.env, ...cp.env } });
  const { MOCHAHOST_CPANEL_API_TOKEN, ...noKey } = { ...process.env, ...cp.env };
  const bare = await run("bash", [path.join(root, "hosting/deploy.sh")], { env: noKey });
  cp.server.close();
  assert.notEqual(refused.code, 0);
  assert.match(refused.out, /upload failed/);
  assert.notEqual(bare.code, 0);
  assert.match(bare.out, /MOCHAHOST_CPANEL_API_TOKEN/);
});

const tools = ["python3", "ffmpeg"].every((t) => spawnSync(t, ["-version"]).error === undefined);
const photo = tools ? spawnSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1", "-f", "mjpeg", "-"]).stdout : null;

// Starts worker.py with a fake codex on PATH. The fake records each argv and leaves the
// attached photo as the "generated" image. Two test-only styles drive its failure modes:
// "failtest" exits without starting a thread, "noimage" starts one but writes no PNG,
// "badthread" reports a path-like thread id.
async function worker(seed, before = () => {}, extraEnv = {}) {
  const cp = await fakeCpanel();
  const root = copySite();
  const stylesPath = path.join(root, "targi-pracy/orlen/styles.json");
  const styles = JSON.parse(fs.readFileSync(stylesPath, "utf8"));
  styles.failtest = { label: "t", emoji: "t", prompt: "FAIL_ME" };
  styles.noimage = { label: "t", emoji: "t", prompt: "NO_IMAGE" };
  styles.badthread = { label: "t", emoji: "t", prompt: "BAD_THREAD" };
  fs.writeFileSync(stylesPath, JSON.stringify(styles));
  const home = fs.mkdtempSync(path.join(root, "home-"));
  // Images that are not this worker's: the owner's own Codex output and a sibling of the dir.
  fs.mkdirSync(path.join(home, ".codex-go/generated_images/owner-image"), { recursive: true });
  fs.mkdirSync(path.join(home, ".codex-go/outside"), { recursive: true });
  fs.writeFileSync(path.join(home, ".codex-go/auth.json"), "{}"); // the booth's own Codex sign-in
  const bin = fs.mkdtempSync(path.join(root, "bin-"));
  fs.writeFileSync(path.join(bin, "codex"), `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const a = process.argv.slice(2);
// \`codex mcp list --json\`: one configured server, disabled only by its own override.
if (a[0] === "mcp") {
  if (process.env.CODEX_TEST_MCP === "fail") process.exit(1);
  const stuck = process.env.CODEX_TEST_MCP === "stuck"; // a server the override cannot switch off
  console.log(JSON.stringify([{ name: "gbrain", enabled: stuck || !a.includes("mcp_servers.gbrain.enabled=false") }]));
  process.exit(0);
}
fs.appendFileSync(path.join(process.env.HOME, "argv.jsonl"), JSON.stringify({ argv: a, env: Object.keys(process.env), codexHome: process.env.CODEX_HOME }) + "\\n");
if (a.some((x) => x.includes("FAIL_ME"))) process.exit(1);
if (a.some((x) => x.includes("BAD_THREAD"))) { console.log(JSON.stringify({ type: "thread.started", thread_id: "../outside" })); process.exit(0); }
const thread = "thread-" + Date.now() + "-" + Math.floor(Math.random() * 1e6);
const dir = path.join(process.env.CODEX_HOME, "generated_images", thread);
fs.mkdirSync(dir, { recursive: true });
if (a.some((x) => x.includes("NO_IMAGE"))) fs.writeFileSync(path.join(dir, "partial.webp"), "x");
else fs.copyFileSync(a[a.indexOf("-i") + 1], path.join(dir, "exec-1.png"));
console.log(JSON.stringify({ type: "thread.started", thread_id: thread }));
`, { mode: 0o755 });
  seed(cp.files);
  before(cp.state);
  const w = spawn("python3", ["-I", path.join(root, "booth-worker/worker.py")], {
    env: { ...process.env, ...cp.env, HOME: home, TMPDIR: root, PATH: bin + path.delimiter + process.env.PATH, BOOTH_TEST_SECRET: "x", ...extraEnv }, stdio: "ignore",
  });
  const runs = () => fs.existsSync(path.join(home, "argv.jsonl"))
    ? fs.readFileSync(path.join(home, "argv.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  const images = () => fs.readdirSync(path.join(home, ".codex-go/generated_images")).filter((d) => d !== "owner-image");
  return { cp, root, home, runs, images, stop: () => { w.kill(); cp.server.close(); } };
}

function job(files, id, style, mtime = Math.floor(Date.now() / 1000)) {
  files.set(`targi-jobs/${id}.meta.json`, { body: Buffer.from(JSON.stringify({ style })), mtime });
  files.set(`targi-jobs/${id}.in.b64`, { body: Buffer.from(photo.toString("base64")), mtime });
}

const finished = (files, id) => !files.has(`targi-jobs/${id}.in.b64`) && !files.has(`targi-jobs/${id}.work`)
  && (files.has(`targi-jobs/${id}.out.jpg`) || files.has(`targi-jobs/${id}.err`));
const skipW = !tools && "python3 or ffmpeg missing";

test("worker renders a queued job, uploads the result and deletes the photo", { skip: skipW }, async () => {
  const w = await worker((files) => job(files, "abc", "racer"));
  const done = await until(() => finished(w.cp.files, "abc"), 20000);
  w.stop();
  const files = w.cp.files;
  assert.ok(done, "job finished: " + [...files.keys()].join(", "));
  assert.ok(!files.has("targi-jobs/abc.err"));
  assert.equal(files.get("targi-jobs/abc.out.jpg").body.subarray(0, 2).toString("hex"), "ffd8", "uploads a JPEG");
  const [{ argv, env, codexHome }] = w.runs();
  assert.equal(argv[argv.indexOf("-m") + 1], "gpt-6-luna", "renders on the light model");
  assert.equal(codexHome, path.join(w.home, ".codex-go"), "renders on the booth's own Codex sign-in");
  const styles = JSON.parse(fs.readFileSync(path.join(w.root, "targi-pracy/orlen/styles.json"), "utf8"));
  assert.ok(argv.some((a) => a.includes(styles.racer.prompt)), "prompt carries the chosen style");
  const off = ["shell_tool", "unified_exec", "view_image", "multi_agent", "browser_use", "computer_use", "tool_suggest", "hooks", "plugins", "apps", "goals", "skill_search"];
  for (const flag of off) assert.equal(argv[argv.indexOf(flag) - 1], "--disable", "codex runs with --disable " + flag);
  assert.equal(argv[argv.indexOf("-s") + 1], "read-only");
  for (const a of ["--ephemeral", "mcp_servers.gbrain.enabled=false", "web_search=disabled"]) assert.ok(argv.includes(a), a);
  assert.ok(!env.some((k) => k.startsWith("MOCHAHOST_") || k === "BOOTH_TEST_SECRET"), "codex gets only allow-listed variables");
  assert.ok(files.has("targi-jobs/.alive"), "heartbeat written");
  assert.deepEqual(w.images(), [], "generated image removed locally");
});

test("worker keeps its Codex sign-in and model pinned, overridable only by its own settings", { skip: skipW }, async () => {
  const w = await worker((files) => job(files, "pin", "racer"), () => {}, { CODEX_HOME: "/elsewhere" });
  const done = await until(() => finished(w.cp.files, "pin"), 20000);
  w.stop();
  assert.ok(done, "job finished");
  assert.equal(w.runs()[0].codexHome, path.join(w.home, ".codex-go"), "an inherited CODEX_HOME does not move the booth");
  const altHome = fs.mkdtempSync(path.join(os.tmpdir(), "booth-codex-"));
  fs.mkdirSync(path.join(altHome, "generated_images"));
  fs.writeFileSync(path.join(altHome, "auth.json"), "{}");
  const o = await worker((files) => job(files, "ovr", "racer"), () => {}, { BOOTH_CODEX_HOME: altHome, BOOTH_CODEX_MODEL: "other-model" });
  const overDone = await until(() => finished(o.cp.files, "ovr"), 20000);
  o.stop();
  assert.ok(overDone && o.cp.files.has("targi-jobs/ovr.out.jpg"), "renders from the overriding Codex home");
  const [{ argv, codexHome }] = o.runs();
  assert.equal(codexHome, altHome);
  assert.equal(argv[argv.indexOf("-m") + 1], "other-model");
  fs.rmSync(altHome, { recursive: true, force: true });
});

test("worker refuses to start without the booth's Codex sign-in", { skip: skipW }, async () => {
  const cp = await fakeCpanel();
  const root = copySite();
  const home = fs.mkdtempSync(path.join(root, "home-"));
  const r = spawnSync("python3", ["-I", path.join(root, "booth-worker/worker.py")], {
    env: { ...process.env, ...cp.env, HOME: home, TMPDIR: root }, encoding: "utf8", timeout: 20000,
  });
  cp.server.close();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no Codex sign-in at .*\.codex-go/);
});

test("worker marks failed renders as errors, cleans up and keeps serving", { skip: skipW }, async () => {
  const t = Math.floor(Date.now() / 1000);
  const w = await worker((files) => {
    job(files, "bad", "failtest", t - 30); job(files, "noimg", "noimage", t - 20); job(files, "badth", "badthread", t - 10); job(files, "good", "racer", t);
  });
  const done = await until(() => ["bad", "noimg", "badth", "good"].every((id) => finished(w.cp.files, id)), 40000);
  w.stop();
  const files = w.cp.files;
  assert.ok(done, "all jobs finished: " + [...files.keys()].join(", "));
  for (const id of ["bad", "noimg", "badth"]) assert.ok(files.has(`targi-jobs/${id}.err`) && !files.has(`targi-jobs/${id}.out.jpg`), id);
  assert.ok(files.has("targi-jobs/good.out.jpg") && !files.has("targi-jobs/good.err"));
  assert.deepEqual(w.images(), [], "a turn that made no image leaves nothing behind");
  assert.ok(fs.existsSync(path.join(w.home, ".codex-go/generated_images/owner-image")), "other images untouched");
  assert.ok(fs.existsSync(path.join(w.home, ".codex-go/outside")), "a path-like thread id touches nothing");
});

test("worker re-queues the claims a dead run left, half-written results included", { skip: skipW }, async () => {
  const t = Math.floor(Date.now() / 1000);
  const w = await worker((files) => {
    job(files, "old", "racer", t - 100);
    files.set("targi-jobs/old.work", { body: Buffer.from("1"), mtime: t - 500 });
    job(files, "recent", "racer", t - 100);
    files.set("targi-jobs/recent.work", { body: Buffer.from("1"), mtime: t - 60 }); // one worker per machine: also dead
    files.set("targi-jobs/recent.out.jpg", { body: photo.subarray(0, 10), mtime: t - 50 }); // cut off mid-upload
  });
  const done = await until(() => finished(w.cp.files, "old") && finished(w.cp.files, "recent"), 25000);
  w.stop();
  assert.ok(done, "both re-rendered: " + [...w.cp.files.keys()].join(", "));
  assert.ok(w.cp.files.get("targi-jobs/recent.out.jpg").body.length > 10, "the truncated result was replaced");
  assert.equal(w.runs().length, 2);
});

test("worker finishes cleanup instead of rendering a finished job again", { skip: skipW }, async () => {
  const t = Math.floor(Date.now() / 1000);
  const w = await worker((files) => {
    job(files, "doneOld", "racer", t - 30);
    files.set("targi-jobs/doneOld.out.jpg", { body: photo, mtime: t - 20 });
    job(files, "errOld", "racer", t - 30);
    files.set("targi-jobs/errOld.err", { body: Buffer.from("1"), mtime: t - 20 });
    files.set("targi-jobs/errOld.work", { body: Buffer.from("1"), mtime: t - 500 });
  });
  const done = await until(() => finished(w.cp.files, "doneOld") && finished(w.cp.files, "errOld"), 15000);
  w.stop();
  assert.ok(done, "leftovers removed: " + [...w.cp.files.keys()].join(", "));
  assert.equal(w.runs().length, 0, "no render");
});

test("worker keeps a result a dead run left next to a claim once re-rendering is too late", { skip: skipW }, async () => {
  const t = Math.floor(Date.now() / 1000);
  const w = await worker((files) => {
    job(files, "kept", "racer", t - 700);
    files.set("targi-jobs/kept.work", { body: Buffer.from("1"), mtime: t - 500 });
    files.set("targi-jobs/kept.out.jpg", { body: photo, mtime: t - 450 });
  });
  const done = await until(() => finished(w.cp.files, "kept"), 15000);
  w.stop();
  assert.ok(done, "claim and photo removed: " + [...w.cp.files.keys()].join(", "));
  assert.ok(w.cp.files.has("targi-jobs/kept.out.jpg") && !w.cp.files.has("targi-jobs/kept.err"), "the portrait is not turned into an error");
  assert.equal(w.runs().length, 0, "no render");
});

test("worker drops photos the visitor stopped waiting for", { skip: skipW }, async () => {
  const t = Math.floor(Date.now() / 1000);
  const w = await worker((files) => {
    job(files, "late", "racer", t - 700);
    job(files, "lateClaim", "racer", t - 700); // a dead worker's claim on a photo that is too old now
    files.set("targi-jobs/lateClaim.work", { body: Buffer.from("1"), mtime: t - 500 });
    files.set("targi-jobs/ancient.out.jpg", { body: photo, mtime: t - 90000 }); // older than the 24 h TTL
  });
  const done = await until(() => finished(w.cp.files, "late") && finished(w.cp.files, "lateClaim"), 15000);
  w.stop();
  assert.ok(done, "expired jobs closed: " + [...w.cp.files.keys()].join(", "));
  assert.ok(w.cp.files.has("targi-jobs/late.err") && w.cp.files.has("targi-jobs/lateClaim.err"));
  assert.ok(!w.cp.files.has("targi-jobs/ancient.out.jpg"), "the worker keeps the 24 h promise without visitor traffic");
  assert.equal(w.runs().length, 0, "no render");
});

test("worker survives a failed claim upload and a failed photo delete", { skip: skipW }, async () => {
  const w = await worker((files) => job(files, "flaky", "racer"), (state) => { state.failUploadsNext = 2; state.failUnlinksNext = 1; }); // heartbeat + claim, then the photo delete
  const done = await until(() => finished(w.cp.files, "flaky"), 30000);
  w.stop();
  assert.ok(done, "job finished after transient failures: " + [...w.cp.files.keys()].join(", "));
  assert.ok(w.cp.files.has("targi-jobs/flaky.out.jpg"));
  assert.equal(w.runs().length, 1, "rendered once");
});

for (const mode of ["fail", "stuck"]) {
  test(`worker refuses to render when MCP servers cannot be switched off (${mode})`, { skip: skipW }, async () => {
    const w = await worker((files) => job(files, "guard", "racer"), () => {}, { CODEX_TEST_MCP: mode });
    const done = await until(() => finished(w.cp.files, "guard"), 15000);
    w.stop();
    assert.ok(done, "job closed: " + [...w.cp.files.keys()].join(", "));
    assert.ok(w.cp.files.has("targi-jobs/guard.err") && !w.cp.files.has("targi-jobs/guard.out.jpg"));
    assert.equal(w.runs().length, 0, "codex exec never ran");
  });
}
