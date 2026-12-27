import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import worker from "../src/worker.js";
import { blockOutsideRequests, startFakeGitHub } from "./fake-github.js";

blockOutsideRequests();
console.error = () => {};

const ORIGIN = "https://annakreil.com";
const PASSWORD = "grüne wolken × 7";
const TOKEN = "github_pat_test_secret";
const DATA = 'const site = { intro: "ü ö × – 日本 🎞" };\n';

const repo = mkdtempSync(join(tmpdir(), "editor-api-"));
const git = (...args) =>
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });

git("init", "-q", "-b", "main");
mkdirSync(join(repo, "images/projekt1"), { recursive: true });
writeFileSync(join(repo, "data.js"), DATA);
for (const name of ["about.html", "imprint.html", "privacy.html", "style.css", "index.html"]) {
  writeFileSync(join(repo, name), `${name}\n`);
}
writeFileSync(join(repo, "images/projekt1/1.jpg"), "one");
writeFileSync(join(repo, "images/projekt1/2.mp4"), "two");
git("add", ".");
git("commit", "-qm", "start");
const START = git("rev-parse", "HEAD").trim();

const github = await startFakeGitHub({ repo, token: TOKEN });
after(async () => {
  await github.close();
  rmSync(repo, { recursive: true, force: true });
});

let env;
let visitor = 0;
beforeEach(() => {
  git("update-ref", "refs/heads/main", START);
  github.intercept = undefined;
  github.requests.length = 0;
  visitor += 1;
  env = {
    EDITOR_PASSWORD: PASSWORD,
    GITHUB_TOKEN: TOKEN,
    GITHUB_API: github.url,
    GITHUB_REPO: "annakreil/website",
    GITHUB_BRANCH: "main",
    ALLOWED_ORIGINS: "https://annakreil.com, https://www.annakreil.com",
  };
});

async function call(method, path, { body, token, headers = {}, raw } = {}) {
  const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body));
  const response = await worker.fetch(
    new Request(`https://api.test${path}`, {
      method,
      body: payload,
      duplex: "half",
      headers: {
        Origin: ORIGIN,
        "CF-Connecting-IP": `10.0.0.${visitor}`,
        ...(typeof payload === "string" && { "Content-Length": String(Buffer.byteLength(payload)) }),
        ...(token && { Authorization: `Bearer ${token}` }),
        ...headers,
      },
    }),
    env,
  );
  const text = await response.text();
  assert.ok(!text.includes(TOKEN) && !text.includes(PASSWORD), "no secret in any answer");
  return { status: response.status, headers: response.headers, json: text ? JSON.parse(text) : null };
}

const signIn = async () => (await call("POST", "/login", { body: { password: PASSWORD } })).json.token;
const main = () => git("rev-parse", "main").trim();
const expectError = (answer, status, error) => {
  assert.equal(answer.status, status);
  assert.deepEqual(answer.json, { error });
};
const publish = async (body, token) =>
  call("POST", "/publish", { token: token ?? (await signIn()), body: { head: START, message: "m", ...body } });

test("login gives a 12 hour session, also for a decomposed ü", async () => {
  const answer = await call("POST", "/login", { body: { password: PASSWORD.normalize("NFD") } });
  assert.equal(answer.status, 200);
  assert.ok(Math.abs(answer.json.expires - Date.now() - 12 * 3600e3) < 5000);
  assert.equal((await call("GET", "/state", { token: answer.json.token })).status, 200);
});

test("login refuses wrong passwords and malformed bodies", async () => {
  expectError(await call("POST", "/login", { body: { password: "nope" } }), 401, "wrong_password");
  expectError(await call("POST", "/login", { body: { password: ["x"] } }), 400, "bad_request");
  expectError(await call("POST", "/login", { raw: "{" }), 400, "bad_request");
  expectError(await call("POST", "/login", { body: { password: "x".repeat(5000) } }), 413, "too_large");
});

