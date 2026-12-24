import { createHmac, timingSafeEqual } from "node:crypto";

// GitHub waits 10 seconds for an answer and UserJot 15, so all the work for one event must fit in 9.
const TIME_LIMIT_MS = 9000;
const NOT_STARTED = ["pending", "review", "planned"];

const sameBytes = (a, b) => a.length === b.length && timingSafeEqual(a, b);

/** Standard Webhooks v1, as UserJot signs. During a secret rotation the header holds two signatures. */
export function fromUserJot(headers, rawBody, secret, now = Date.now() / 1000) {
  const { "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": signatures } = headers;
  if (!id || !signatures || !/^[0-9]+$/.test(timestamp ?? "") || Math.abs(now - timestamp) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.`).update(rawBody).digest();
  return signatures
    .split(" ")
    .some((entry) => entry.startsWith("v1,") && sameBytes(Buffer.from(entry.slice(3), "base64"), expected));
}

export function fromGitHub(headers, rawBody, secret) {
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  return sameBytes(Buffer.from(headers["x-hub-signature-256"] ?? ""), Buffer.from(`sha256=${expected}`));
}

/** The request an issue belongs to, from a line such as "UserJot: REQ-12". */
export const linkedRequest = (issueBody) => /^UserJot: \[?([A-Z]+-\d+)\b/m.exec(issueBody ?? "")?.[1];

export function issueFor(request, label) {
  // Quoted, and with @names broken up, so feedback text cannot fake a link line or ping people on GitHub.
  const quoted = request.body
    .slice(0, 30_000)
    .replaceAll("@", "@\u200b")
    .split(/\r\n|[\n\r\u2028\u2029]/)
    .map((line) => `> ${line}`)
    .join("\n");
  return {
    title: request.title.slice(0, 256),
    body: `UserJot: [${request.identifier}](${request.url})\n\n${quoted}`,
    labels: [label],
  };
}

export function createSync({
  userjotToken,
  userjotSecret,
  userjotActor, // external_id of a teammate. With it, UserJot emails the people who asked.
  githubToken,
  githubSecret,
  githubRepo,
  label = "userjot",
  userjotApi = "https://api.userjot.com/v1",
  githubApi = "https://api.github.com",
}) {
  const creating = new Map();

  async function call(service, method, url, token, body, signal) {
    const response = await fetch(url, {
      method,
      signal,
      body: body && JSON.stringify(body),
      headers: {
        authorization: `Bearer ${token}`,
        "user-agent": "userjot-github",
        ...(body && { "content-type": "application/json" }),
      },
    });
    if (response.ok) return response.json();
    const error = new Error(`${service} answered ${response.status} to ${method} ${new URL(url).pathname}`);
    throw Object.assign(error, { status: response.status });
  }
  const userjot = (method, path, body, signal) =>
    call("UserJot", method, userjotApi + path, userjotToken, body, signal);
  const github = (method, path, body, signal) =>
    call("GitHub", method, `${githubApi}/repos/${githubRepo}${path}`, githubToken, body, signal);

  /** Undefined when the request is gone. A request merged into another one leads to that one. */
  async function getRequest(id, signal) {
    try {
      const { request } = await userjot("GET", `/requests/${encodeURIComponent(id)}`, undefined, signal);
      return request.merged_into ? await getRequest(request.merged_into.id, signal) : request;
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }

  // The link lives in the issue itself, so there is no database, and a repeated webhook finds the first issue.
  async function findIssue(request, signal) {
    for (let page = 1; ; page++) {
      const query = new URLSearchParams({ labels: label, state: "all", since: request.created_at, per_page: 100, page });
      const issues = await github("GET", `/issues?${query}`, undefined, signal);
      const found = issues.find((issue) => linkedRequest(issue.body) === request.identifier);
      if (found || issues.length < 100) return found;
    }
  }

  async function openIssue(id, signal) {
    // Read again: the event may be hours old, or carry only ids.
    const request = await getRequest(id, signal);
    if (!request || request.status !== "planned") return "Ignored: not planned any more";
    if (request.visibility !== "public") return "Ignored: the request is not public";
    const existing = await findIssue(request, signal);
    if (existing) return `Already linked to issue ${existing.number}`;
    const issue = await github("POST", "/issues", issueFor(request, label), signal);
    if (!issue.labels.some(({ name }) => name === label)) {
      console.error(`GitHub dropped the "${label}" label on issue ${issue.number}: the token needs write access`);
    }
    return `Opened issue ${issue.number}`;
  }

  async function moveRequest(id, status, from, signal) {
    const request = await getRequest(id, signal);
    if (!request) return "Ignored: no such request";
    if (!from.includes(request.status)) return `Ignored: already ${request.status}`;
    const actor = userjotActor && { external_id: userjotActor };
    await userjot("PATCH", `/requests/${request.id}/status`, { status, actor }, signal);
    return `${request.identifier} is now ${status}`;
  }

  async function onUserJot(event, signal) {
    if (event.type !== "request.status_changed") return "Ignored";
    if (event.data.changes?.status && event.data.changes.status.current !== "planned") return "Ignored";
    const { id } = event.data.request;
    // shortcut: this lock covers one process. Run one copy, or two copies could both open an issue.
    if (!creating.has(id)) creating.set(id, openIssue(id, signal).finally(() => creating.delete(id)));
    return creating.get(id);
  }

  async function onGitHub(name, { action, issue, repository }, signal) {
    if (name !== "issues" || repository.full_name.toLowerCase() !== githubRepo.toLowerCase()) return "Ignored";
    // Anyone can write "UserJot: REQ-1" in a public repository, but only the team can add the label.
    const id = issue.labels.some((each) => each.name === label) && linkedRequest(issue.body);
    if (!id) return "Ignored: not linked";
    if (action === "assigned") return moveRequest(id, "in_progress", NOT_STARTED, signal);
    if (action === "closed" && issue.state_reason === "completed") {
      return moveRequest(id, "completed", [...NOT_STARTED, "in_progress"], signal);
    }
    return "Ignored";
  }

  /** Answers one webhook. Anything but 200 makes UserJot try again, and shows as failed in GitHub. */
  return async function handle(path, headers, rawBody) {
    const isUserJot = path === "/webhooks/userjot";
    if (!isUserJot && path !== "/webhooks/github") return { status: 404, text: "Not found" };
    const genuine = isUserJot
      ? fromUserJot(headers, rawBody, userjotSecret)
      : fromGitHub(headers, rawBody, githubSecret);
    if (!genuine) return { status: 401, text: "Wrong signature" };
    try {
      const event = JSON.parse(rawBody);
      const signal = AbortSignal.timeout(TIME_LIMIT_MS);
      const text = isUserJot
        ? await onUserJot(event, signal)
        : await onGitHub(headers["x-github-event"], event, signal);
      return { status: 200, text };
    } catch (error) {
      console.error(error);
      return { status: 502, text: error.message };
    }
  };
}
