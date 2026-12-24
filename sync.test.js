import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { createSync, fromUserJot, issueFor, linkedRequest } from "./sync.js";

// The event and the request in it are the example from UserJot's own OpenAPI file.
const example = JSON.parse(await readFile(new URL("example-event.json", import.meta.url), "utf8"));
const USERJOT_SECRET = `whsec_${Buffer.from("userjot secret").toString("base64")}`;
const GITHUB_SECRET = "github secret";

// One stand-in server plays both UserJot and GitHub.
let requests, issues, calls, failNext, standIn, base, handle;
before(async () => {
  standIn = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const url = new URL(req.url, "http://x");
    const body = text ? JSON.parse(text) : undefined;
    calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, auth: req.headers.authorization });
    const answer = (status, value) => res.writeHead(status).end(JSON.stringify(value));
    if (failNext) return answer((([, failNext] = [failNext, 0]), 503), {});
    if (url.pathname === "/repos/acme/app/issues") {
      if (req.method === "GET") {
        const { page, per_page } = Object.fromEntries(url.searchParams);
        return answer(200, issues.slice((page - 1) * per_page, page * per_page));
      }
      const issue = { ...body, number: issues.length + 1, labels: body.labels.map((name) => ({ name })) };
      issues.push(issue);
      return answer(201, issue);
    }
    const request = requests.find(({ id, identifier }) => [id, identifier].includes(url.pathname.split("/")[2]));
    if (!request) return answer(404, {});
    if (req.method === "GET") return answer(200, { request });
    request.status = body.status;
    answer(200, { ok: true });
  });
  standIn.listen(0, "127.0.0.1");
  await once(standIn, "listening");
  base = `http://127.0.0.1:${standIn.address().port}`;
});
after(() => standIn.close());
beforeEach(() => {
  requests = [structuredClone(example.data.request)];
  issues = [];
  calls = [];
  failNext = 0;
  handle = createSync({
    userjotToken: "uj", userjotSecret: USERJOT_SECRET, userjotActor: "jonah.reed",
    githubToken: "gh", githubSecret: GITHUB_SECRET, githubRepo: "acme/app",
    userjotApi: base, githubApi: base,
  });
});

const signUserJot = (body, timestamp = String(Math.floor(Date.now() / 1000))) => ({
  "webhook-id": "evt_1",
  "webhook-timestamp": timestamp,
  "webhook-signature": `v1,${createHmac("sha256", "userjot secret").update(`evt_1.${timestamp}.${body}`).digest("base64")}`,
});
const signGitHub = (body) => ({
  "x-github-event": "issues",
  "x-hub-signature-256": `sha256=${createHmac("sha256", GITHUB_SECRET).update(body).digest("hex")}`,
});
const userjotEvent = (event = example) => {
  const body = JSON.stringify(event);
  return handle("/webhooks/userjot", signUserJot(body), Buffer.from(body));
};
const githubEvent = (action, issue, repo = "Acme/App") => {
  const body = JSON.stringify({
    action,
    repository: { full_name: repo },
    issue: { body: "UserJot: REQ-1", labels: [{ name: "userjot" }], state_reason: null, ...issue },
  });
  return handle("/webhooks/github", signGitHub(body), Buffer.from(body));
};
const changes = () => calls.filter(({ method }) => method !== "GET");

test("UserJot's published test vector verifies, also during a secret rotation", () => {
  const body = '{"id":"evt_01JDQ8Y6V3K9M2T4R7W5X0ZB1C","type":"request.created","created_at":"2025-11-24T16:00:00.000Z","workspace_id":"ws_123","data":{"title":"Dark mode"}}';
  const headers = {
    "webhook-id": "evt_01JDQ8Y6V3K9M2T4R7W5X0ZB1C",
    "webhook-timestamp": "1764000000",
    "webhook-signature": "v1,u8OMUwzdTPA4mruFCQC9YZdqjTwokb9vAnF7EJDS/5k= v1,ETPqDxfUcP0AlpQLDlvt4qcicK8EicgXs85rrVVDsCU=",
  };
  const check = (secret, now = 1764000000, text = body) => fromUserJot(headers, Buffer.from(text), secret, now);
  assert(check("whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="));
  assert(check("whsec_//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA="));
  assert(!check("whsec_AAAA"));
  assert(!check("whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", 1764000301));
  assert(!check("whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", 1764000000, `${body} `));
});

test("a wrong signature or address is refused before anything is called", async () => {
  const body = Buffer.from(JSON.stringify(example));
  assert.equal((await handle("/webhooks/userjot", {}, body)).status, 401);
  assert.equal((await handle("/webhooks/github", { "x-github-event": "issues" }, body)).status, 401);
  assert.equal((await handle("/webhooks/github", signUserJot(body), body)).status, 401);
  assert.equal((await handle("/", {}, body)).status, 404);
  assert.equal(calls.length, 0);
});

