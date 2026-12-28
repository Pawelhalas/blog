import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  addedPost,
  disallowedPaths,
  nextWakeup,
  shouldMerge,
} from "../lib/publish-rules.mjs";

/**
 * These gates are the whole of what used to be Pawel reading a pull request and
 * deciding. Nobody reviews a release again once this is running, so every gate
 * gets a test, including the ones that look obvious.
 */

const GREEN = [
  { name: "Code standards & build", conclusion: "SUCCESS" },
  { name: "Automation tests", conclusion: "SUCCESS" },
];

/** A release that should sail through, so each test can spoil exactly one thing. */
const ready = (overrides = {}) => ({
  checks: GREEN,
  pubDatetime: null,
  openedAt: "2026-09-10T09:00:00Z",
  labels: ["automated-release"],
  requiredChecks: ["Code standards & build", "Automation tests"],
  changedPaths: [
    "src/content/posts/my-post.md",
    "src/assets/images/my-post-blue.png",
  ],
  mergeable: true,
  holdMinutes: 60,
  now: "2026-09-10T11:00:00Z",
  ...overrides,
});

describe("shouldMerge", () => {
  test("publishes when every gate is clear", () => {
    const { merge, blocking } = shouldMerge(ready());
    assert.equal(merge, true);
    assert.equal(blocking, false);
  });

  test("refuses and escalates a pull request touching anything but posts and images", () => {
    // The security gate. An unattended merge bot that can land changes to
    // .github/ can rewrite the rules it runs under, on a public repo where
    // anyone may open a pull request.
    const result = shouldMerge(
      ready({
        changedPaths: [
          "src/content/posts/my-post.md",
          ".github/workflows/publish.yml",
        ],
      })
    );
    assert.equal(result.merge, false);
    assert.equal(result.blocking, true);
    assert.match(result.reason, /outside posts and images/);
  });

  test("refuses a pull request that changes nothing", () => {
    const result = shouldMerge(ready({ changedPaths: [] }));
    assert.equal(result.merge, false);
    assert.equal(result.blocking, true);
  });

  test("the hold label stops it, without raising an alarm", () => {
    const result = shouldMerge(
      ready({ labels: ["automated-release", "hold"] })
    );
    assert.equal(result.merge, false);
    assert.equal(result.blocking, false);
    assert.match(result.reason, /hold/);
  });

  test("REGRESSION: the pipeline's own commit cannot un-hold a pull request", () => {
    // What actually went wrong in rehearsal. [hold] used to be read from the
    // branch's last commit subject, and release.mjs always commits "Prepare
    // <slug> for publishing" on top of what the author pushed — so the marker
    // was never the last subject and a post that had asked to be held published
    // itself anyway.
    //
    // The marker now sets the `hold` label at prepare time, and only the label
    // is consulted. Nothing about later commits can lift it.
    const result = shouldMerge(
      ready({
        labels: ["automated-release", "hold"],
        checks: GREEN,
      })
    );
    assert.equal(result.merge, false);
    assert.equal(result.blocking, false);
    assert.match(result.reason, /hold/);
  });

  test("a pending non-required check does not gate the merge", () => {
    // Cloudflare's preview deployment can sit pending for a long time and is
    // not a required context. Naming the required checks is what keeps it from
    // either blocking forever or, as in rehearsal, silently not counting.
    const result = shouldMerge(
      ready({
        checks: [...GREEN, { name: "Cloudflare Pages", conclusion: null }],
      })
    );
    assert.equal(result.merge, true);
  });

  test("a required check missing from the rollup is a refusal, not a pass", () => {
    const result = shouldMerge(
      ready({
        checks: [{ name: "Code standards & build", conclusion: "SUCCESS" }],
      })
    );
    assert.equal(result.merge, false);
    assert.match(result.reason, /waiting on: Automation tests/);
  });

  test("a check awaiting manual approval escalates, never waits", () => {
    // The stall rehearsal found. When the pipeline pushed its prepared commit
    // to a pull request that already existed, the resulting CI run landed in
    // action_required and never ran. Treating that as "still running" would
    // have waited for ever, silently, on a check nobody knew needed a click.
    const result = shouldMerge(
      ready({
        checks: [
          { name: "Code standards & build", conclusion: "ACTION_REQUIRED" },
          { name: "Automation tests", conclusion: "SUCCESS" },
        ],
      })
    );
    assert.equal(result.merge, false);
    assert.equal(result.blocking, true);
    assert.match(result.reason, /action required/);
  });

  test("a cancelled or timed-out check escalates too", () => {
    for (const conclusion of ["CANCELLED", "TIMED_OUT", "STARTUP_FAILURE"]) {
      const result = shouldMerge(
        ready({
          checks: [
            { name: "Code standards & build", conclusion },
            { name: "Automation tests", conclusion: "SUCCESS" },
          ],
        })
      );
      assert.equal(result.merge, false, conclusion);
      assert.equal(result.blocking, true, conclusion);
    }
  });

  test("a failing required check blocks even when others passed", () => {
    const result = shouldMerge(
      ready({
        checks: [
          { name: "Code standards & build", conclusion: "SUCCESS" },
          { name: "Automation tests", conclusion: "FAILURE" },
        ],
      })
    );
    assert.equal(result.merge, false);
    assert.equal(result.blocking, true);
    assert.match(result.reason, /Automation tests/);
  });

  test("a failing check blocks and escalates", () => {
    const result = shouldMerge(
      ready({
        checks: [
          { name: "Code standards & build", conclusion: "FAILURE" },
          { name: "Automation tests", conclusion: "SUCCESS" },
        ],
      })
    );
    assert.equal(result.merge, false);
    assert.equal(result.blocking, true);
    assert.match(result.reason, /Code standards & build/);
  });

  test("checks still running are a wait, not an alarm", () => {
    const result = shouldMerge(
      ready({
        checks: [
          { name: "Code standards & build", conclusion: null },
          { name: "Automation tests", conclusion: null },
        ],
      })
    );
    assert.equal(result.merge, false);
    assert.equal(result.blocking, false);
  });

  test("no checks at all is a wait", () => {
    const result = shouldMerge(ready({ checks: [] }));
    assert.equal(result.merge, false);
    assert.equal(result.blocking, false);
  });

  test("conflicts with main block and escalate", () => {
    const result = shouldMerge(ready({ mergeable: false }));
    assert.equal(result.merge, false);
    assert.equal(result.blocking, true);
  });

  test("a future pubDatetime waits — this is the queue", () => {
    const result = shouldMerge(
      ready({
        pubDatetime: "2026-09-20T09:00:00Z",
        now: "2026-09-10T11:00:00Z",
      })
    );
    assert.equal(result.merge, false);
    assert.equal(result.blocking, false);
    assert.match(result.reason, /scheduled for 2026-09-20/);
  });

  test("a pubDatetime that has arrived publishes", () => {
    const result = shouldMerge(
      ready({
        pubDatetime: "2026-09-10T09:00:00Z",
        now: "2026-09-10T11:00:00Z",
      })
    );
    assert.equal(result.merge, true);
  });

  test("an unparseable pubDatetime blocks and escalates", () => {
    const result = shouldMerge(ready({ pubDatetime: "next Tuesday" }));
    assert.equal(result.merge, false);
    assert.equal(result.blocking, true);
  });

  test("the hold window holds, and reports how much is left", () => {
    const result = shouldMerge(
      ready({
        openedAt: "2026-09-10T09:00:00Z",
        now: "2026-09-10T09:15:00Z",
        holdMinutes: 60,
      })
    );
    assert.equal(result.merge, false);
    assert.equal(result.blocking, false);
    assert.match(result.reason, /45 min left/);
  });

  test("the hold window is measured from when the pull request opened", () => {
    const result = shouldMerge(
      ready({
        openedAt: "2026-09-10T09:00:00Z",
        now: "2026-09-10T10:00:00Z",
        holdMinutes: 60,
      })
    );
    assert.equal(result.merge, true);
  });

  test("a zero hold window publishes as soon as the checks are green", () => {
    const result = shouldMerge(
      ready({
        openedAt: "2026-09-10T09:00:00Z",
        now: "2026-09-10T09:00:30Z",
        holdMinutes: 0,
      })
    );
    assert.equal(result.merge, true);
  });

  test("the path gate is checked before the hold gate", () => {
    // Order matters for the message: a stray path is what a human must see,
    // and it must not be hidden behind "not yet due".
    const result = shouldMerge(
      ready({
        changedPaths: ["package.json"],
        now: "2026-09-10T09:00:30Z",
      })
    );
    assert.match(result.reason, /outside posts and images/);
  });
});

