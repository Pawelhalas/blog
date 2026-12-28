import { appendFileSync } from "node:fs";

import { writeMode, notifyMode } from "./lib/mode.mjs";
import { gh, say, openIssues, raise, LABELS } from "./lib/notify.mjs";
import { addedPost, nextWakeup, shouldMerge } from "./lib/publish-rules.mjs";

/**
 * Publishes prepared posts, on schedule, with nobody watching.
 *
 * This is the step that used to be Pawel clicking Merge. It looks at every open
 * release pull request and merges at most one.
 *
 * Why a scheduled job rather than GitHub's own auto-merge: auto-merge fires the
 * instant checks go green, which leaves no window to catch a mistake and no way
 * to honour a pubDatetime in the future. Polling gives both for free — the hold
 * window and the schedule are the same mechanism.
 *
 * What the schedule does NOT give is punctuality. GitHub delays scheduled runs
 * on a quiet repository and drops them under load: the half-hourly cron here
 * actually fired 8.6 to 17.5 HOURS apart through December 2026, median 14.1,
 * so a post that came
 * due at 23:27 sat until the next afternoon. The gates were all correct; the
 * run that would have noticed simply never came.
 *
 * So a run does not only decide once and exit. While something is pending for a
 * reason that time alone will clear — inside its hold window, or scheduled for
 * later today — the run waits for that moment and asks again, up to
 * WAIT_MINUTES. Waiting is not weakening: every gate is recomputed from scratch
 * on each pass against freshly fetched pull requests, so a `hold` label added
 * during the wait stops the merge exactly as it would have between two runs.
 *
 * The triggers decide only WHEN to recompute, never WHAT to merge. Nothing in
 * this script reads the event payload; a workflow_run from release.yml is worth
 * no more than a cron tick. That is deliberate on a public repository where the
 * merge is unattended.
 *
 * One merge per run, deliberately. Two merges racing would queue two runs of
 * post-publish.yml against the same log file, and a serial history is easier to
 * read afterwards than a fast one.
 */

const WRITE_ENABLED = process.env.WRITE_ENABLED === "true";
const DRY_RUN = process.env.DRY_RUN === "true";
const MODE = writeMode({ writeEnabled: WRITE_ENABLED, dryRun: DRY_RUN });
const NOTIFY = notifyMode({ dryRun: DRY_RUN });
const HOLD_MINUTES = Number(process.env.HOLD_MINUTES || 60);
/**
 * How long one run may stay alive waiting for something that is nearly due.
 *
 * Zero means the old behaviour: decide once, exit, leave the rest to the next
 * run. The workflow sets a real budget; a local run gets zero so it still
 * answers immediately.
 *
 * A dry run gets zero too, whatever the workflow passes. Its entire value is a
 * fast answer about what WOULD happen, and the environment default could not
 * give it that: the workflow hands every dispatch WAIT_MINUTES=75, dry or not,
 * so `-f dry_run=true` against a post inside its hold window would sit for the
 * rest of that window before printing a verdict it already knew. The wait
 * exists to publish a post on time, and a dry run publishes nothing.
 *
 * Must stay below the job's `timeout-minutes`, or the wait ends as a red run
 * rather than a published post.
 */
const WAIT_MINUTES = DRY_RUN ? 0 : Number(process.env.WAIT_MINUTES || 0);
/**
 * How often to re-ask while a required check is still running. A check has no
 * announced finishing time, so this one cannot be slept through precisely.
 */
const POLL_MINUTES = Number(process.env.POLL_MINUTES || 2);
const MINUTE_MS = 60 * 1000;

/**
 * Sleep, synchronously, because everything else here is.
 *
 * `gh` is execFileSync and the decision is a pure function; making main() async
 * to hold a timer would be the only async thing in the file.
 */
function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
/**
 * The checks that must be green, named rather than inferred.
 *
 * Must stay in step with branch protection's required contexts. Naming them is
 * what stops the decision depending on whatever the status rollup happens to
 * include - a preview deployment that never concludes would otherwise block
 * every publish, or be quietly absent and gate nothing.
 */