test("missing or weak secrets switch everything off", async () => {
  const token = await signIn();
  for (const change of [{ EDITOR_PASSWORD: undefined }, { EDITOR_PASSWORD: "ninechars" }, { GITHUB_TOKEN: undefined }, { GITHUB_TOKEN: " " }]) {
    const full = env;
    env = { ...env, ...change };
    const password = env.EDITOR_PASSWORD ?? "undefined";
    expectError(await call("POST", "/login", { body: { password } }), 500, "not_configured");
    expectError(await call("GET", "/state", { token }), 500, "not_configured");
    env = full;
  }
});

test("without the binding, an address gets ten tries a minute", async () => {
  for (let i = 0; i < 10; i++) expectError(await call("POST", "/login", { body: { password: "no" } }), 401, "wrong_password");
  expectError(await call("POST", "/login", { body: { password: PASSWORD } }), 429, "too_many_attempts");
  const elsewhere = { "CF-Connecting-IP": "10.9.9.9" };
  assert.equal((await call("POST", "/login", { body: { password: PASSWORD }, headers: elsewhere })).status, 200);
});

test("the binding decides, counts an IPv6 network as one, and has a fallback", async () => {
  const keys = [];
  env.LOGIN_LIMITER = { limit: async ({ key }) => (keys.push(key), { success: false }) };
  for (const ip of ["2001:db8:1:2:3::4", "2001:db8:1:2:ffff:1:1:1", "2001:db8::1", "1.2.3.4"]) {
    const answer = await call("POST", "/login", { body: { password: PASSWORD }, headers: { "CF-Connecting-IP": ip } });
    expectError(answer, 429, "too_many_attempts");
  }
  assert.deepEqual(keys, ["2001:db8:1:2", "2001:db8:1:2", "2001:db8:0:0", "1.2.3.4"]);
  env.LOGIN_LIMITER = { limit: async () => { throw new Error("down"); } };
  assert.ok(await signIn());
});

test("sessions cannot be forged, extended, outlived or kept after a secret changes", async () => {
  const token = await signIn();
  const [expires, signature] = token.split(".");
  const bad = [undefined, "x", `${Number(expires) + 1}.${signature}`, `${expires}.${"0".repeat(64)}`, `${token} `.padEnd(90, "0")];
  for (const value of bad) expectError(await call("GET", "/state", { token: value }), 401, "signed_out");
  expectError(await call("GET", "/nothing"), 401, "signed_out");

  const realNow = Date.now;
  Date.now = () => Number(expires) + 1;
  try {
    expectError(await call("GET", "/state", { token }), 401, "signed_out");
  } finally {
    Date.now = realNow;
  }
  for (const change of [{ EDITOR_PASSWORD: "another password" }, { GITHUB_TOKEN: "another token" }]) {
    const full = env;
    env = { ...env, ...change };
    expectError(await call("GET", "/state", { token }), 401, "signed_out");
    env = full;
  }
});

test("only the site's own pages get CORS access", async () => {
  const preflight = await call("OPTIONS", "/publish");
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.match(preflight.headers.get("Access-Control-Allow-Headers"), /Authorization/);
  for (const origin of ["https://evil.example", "https://annakreil.com.evil.example", "null"]) {
    const answer = await call("POST", "/login", { body: { password: PASSWORD }, headers: { Origin: origin } });
    expectError(answer, 403, "origin_not_allowed");
    assert.equal(answer.headers.get("Access-Control-Allow-Origin"), null);
  }
  const failed = await call("GET", "/state");
  assert.equal(failed.headers.get("Access-Control-Allow-Origin"), ORIGIN, "errors are readable too");
});

test("state returns the files as proper UTF-8", async () => {
  const { json } = await call("GET", "/state", { token: await signIn() });
  assert.equal(json.head, START);
  assert.equal(json.files["data.js"], DATA);
  assert.deepEqual(Object.keys(json.files).sort(), ["about.html", "data.js", "imprint.html", "privacy.html", "style.css"]);
  assert.deepEqual(json.media, ["images/projekt1/1.jpg", "images/projekt1/2.mp4"]);
  assert.ok(github.requests.every(({ headers }) => headers["user-agent"] === "annakreil-editor"));
});

