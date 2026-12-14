# ParrotInsight Nightly Reviewer (Managed Agent)

A Claude Managed Agent that, every night, clones the latest code from three repos,
reviews for bugs/vulnerabilities, fixes confident issues, pushes a branch per repo, and
writes a consolidated report. The CI workflow opens the pull requests.

Repos (cloned fresh from GitHub each run — your local `C:\...` copies are irrelevant):
- `Parrot-Insight-LLC/keacast-ai-agent`
- `Parrot-Insight-LLC/cashflow-backend-api`
- `Parrot-Insight-LLC/cashflow-frontend`

**Mode: PAT-only.** No GitHub MCP server, no vault. The agent pushes branches using a
single GitHub PAT (injected by the Anthropic git proxy — the token never enters the
container); `gh pr create` in the workflow opens the PRs.

## Architecture
- **Agent** (`reviewer.agent.yaml`) + **Environment** (`reviewer.environment.yaml`): created
  ONCE, reused every run. Control plane — managed with the `ant` CLI.
- **Session**: created every run by `run_nightly.py`. Data plane — the SDK.
- **Trigger**: `nightly-review.yml` (GitHub Actions). The `review` job runs the agent,
  then opens a PR for each branch the agent pushed.

## The one credential you need
A **single GitHub fine-grained PAT** scoped to the three repos, with:
- **Contents: Read & write** — clone + push branches
- **Pull requests: Read & write** — so `gh pr create` can open the PRs

That's the whole auth story. No OAuth, no vault.

## One-time setup
1. Install the `ant` CLI and authenticate (`ant auth login` or `ANTHROPIC_API_KEY`).
2. Create the agent and environment, capture the IDs:
   ```sh
   AGENT_ID=$(ant beta:agents create       < reviewer.agent.yaml       --transform id -r)
   ENV_ID=$(ant beta:environments create   < reviewer.environment.yaml --transform id -r)
   echo "$AGENT_ID  $ENV_ID"
   ```

## Schedule it
Put `nightly-review.yml` at `.github/workflows/nightly-review.yml` in a repo and add these
Actions secrets:
- `ANTHROPIC_API_KEY`
- `AGENT_ID` = `agent_01JjJDiBzYRzmvhxRKJn9Wk3`
- `ENVIRONMENT_ID` = `env_01QYcBe2wsquShFeRhbSMfDg`
- `REVIEW_GITHUB_PAT` — the PAT described above
- `SMTP_SERVER`, `SMTP_PORT`, `MAIL_USERNAME`, `MAIL_PASSWORD` — email delivery (below)

Use `workflow_dispatch` to run a test immediately.

## Email delivery
After each run the workflow emails the consolidated report (inline + attached) to
`gary.robinson2524@gmail.com` and `tdrobinson94@gmail.com`. Sending happens on the
runner, not in the agent — SMTP creds stay in Actions secrets.

For **Gmail** as the sender:
- `SMTP_SERVER` = `smtp.gmail.com`
- `SMTP_PORT` = `465`
- `MAIL_USERNAME` = the Gmail address you send from
- `MAIL_PASSWORD` = a Gmail **App Password** (requires 2FA on that account — a normal
  password won't work). Generate one at myaccount.google.com → Security → App passwords.

Any SMTP provider works (SendGrid, Mailgun, SES) — just set the four secrets accordingly
(use port 587 + `secure: false` in the workflow for STARTTLS providers). To change the
recipients, edit the `to:` line in `nightly-review.yml` **and** `REPORT_RECIPIENTS` in
`run_nightly.py`.

**Local runs email too.** `run_nightly.py` sends the same email (stdlib SMTP, no extra
deps) when `SMTP_SERVER` / `SMTP_PORT` / `MAIL_USERNAME` / `MAIL_PASSWORD` are set in the
environment; if they aren't, it skips email and just saves the report to `reports/`.
Port 465 → SSL, otherwise STARTTLS.

**Timing is set to 2 AM America/New_York, DST-aware.** Actions cron is UTC and ignores DST,
so the workflow schedules both candidate hours (`06:00` and `07:00` UTC) and a `gate` job
runs the review only when it is actually 02:00 in New York — exactly one fires each night.
If you move timezones, change `America/New_York` in the gate step and the two cron hours.

## How a run flows
1. `run_nightly.py` writes the branch name (`nightly-review/<date>`) to `reports/branch_name.txt`,
   then creates one session mounting all three repos at their default branch.
2. The agent reviews each repo, fixes confident issues, and `git push`es the
   `nightly-review/<date>` branch for any repo it changed (nothing pushed if clean).
3. It writes `nightly-review-<date>.md` to session outputs; the script downloads it to `reports/`.
4. The workflow's "Open pull requests" step checks each repo for the branch and runs
   `gh pr create --fill` (title/body from the commits, base = default branch).
5. The report is uploaded as a build artifact.

## Change the agent later
Edit `reviewer.agent.yaml`, then:
```sh
ant beta:agents update --agent-id "$AGENT_ID" --version <current> < reviewer.agent.yaml
```
Each update creates a new version; running sessions keep their pinned version.
