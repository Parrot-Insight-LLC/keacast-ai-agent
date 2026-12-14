"""RUNTIME — run on every invocation (fired nightly by the GitHub Actions workflow).

PAT-only mode: no vault. Loads the pre-created AGENT_ID / ENVIRONMENT_ID, starts ONE
session that mounts all three repos (cloned fresh = "pull latest"), streams the agent's
work, downloads the consolidated report, and emails it.

The agent pushes a branch `nightly-review/<date>` per repo (git auth is injected by the
Anthropic git proxy using GH_REPO_TOKEN). The GitHub Actions workflow opens the PRs.

Never calls agents.create() — the agent is created once by the setup step.
"""
import os
import sys
import ssl
import time
import smtplib
import datetime
import pathlib
from email.message import EmailMessage

import anthropic

# Windows consoles default to cp1252 and crash (UnicodeEncodeError) when streaming
# non-Latin1 agent output. Force UTF-8 so local runs don't die mid-review.
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except (AttributeError, ValueError):
    pass

AGENT_ID = os.environ["AGENT_ID"]
ENV_ID = os.environ["ENVIRONMENT_ID"]
# PAT with Contents: Read & write on the three repos (clone + push).
# NOT named GITHUB_TOKEN to avoid colliding with the Actions-injected token.
GH_REPO_TOKEN = os.environ["GH_REPO_TOKEN"]

REPOS = [
    "https://github.com/Parrot-Insight-LLC/keacast-ai-agent",
    "https://github.com/Parrot-Insight-LLC/cashflow-backend-api",
    "https://github.com/Parrot-Insight-LLC/cashflow-frontend",
]
REPORT_RECIPIENTS = ["gary.robinson2524@gmail.com", "tdrobinson94@gmail.com"]

client = anthropic.Anthropic()  # reads ANTHROPIC_API_KEY from env


def send_report_email(report_path: pathlib.Path, today: str) -> None:
    """Email the report via SMTP. Skips gracefully if SMTP env vars aren't set."""
    server = os.environ.get("SMTP_SERVER")
    port = os.environ.get("SMTP_PORT")
    username = os.environ.get("MAIL_USERNAME")
    password = os.environ.get("MAIL_PASSWORD")
    if not all([server, port, username, password]):
        print("\nSMTP not configured (SMTP_SERVER/SMTP_PORT/MAIL_USERNAME/MAIL_PASSWORD) "
              "— skipping email.", flush=True)
        return

    body = report_path.read_text(encoding="utf-8") if report_path else "No report was produced."
    msg = EmailMessage()
    msg["From"] = f"ParrotInsight Nightly Reviewer <{username}>"
    msg["To"] = ", ".join(REPORT_RECIPIENTS)
    msg["Subject"] = f"Nightly code review report — {today}"
    msg.set_content(body)
    if report_path:
        msg.add_attachment(
            report_path.read_bytes(),
            maintype="text", subtype="markdown", filename=report_path.name,
        )

    port = int(port)
    if port == 465:
        with smtplib.SMTP_SSL(server, port, context=ssl.create_default_context()) as s:
            s.login(username, password)
            s.send_message(msg)
    else:  # 587 / STARTTLS
        with smtplib.SMTP(server, port) as s:
            s.starttls(context=ssl.create_default_context())
            s.login(username, password)
            s.send_message(msg)
    print(f"\nEmailed report to {', '.join(REPORT_RECIPIENTS)}", flush=True)


def main() -> None:
    today = datetime.date.today().isoformat()
    branch = f"nightly-review/{today}"
    reports_dir = pathlib.Path("reports")
    reports_dir.mkdir(exist_ok=True)

    # Publish the branch name early so the CI PR step uses the exact value, even if the
    # session later fails.
    (reports_dir / "branch_name.txt").write_text(branch, encoding="utf-8")

    # Session creation blocks until all three repos are cloned & mounted — a bad repo URL
    # or token surfaces HERE, before any model tokens are spent.
    session = client.beta.sessions.create(
        agent=AGENT_ID,                       # string shorthand -> latest agent version
        environment_id=ENV_ID,
        title=f"Nightly review {today}",
        resources=[
            {
                "type": "github_repository",
                "url": url,
                "authorization_token": GH_REPO_TOKEN,
                # no "checkout" -> clones the repo's DEFAULT branch
            }
            for url in REPOS
        ],
    )
    print(f"Watch in Console: "
          f"https://platform.claude.com/workspaces/default/sessions/{session.id}",
          flush=True)

    # Stream-first, then send the kickoff (the full spec lives in the agent's system prompt).
    with client.beta.sessions.events.stream(session_id=session.id) as stream:
        client.beta.sessions.events.send(
            session_id=session.id,
            events=[{
                "type": "user.message",
                "content": [{
                    "type": "text",
                    "text": (
                        f"Run tonight's review. Today is {today}. Review all three mounted "
                        "repositories now, fix issues you are confident about, and for each repo "
                        f"with fixes create and push the branch `{branch}` (do NOT open PRs or push "
                        "to the default branch). Write the consolidated report to "
                        f"/mnt/session/outputs/nightly-review-{today}.md."
                    ),
                }],
            }],
        )

        for event in stream:
            if event.type == "agent.message":
                for block in event.content:
                    if block.type == "text":
                        print(block.text, end="", flush=True)
            elif event.type == "session.error":
                print(f"\n[session.error] {event}", flush=True)
            elif event.type == "session.status_terminated":
                break
            elif event.type == "session.status_idle":
                # Terminal idle = done (end_turn / retries_exhausted). 'requires_action'
                # would mean an interactive handler is pending — this agent has none
                # (no always_ask policies, no custom tools), so break either way.
                break

    # Brief indexing lag (~1-3s) between idle and outputs appearing — retry a few times.
    saved: list[pathlib.Path] = []
    for _ in range(4):
        files = client.beta.files.list(
            scope_id=session.id,
            betas=["managed-agents-2026-04-01"],
        )
        data = list(files.data)
        if data:
            for f in data:
                content = client.beta.files.download(f.id)
                out = reports_dir / os.path.basename(f.filename)
                content.write_to_file(str(out))
                saved.append(out)
                print(f"\nSaved report: {out}", flush=True)
            break
        time.sleep(2)
    else:
        print("\nNo output files found — the agent may not have written a report.", flush=True)

    # Email the consolidated report (the nightly-review-*.md, else whatever was saved).
    report = next((p for p in saved if p.name.startswith("nightly-review")),
                  saved[0] if saved else None)
    send_report_email(report, today)


if __name__ == "__main__":
    main()