describe("disallowedPaths", () => {
  test("accepts posts and images", () => {
    assert.deepEqual(
      disallowedPaths([
        "src/content/posts/a.md",
        "src/content/posts/nested/b.md",
        "src/assets/images/a-blue.png",
      ]),
      []
    );
  });

  test("names everything else", () => {
    assert.deepEqual(
      disallowedPaths([
        "src/content/posts/a.md",
        ".github/workflows/publish.yml",
        "package.json",
        "src/pages/index.astro",
      ]),
      [".github/workflows/publish.yml", "package.json", "src/pages/index.astro"]
    );
  });

  test("a lookalike prefix does not slip through", () => {
    assert.deepEqual(
      disallowedPaths([
        "src/content/posts-evil/a.md",
        "src/assets/imagesx/b.png",
      ]),
      ["src/content/posts-evil/a.md", "src/assets/imagesx/b.png"]
    );
  });
});

/**
 * `readyAt` and `awaitingChecks` are what let a run wait instead of handing the
 * post back to a cron that fires 8.6 to 17.5 hours later. They are the only part of
 * the decision a caller is allowed to act on without re-asking, so what they
 * mean has to be pinned down: a WRONG readyAt publishes a post early, and a
 * `hold` mistaken for a delay publishes one that asked not to be.
 */