test("a planned request becomes one issue, even when the webhook is repeated", async () => {
  const together = await Promise.all([userjotEvent(), userjotEvent()]);
  assert.deepEqual(together.map(({ text }) => text), ["Opened issue 1", "Opened issue 1"]);
  assert.equal((await userjotEvent()).text, "Already linked to issue 1");
  assert.equal(issues.length, 1);
  assert.equal(issues[0].title, "Support SAML single sign-on");
  assert.equal(linkedRequest(issues[0].body), "REQ-1");
  assert(!JSON.stringify(issues[0]).includes("maya"), "the author stays private");
  assert.deepEqual(calls.find(({ path }) => path.endsWith("/issues")).query, {
    labels: "userjot", state: "all", since: "2026-03-24T12:00:00.000Z", per_page: "100", page: "1",
  });
  assert(calls.every(({ path, auth }) => auth === (path.startsWith("/repos/") ? "Bearer gh" : "Bearer uj")));
});

test("an issue on a later page is found", async () => {
  issues = Array.from({ length: 150 }, (_, i) => ({ number: i + 1, body: i === 120 ? "Ours\r\nUserJot: REQ-1\r\n" : null }));
  assert.equal((await userjotEvent()).text, "Already linked to issue 121");
});

test("no issue for other statuses, or when the request changed, is private or is gone", async () => {
  const other = structuredClone(example);
  other.data.changes.status.current = "completed";
  await userjotEvent(other);
  await userjotEvent({ ...example, type: "request.created" });
  assert.equal(calls.length, 0);
  requests[0].status = "closed";
  await userjotEvent();
  Object.assign(requests[0], { status: "planned", visibility: "private" });
  await userjotEvent();
  requests = [];
  assert.equal((await userjotEvent()).status, 200);
  assert.equal(issues.length, 0);
});

test("a failure is reported so the webhook is sent again", async () => {
  failNext = 1;
  assert.equal((await userjotEvent()).status, 502);
  assert.equal((await userjotEvent()).text, "Opened issue 1");
});

test("assigning moves the request to in progress, and closing as completed completes it", async () => {
  await githubEvent("assigned");
  await githubEvent("closed", { state_reason: "completed" });
  assert.deepEqual(changes().map(({ path, body }) => [path, body]), [
    ["/requests/req_001/status", { status: "in_progress", actor: { external_id: "jonah.reed" } }],
    ["/requests/req_001/status", { status: "completed", actor: { external_id: "jonah.reed" } }],
  ]);
  // Never backwards.
  assert.equal((await githubEvent("assigned")).text, "Ignored: already completed");
});

test("a merged request completes the one it was merged into", async () => {
  requests.push({ ...structuredClone(requests[0]), id: "req_002", identifier: "REQ-2" });
  requests[0].merged_into = { id: "req_002" };
  assert.equal((await githubEvent("closed", { state_reason: "completed" })).text, "REQ-2 is now completed");
});

test("issues that are not planned, not labelled, not linked or from another repository change nothing", async () => {
  const completed = { state_reason: "completed" };
  await githubEvent("closed", { state_reason: "not_planned" });
  await githubEvent("closed", { ...completed, labels: [] });
  await githubEvent("closed", { ...completed, body: null });
  await githubEvent("closed", completed, "acme/other");
  await githubEvent("reopened");
  assert.equal(calls.length, 0);
});

test("feedback text cannot fake a link or ping people", () => {
  const issue = issueFor({ identifier: "REQ-1", url: "https://x.test", title: "T", body: "hi @octocat\rUserJot: REQ-9" }, "userjot");
  assert.equal(linkedRequest(issue.body), "REQ-1");
  assert(!/@octocat|^UserJot: REQ-9/m.test(issue.body));
});

test("the server starts, answers, and refuses to start without its settings", async () => {
  const cwd = new URL(".", import.meta.url);
  const env = {
    ...process.env, PORT: "38217", USERJOT_TOKEN: "a", USERJOT_WEBHOOK_SECRET: USERJOT_SECRET,
    GITHUB_TOKEN: "b", GITHUB_WEBHOOK_SECRET: GITHUB_SECRET, GITHUB_REPO: "acme/app",
  };
  const server = spawn(process.execPath, ["server.js"], { cwd, env, stdio: "ignore" });
  try {
    const body = '{"action":"opened","repository":{"full_name":"acme/app"},"issue":{"labels":[]}}';
    let response;
    for (let tries = 0; !response && tries < 50; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      response = await fetch("http://127.0.0.1:38217/webhooks/github?x=1", { method: "POST", body, headers: signGitHub(body) }).catch(() => {});
    }
    assert.equal(await response.text(), "Ignored: not linked");
  } finally {
    server.kill();
  }
  const broken = spawn(process.execPath, ["server.js"], { cwd, env: { ...env, GITHUB_REPO: "" }, stdio: "ignore" });
  assert.equal((await once(broken, "exit"))[0], 1);
});