const REQUIRED_CHECKS = (
  process.env.REQUIRED_CHECKS || "Code standards & build,Automation tests"
)
  .split(",")
  .map(name => name.trim())
  .filter(Boolean);

/**
 * Said on every pass; written to the job summary only once, at the end.
 *
 * A run that waits re-decides several times, and the summary should show what
 * was finally true rather than a stack of superseded queues. The full log still
 * carries every pass.
 */
const pending = [];
function summary(markdown) {
  say(markdown);
  pending.push(markdown);
}
function flushSummary() {
  if (process.env.GITHUB_STEP_SUMMARY && pending.length > 0) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${pending.join("\n")}\n`);
  }
  pending.length = 0;
}

/** Only pull requests this pipeline opened are ever candidates. */
function releasePullRequests() {
  const prs = JSON.parse(
    gh(
      "pr",
      "list",
      "--state",
      "open",
      "--base",
      "main",
      "--limit",
      "50",
      "--json",
      "number,title,headRefName,labels,createdAt,mergeable,files,statusCheckRollup"
    )
  );
  return prs.filter(
    pr =>
      pr.headRefName.startsWith("release/") &&
      pr.labels.some(label => label.name === LABELS.automatedRelease.name)
  );
}

/**
 * When this post is due, or why that could not be established.
 *
 * Fails **closed**. The entire purpose of the schedule is to not publish before
 * a date, so "I could not work out the date" must never resolve to "publish
 * now". It used to: the lookup caught its own errors and returned null, null
 * meant no schedule, and no schedule meant go. A post scheduled for four days
 * later published itself within the minute, and the run log showed only "all
 * gates clear" — the fact it was missing the date was nowhere.
 */
function scheduleOf(pr) {
  const added = addedPost(pr.files);
  if (added.length !== 1) {
    return {
      error: `expected exactly one added post, found ${added.length}: ${added.map(f => f.path).join(", ") || "none"}`,
    };
  }
  let decoded;
  try {
    const text = gh(
      "api",
      `repos/{owner}/{repo}/contents/${added[0].path}?ref=${pr.headRefName}`,
      "--jq",
      ".content"
    );
    decoded = Buffer.from(text, "base64").toString("utf8");
  } catch (error) {
    return {
      error: `could not read ${added[0].path}: ${error.message.split("\n")[0]}`,
    };
  }
  const found = decoded.match(/^pubDatetime:\s*(.+)$/m)?.[1]?.trim();
  if (!found) {
    // release.mjs always writes one, authored or generated. Its absence means
    // the wrong file was read, not that the post is unscheduled.
    return { error: `${added[0].path} has no pubDatetime - refusing to guess` };
  }
  return { value: found };
}

/**
 * Every open release pull request, judged. One pass over the queue.
 *
 * Re-fetched from scratch on every pass rather than updated in place: the facts
 * that matter most here are the ones that change while a run waits.
 */
function evaluateQueue() {
  const prs = releasePullRequests();
  return prs.map(pr => {
    const schedule = scheduleOf(pr);
    if (schedule.error) {
      return {
        pr,
        decision: {
          merge: false,
          reason: schedule.error,
          blocking: true,
          readyAt: null,
          awaitingChecks: false,
        },
      };
    }
    const decision = shouldMerge({
      checks: (pr.statusCheckRollup ?? []).map(check => ({
        name: check.name ?? check.context,
        // The REST rollup uses `state`, the checks API uses `conclusion`.
        conclusion:
          check.conclusion ||
          (check.state === "SUCCESS"
            ? "SUCCESS"
            : check.state === "FAILURE" || check.state === "ERROR"
              ? "FAILURE"
              : null),
      })),
      pubDatetime: schedule.value,
      openedAt: pr.createdAt,
      labels: pr.labels.map(label => label.name),
      requiredChecks: REQUIRED_CHECKS,
      changedPaths: pr.files.map(file => file.path),
      mergeable: pr.mergeable !== "CONFLICTING",
      holdMinutes: HOLD_MINUTES,
    });
    return { pr, decision, schedule: schedule.value };
  });
}

function reportQueue(verdicts) {
  summary(
    `## Release queue\n\n` +
      verdicts
        .map(
          ({ pr, decision, schedule }) =>
            `- ${decision.merge ? "✅" : decision.blocking ? "⛔" : "⏳"} **#${pr.number}** ${pr.title} — ${decision.reason}` +
            // The inputs, not just the verdict. A wrong input produced a
            // perfectly reasonable-looking "all gates clear" once, and nothing
            // in the log said which facts it had decided on.
            `\n  <sub>scheduled ${schedule ?? "—"} · opened ${pr.createdAt} · labels ${pr.labels.map(l => l.name).join("/") || "none"} · ${pr.files.length} file(s)</sub>`
        )
        .join("\n")
  );
}