describe("when a refusal will stop refusing", () => {
  test("the hold window names the moment it ends", () => {
    const result = shouldMerge(
      ready({
        openedAt: "2026-09-10T09:00:00Z",
        now: "2026-09-10T09:15:00Z",
        holdMinutes: 60,
      })
    );
    assert.equal(result.merge, false);
    assert.equal(result.readyAt, "2026-09-10T10:00:00.000Z");
    assert.equal(result.awaitingChecks, false);
  });

  test("a future pubDatetime names the moment it arrives", () => {
    const result = shouldMerge(
      ready({
        pubDatetime: "2026-09-20T09:00:00Z",
        now: "2026-09-10T11:00:00Z",
      })
    );
    assert.equal(result.merge, false);
    assert.equal(result.readyAt, "2026-09-20T09:00:00.000Z");
  });

  test("the schedule is named before the hold window, because it is later", () => {
    // Both gates refuse. The caller sleeps to whichever it is told, wakes, and
    // asks again — at which point the hold window names itself. Chaining them
    // one at a time is why readyAt never has to describe more than one gate.
    const result = shouldMerge(
      ready({
        pubDatetime: "2026-09-10T12:00:00Z",
        openedAt: "2026-09-10T11:30:00Z",
        now: "2026-09-10T11:35:00Z",
        holdMinutes: 60,
      })
    );
    assert.equal(result.readyAt, "2026-09-10T12:00:00.000Z");

    const next = shouldMerge(
      ready({
        pubDatetime: "2026-09-10T12:00:00Z",
        openedAt: "2026-09-10T11:30:00Z",
        now: "2026-09-10T12:00:00Z",
        holdMinutes: 60,
      })
    );
    assert.equal(next.merge, false);
    assert.equal(next.readyAt, "2026-09-10T12:30:00.000Z");
  });

  test("a running check has no moment, only awaitingChecks", () => {
    const result = shouldMerge(
      ready({
        checks: [{ name: "Code standards & build", conclusion: "SUCCESS" }],
      })
    );
    assert.equal(result.merge, false);
    assert.equal(result.readyAt, null);
    assert.equal(result.awaitingChecks, true);
  });

  test("a held pull request is neither — it must not be waited out", () => {
    // The one that would be a real bug. `hold` is Pawel saying no, not the
    // system saying not yet, so a caller must find nothing here to wait for.
    const result = shouldMerge(
      ready({ labels: ["automated-release", "hold"] })
    );
    assert.equal(result.merge, false);
    assert.equal(result.readyAt, null);
    assert.equal(result.awaitingChecks, false);
  });

  test("a blocked pull request is neither — waiting cannot fix it", () => {
    const result = shouldMerge(
      ready({
        changedPaths: [
          "src/content/posts/a.md",
          ".github/workflows/publish.yml",
        ],
      })
    );
    assert.equal(result.blocking, true);
    assert.equal(result.readyAt, null);
    assert.equal(result.awaitingChecks, false);
  });

  test("a clear verdict names no moment", () => {
    const result = shouldMerge(ready());
    assert.equal(result.merge, true);
    assert.equal(result.readyAt, null);
    assert.equal(result.awaitingChecks, false);
  });
});

/**
 * Whether a run sleeps and for how long. This is the half of the latency fix
 * that is not a trigger: the cron arrives hours late, so a run that
 * learns a post is due in 40 minutes has to stay up for those 40 minutes
 * instead of handing it back to the schedule.
 */