test("upload and publish make exactly one commit", async () => {
  const token = await signIn();
  const bytes = Buffer.from([0, 255, 128, 10]);
  const upload = await call("POST", "/blob", { token, body: { content: bytes.toString("base64"), encoding: "base64" } });
  assert.equal(upload.status, 200);

  const answer = await publish(
    {
      message: "Neu: ü\n\nCo-Authored-By: x",
      text: { "data.js": "ö × ü" },
      media: [{ path: "images/projekt14/neu-1.webp", sha: upload.json.sha }],
      remove: ["images/projekt1/1.jpg", "images/projekt1/already-gone.jpg"],
    },
    token,
  );
  assert.equal(answer.status, 200);
  assert.equal(answer.json.head, main());
  assert.equal(git("rev-parse", "main^").trim(), START);
  assert.equal(git("log", "-1", "--format=%B", "main").trim(), "Neu: ü Co-Authored-By: x");
  assert.equal(git("show", "main:data.js"), "ö × ü");
  assert.deepEqual(execFileSync("git", ["-C", repo, "show", "main:images/projekt14/neu-1.webp"]), bytes);
  const changed = git("diff", "--name-status", "--no-renames", START, "main").trim().split("\n");
  assert.deepEqual(changed, ["M\tdata.js", "D\timages/projekt1/1.jpg", "A\timages/projekt14/neu-1.webp"]);
});

test("publishing without a change makes no commit", async () => {
  for (const body of [{}, { text: { "data.js": DATA } }, { remove: ["images/projekt1/gone.jpg"] }]) {
    assert.deepEqual((await publish(body)).json, { head: START });
  }
  assert.equal(main(), START);
});

test("dangerous paths are refused before GitHub is asked", async () => {
  const token = await signIn();
  const sha = "a".repeat(40);
  const bad = [
    "images/projekt1/../../index.html", "images/projekt1/..jpg", "images/projekt1/a..jpg", "images/projekt1/.a.jpg",
    "images/projekt1/%2e%2e.jpg", "images/projekt1/a%2f.jpg", "images/projekt1/a b.jpg", "images/projekt1/ü.jpg",
    "images/projekt1/a.jpg\n", "images/projekt1/a\0.jpg", "images/projekt1/a.svg", "images/projekt1/a.html", "images/projekt1/a.jpg.js",
    "images/projekt1/sub/a.jpg", "images/projekt01/a.jpg", "images/projekt/a.jpg", "images/projekt-1/a.jpg", "images/a.jpg",
    "Images/projekt1/a.jpg", "images/Projekt1/a.jpg", "/images/projekt1/a.jpg", "./images/projekt1/a.jpg",
    "images\\projekt1\\a.jpg", "images//projekt1/a.jpg", ".git/config", "CNAME", "", null, 7, ["images/projekt1/1.jpg"],
  ];
  for (const path of bad) {
    expectError(await publish({ media: [{ path, sha }] }, token), 400, "bad_path");
    expectError(await publish({ remove: [path] }, token), 400, "bad_path");
  }
  for (const path of ["index.html", "script.js", "Data.js", "./data.js", "CNAME", "__proto__", "images/projekt1/1.jpg"]) {
    const raw = `{"head":"${START}","message":"m","text":{${JSON.stringify(path)}:"x"}}`;
    expectError(await call("POST", "/publish", { token, raw }), 400, "bad_path");
  }
  const twice = "images/projekt1/1.jpg";
  expectError(await publish({ media: [{ path: twice, sha }], remove: [twice] }, token), 400, "bad_path");
  expectError(await publish({ media: [{ path: twice, sha }], remove: ["images/projekt1/1.JPG"] }, token), 400, "bad_path");
  expectError(await publish({ remove: [twice, twice] }, token), 400, "bad_path");
  assert.equal(github.requests.length, 0);
});

test("malformed publish requests are refused", async () => {
  const token = await signIn();
  const bad = [{ head: "main" }, { head: null }, { message: 1 }, { text: [] }, { text: { "data.js": 1 } }, { media: {} }, { media: [null] }, { media: [{ path: "images/projekt1/a.jpg", sha: "x" }] }, { remove: "a" }];
  for (const body of bad) expectError(await publish(body, token), 400, "bad_request");
});