function main() {
  say(MODE.banner);
  say(NOTIFY.banner);

  const deadline = Date.now() + WAIT_MINUTES * MINUTE_MS;
  // Raised at most once per pull request per run, so a waiting run does not
  // file the same urgent issue on every pass.
  const raised = new Set();
  const existingIssues = openIssues();

  for (;;) {
    // Only the last pass's queue reaches the job summary; the log keeps them all.
    pending.length = 0;

    const verdicts = evaluateQueue();
    if (verdicts.length === 0) {
      summary("No release pull requests are open. Nothing to publish.");
      return;
    }

    reportQueue(verdicts);

    // Blocked pull requests are the ones a human has to see. The title is built
    // from the PR number so repeated runs cannot file it twice.
    for (const { pr, decision } of verdicts) {
      if (!decision.blocking || raised.has(pr.number)) continue;
      raised.add(pr.number);
      raise({
        title: `Publishing blocked: #${pr.number}`,
        body: [
          `\`${pr.title}\` cannot publish itself.`,
          "",
          `**Reason:** ${decision.reason}`,
          "",
          `Pull request: ${pr.number ? `#${pr.number}` : "unknown"}`,
          "",
          "The pull request is still open and nothing was merged. Fixing the cause and",
          "pushing to the branch is enough — the pipeline is resumable, and this issue",
          "will not reopen once the publish succeeds.",
        ].join("\n"),
        labels: [LABELS.urgent.name],
        mode: NOTIFY,
        existing: existingIssues,
      });
    }

    const winner = verdicts.find(({ decision }) => decision.merge);
    if (winner) {
      if (!MODE.may) {
        summary(
          `\n**Nothing merged — ${MODE.blockedBy}.** In CI with writes enabled, ` +
            `#${winner.pr.number} (${winner.pr.title}) would have been squash-merged and published.`
        );
        return;
      }
      gh("pr", "merge", String(winner.pr.number), "--squash");
      summary(
        `\n**Published #${winner.pr.number}** — ${winner.pr.title}.\n\n` +
          "Cloudflare deploys on merge; `post-publish.yml` records it in the release log."
      );
      return;
    }

    const wake = nextWakeup(
      verdicts.map(({ decision }) => decision),
      { now: Date.now(), deadline, pollMs: POLL_MINUTES * MINUTE_MS }
    );
    if (wake === null) {
      summary(
        "\nNothing is ready to publish this run." +
          (WAIT_MINUTES > 0
            ? " Nothing becomes ready within this run's " +
              `${WAIT_MINUTES}-minute wait either, so the schedule takes it from here.`
            : "")
      );
      return;
    }

    const waitMs = wake - Date.now();
    summary(
      `\nWaiting ${
        // Rounding seconds up to "1 min" made a 6-second poll read as a minute,
        // and this log is the only account anyone gets of an unattended run.
        waitMs < MINUTE_MS
          ? `${Math.ceil(waitMs / 1000)} s`
          : `${Math.round(waitMs / MINUTE_MS)} min`
      }, until ${new Date(wake).toISOString()}, then deciding again from scratch.`
    );
    sleep(waitMs);
  }
}

try {
  main();
} finally {
  // The summary is the record of the run, including a run that threw.
  flushSummary();
}