describe("nextWakeup", () => {
  const T = ms => new Date(ms).toISOString();
  const now = Date.parse("2026-12-13T22:00:00Z");
  const clock = (overrides = {}) => ({
    now,
    deadline: now + 75 * 60 * 1000,
    pollMs: 2 * 60 * 1000,
    ...overrides,
  });

  const holding = readyAt => ({
    merge: false,
    blocking: false,
    readyAt,
    awaitingChecks: false,
  });
  const checking = {
    merge: false,
    blocking: false,
    readyAt: null,
    awaitingChecks: true,
  };
  const held = {
    merge: false,
    blocking: false,
    readyAt: null,
    awaitingChecks: false,
  };

  test("nothing open, nothing to wait for", () => {
    assert.equal(nextWakeup([], clock()), null);
  });

  test("sleeps to the moment a hold window ends", () => {
    const at = now + 40 * 60 * 1000;
    assert.equal(nextWakeup([holding(T(at))], clock()), at);
  });

  test("the real bug: 23:27 would have waited until midday", () => {
    // 2026-12-13. The pull request opened at 22:27Z, release.yml finished a
    // minute later and the hold window cleared at 23:27Z — after which the next
    // scheduled run did not arrive for most of a day. A workflow_run trigger
    // starts the run at 22:28 and the budget has to reach 59 minutes forward
    // from there, which is the whole reason WAIT_MINUTES is 75 and not 30.
    const started = Date.parse("2026-12-13T22:28:00Z");
    const due = Date.parse("2026-12-13T23:27:00Z");
    assert.equal(
      nextWakeup([holding(T(due))], {
        now: started,
        deadline: started + 75 * 60 * 1000,
        pollMs: 2 * 60 * 1000,
      }),
      due
    );
  });

  test("wakes for the soonest of several", () => {
    const soon = now + 10 * 60 * 1000;
    const later = now + 50 * 60 * 1000;
    assert.equal(
      nextWakeup([holding(T(later)), holding(T(soon))], clock()),
      soon
    );
  });

  test("will not outlive its budget for something due after it", () => {
    // A post dated next week. Holding a runner for days to save a cron tick is
    // the trade this deliberately refuses.
    const nextWeek = now + 7 * 24 * 60 * 60 * 1000;
    assert.equal(nextWakeup([holding(T(nextWeek))], clock()), null);
  });

  test("a post due beyond the budget does not stop one due inside it", () => {
    const soon = now + 20 * 60 * 1000;
    const nextWeek = now + 7 * 24 * 60 * 60 * 1000;
    assert.equal(
      nextWakeup([holding(T(nextWeek)), holding(T(soon))], clock()),
      soon
    );
  });

  test("polls while a required check is still running", () => {
    assert.equal(nextWakeup([checking], clock()), now + 2 * 60 * 1000);
  });

  test("a held pull request is never waited out", () => {
    // The gate that must not be mistaken for a delay. `hold` is a decision.
    assert.equal(nextWakeup([held], clock()), null);
  });

  test("a blocking verdict is not waited out either", () => {
    const blocked = { ...holding(T(now + 5 * 60 * 1000)), blocking: true };
    assert.equal(nextWakeup([blocked], clock()), null);
  });

  test("a mergeable verdict is not waited out", () => {
    const go = {
      merge: true,
      blocking: false,
      readyAt: null,
      awaitingChecks: false,
    };
    assert.equal(nextWakeup([go], clock()), null);
  });

  test("a moment that has just passed still costs five seconds", () => {
    // Otherwise a readyAt in the past spins the loop against the API. The run
    // re-asks almost immediately, but not instantly.
    assert.equal(nextWakeup([holding(T(now - 60_000))], clock()), now + 5000);
  });

  test("a zero budget decides once and exits, as a local run should", () => {
    assert.equal(
      nextWakeup([holding(T(now + 60_000))], clock({ deadline: now })),
      null
    );
  });

  test("an unparseable readyAt is ignored rather than slept on forever", () => {
    assert.equal(nextWakeup([holding("not a date")], clock()), null);
  });
});

describe("addedPost", () => {
  // The bug this exists for: a release always MODIFIES the previously featured
  // post to strip its `featured` flag, so a release pull request always touches
  // two markdown files. Code that assumed one could not find the schedule, and
  // a post scheduled four days out published itself within the minute.
  const files = [
    { path: "src/content/posts/new-post.md", changeType: "ADDED" },
    { path: "src/content/posts/older-post.md", changeType: "MODIFIED" },
    { path: "src/assets/images/new-post-green.png", changeType: "ADDED" },
  ];

  test("picks the added post, not merely the only one", () => {
    const found = addedPost(files);
    assert.equal(found.length, 1);
    assert.equal(found[0].path, "src/content/posts/new-post.md");
  });

  test("ignores an added image", () => {
    assert.ok(!addedPost(files).some(f => f.path.endsWith(".png")));
  });

  test("two added posts is not one, so the caller can refuse", () => {
    const two = [
      { path: "src/content/posts/a.md", changeType: "ADDED" },
      { path: "src/content/posts/b.md", changeType: "ADDED" },
    ];
    assert.equal(addedPost(two).length, 2);
  });

  test("a release that adds no post yields nothing", () => {
    const none = [
      { path: "src/content/posts/older-post.md", changeType: "MODIFIED" },
    ];
    assert.equal(addedPost(none).length, 0);
  });
});
