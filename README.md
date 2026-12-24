# UserJot ↔ GitHub Issues (unofficial sample)

A small server that links a [UserJot](https://userjot.com) board to GitHub issues, using UserJot's public API and webhooks. Built by Vivek Kumar Sulaniya. Not affiliated with UserJot.

| When | Then |
|---|---|
| A public request moves to **Planned** | A GitHub issue opens with its title, text and a link back |
| The linked issue is **assigned** | The request moves to **In Progress** |
| The linked issue is **closed as completed** | The request moves to **Completed**, and the people who asked are emailed (if you set an actor) |

This follows UserJot's own Linear integration: requests only move forward, and an issue closed as "not planned" changes nothing.

**Link an issue you already have:** add the line `UserJot: REQ-12` to its text and give it the `userjot` label.

## Set up

Needs Node 20 or later and nothing else: no packages, no database. The link is that line in the issue.

| Setting | Value |
|---|---|
| `USERJOT_TOKEN` | Settings → MCP & API |
| `USERJOT_WEBHOOK_SECRET` | From a webhook to `https://your-host/webhooks/userjot`, event `request.status_changed` (Pro plan) |
| `USERJOT_ACTOR` | Optional: the `external_id` of a teammate. With it, UserJot emails everyone who asked |
| `GITHUB_REPO` | `owner/name` |
| `GITHUB_TOKEN` | A fine-grained token for that repository with Issues: read and write |
| `GITHUB_WEBHOOK_SECRET` | From a webhook to `https://your-host/webhooks/github`, type `application/json`, event Issues |

```
npm start
```

## Details

- **Repeats:** UserJot can send an event twice. The server looks for the linked issue first, so only one opens. Run one copy of the server.
- **Failures:** the webhook gets a 502. UserJot then tries again by itself; GitHub does not, so use Redeliver there.
- **Privacy:** private requests are skipped, and the author's name and email never go to GitHub. `@names` in feedback do not ping anyone.
- **Trust:** only issues with the `userjot` label count, because anyone can write text in a public repository but only your team can add labels. The author of a labelled issue can still edit its link line.

## Tests

`npm test` runs against a local stand-in for both services, using UserJot's published signature test values and example event. It has not been run with real accounts yet.