const saveElsewhere = () => {
  const commit = git("commit-tree", `${START}^{tree}`, "-p", START, "-m", "someone else").trim();
  git("update-ref", "refs/heads/main", commit);
  return commit;
};

test("a stale head never overwrites newer work", async () => {
  const newer = saveElsewhere();
  expectError(await publish({ text: { "data.js": "old" } }), 409, "changed_elsewhere");
  assert.equal(main(), newer);
});

test("a save landing in the middle of publishing is not overwritten", async () => {
  let newer;
  github.intercept = ({ method }) => {
    if (method === "PATCH") newer = saveElsewhere();
  };
  expectError(await publish({ text: { "data.js": "old" } }), 409, "changed_elsewhere");
  assert.ok(newer);
  assert.equal(main(), newer);
});

test("a lost answer to a successful save still counts as saved", async () => {
  github.intercept = async ({ method, path }) => {
    if (method !== "PATCH") return;
    github.intercept = undefined;
    const latest = git("fsck", "--unreachable", "--no-reflogs").match(/commit (\w+)/g).map((line) => line.slice(7));
    const saved = latest.find((sha) => git("show", `${sha}:data.js`) === "lost answer");
    git("update-ref", path.replace(/.*\/git\//, ""), saved);
    return { status: 502, body: {} };
  };
  const answer = await publish({ text: { "data.js": "lost answer" } });
  assert.equal(answer.status, 200);
  assert.equal(answer.json.head, main());
});

test("GitHub failures become short codes without details", async () => {
  const token = await signIn();
  const cases = [
    [{ status: 401 }, "github_token"],
    [{ status: 403 }, "github_token"],
    [{ status: 403, headers: { "X-RateLimit-Remaining": "0" } }, "github_error"],
    [{ status: 429 }, "github_error"],
    [{ status: 500 }, "github_error"],
    [{ status: 301, headers: { Location: "http://127.0.0.1:1/" } }, "github_error"],
  ];
  for (const [answer, code] of cases) {
    github.intercept = () => ({ body: { message: `details ${TOKEN}` }, ...answer });
    expectError(await call("GET", "/state", { token }), 502, code);
    expectError(await call("POST", "/blob", { token, body: {} }), 502, code);
    expectError(await publish({ text: { "data.js": "x" } }, token), 502, code);
  }
  github.intercept = ({ method }) => method === "PATCH" && { status: 422, body: { message: "Protected branch" } } || undefined;
  expectError(await publish({ text: { "data.js": "x" } }, token), 502, "github_error");
  env.GITHUB_API = "http://127.0.0.1:1";
  expectError(await call("GET", "/state", { token }), 502, "github_error");
});

test("uploads over 50 MB or of unknown size are refused", async () => {
  const token = await signIn();
  expectError(await call("POST", "/blob", { token, raw: "{}", headers: { "Content-Length": "52428801" } }), 413, "too_large");
  expectError(await call("POST", "/blob", { token, raw: new Blob(["{}"]).stream() }), 413, "too_large");
  assert.equal(github.requests.length, 0);
});

test("uploads are streamed, not collected first", async () => {
  const token = await signIn();
  const parts = ['{"encoding":"base64","content":"', '/+8="}'];
  let arrived;
  const reachedGitHub = new Promise((resolve) => (arrived = resolve));
  github.intercept = () => arrived();
  const stream = new ReadableStream({
    async pull(controller) {
      controller.enqueue(Buffer.from(parts.shift()));
      if (parts.length) return;
      controller.close();
    },
  }, { highWaterMark: 0 });
  const slow = stream.pipeThrough(new TransformStream({
    async transform(chunk, controller) {
      // The end is only sent once GitHub has already received the beginning.
      if (!parts.length) await reachedGitHub;
      controller.enqueue(chunk);
    },
  }));
  const answer = await call("POST", "/blob", { token, raw: slow, headers: { "Content-Length": "38" } });
  assert.equal(answer.status, 200);
  assert.deepEqual(execFileSync("git", ["-C", repo, "cat-file", "blob", answer.json.sha]), Buffer.from([255, 239]));
});
