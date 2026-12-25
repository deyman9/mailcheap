import assert from "node:assert/strict";
import { test } from "node:test";
import { LIMITS } from "../lib/config.js";
import { getFirstSendProblem } from "../lib/first-send.js";
import { judgeRates } from "../lib/rate-levels.js";
import { getAccountCheckWindow, getAccountRateProblem, getCampaignRateProblem } from "../lib/sending-rules.js";

const level = (counts) => judgeRates(counts)?.level ?? null;

test("the levels live in one place", () => {
	assert.deepEqual(LIMITS.pause, {
		bounceRate: 0.08,
		minBounces: 80,
		complaintRate: 0.004,
		minComplaints: 5,
		refusalRate: 0.02,
		minRefusals: 20,
		unsubscribeRate: 0.02,
		minUnsubscribes: 20,
	});
	assert.deepEqual(LIMITS.hold, { refusalRate: 0.05, minRefusals: 25 });
	assert.deepEqual(LIMITS.block, { bounceRate: 0.1, minBounces: 100, complaintRate: 0.005, minComplaints: 10 });
});

test("a send pauses before its account is blocked: every block level is above its pause level", () => {
	for (const [key, value] of Object.entries(LIMITS.block)) assert.ok(value > LIMITS.pause[key], `${key}: ${value} is not above ${LIMITS.pause[key]}`);
	for (const [key, value] of Object.entries(LIMITS.hold)) assert.ok(value > LIMITS.pause[key], `${key}: ${value} is not above ${LIMITS.pause[key]}`);
});

test("a big send stops over a share of it, never over a handful of early results", () => {
	for (const sent of [50, 100, 300, 600]) {
		assert.equal(level({ sent, bounced: Math.min(sent, 79) }), null, `79 bounces of the first ${sent}`);
		assert.equal(level({ sent, complained: 4 }), null, `4 complaints of the first ${sent}`);
		assert.equal(level({ sent, refused: 19 }), null, `19 refusals of the first ${sent}`);
	}
	assert.equal(level({ sent: 20_000, bounced: 1600, complained: 80 }), null, "exactly 8% and 0.4% of 20,000");
	assert.equal(level({ sent: 20_000, bounced: 1601 }), "pause");
	assert.equal(level({ sent: 20_000, complained: 81 }), "pause");
});

test("inbox refusals: 20 at least to pause over 2%, 25 at least to wait for an admin over 5%, and never a block", () => {
	assert.equal(level({ sent: 100, refused: 19 }), null, "19 refusals, at 19%");
	assert.equal(level({ sent: 800, refused: 20 }), "pause", "20 refusals at 2.5%");
	assert.equal(level({ sent: 1000, refused: 20 }), null, "20 refusals at exactly 2%");
	assert.equal(level({ sent: 50, refused: 24 }), "pause", "24 refusals only pause, even at 48%");
	assert.equal(level({ sent: 499, refused: 25 }), "hold", "25 refusals just over 5%");
	assert.equal(level({ sent: 500, refused: 25 }), "pause", "25 refusals at exactly 5%");
	assert.equal(level({ sent: 735, refused: 225 }), "hold", "a list inboxes don't want: 31% refused");
	assert.equal(level({ sent: 100, refused: 100 }), "hold", "every email refused waits for an admin, and never blocks");
	assert.deepEqual(judgeRates({ sent: 3503, refused: 2140 }), { level: "hold", metric: "refusal", rate: 2140 / 3503, limit: 0.05 });
	assert.equal(level({ sent: 100_000, refused: 50 }), null, "a good list's few refusals");
	assert.deepEqual(judgeRates({ sent: 1000, bounced: 90, refused: 40 }), { level: "pause", metric: "bounce", rate: 0.09, limit: 0.08 }, "bounces first");
	assert.deepEqual(judgeRates({ sent: 1000, bounced: 90, refused: 600 }), { level: "hold", metric: "refusal", rate: 0.6, limit: 0.05 }, "a hold before a pause");
	assert.deepEqual(judgeRates({ sent: 1000, bounced: 110, refused: 600 }), { level: "block", metric: "bounce", rate: 0.11, limit: 0.1 }, "a block before a hold");
});

test("complaints: four never count, five pause over 0.4%, ten block over 0.5%", () => {
	assert.equal(level({ sent: 100, complained: 4 }), null, "4 complaints, at 4%");
	assert.equal(level({ sent: 10, complained: 4 }), null, "4 complaints, at 40%");
	assert.equal(level({ sent: 1000, complained: 5 }), "pause", "5 complaints at 0.50%");
	assert.equal(level({ sent: 100, complained: 9 }), "pause", "9 complaints never block, even at 9%");
	assert.equal(level({ sent: 1250, complained: 5 }), null, "exactly 0.4% is under");
	assert.equal(level({ sent: 1999, complained: 10 }), "block", "10 complaints just over 0.5%");
	assert.equal(level({ sent: 2000, complained: 10 }), "pause", "10 complaints at exactly 0.5%");
	assert.equal(level({ sent: 2001, complained: 10 }), "pause", "10 complaints just under 0.5%");
	assert.equal(level({ sent: 2500, complained: 10 }), null, "10 complaints at 0.4%");
});

test("complaints from new form signups only pause, past the block level too, and the place says so", () => {
	assert.equal(level({ sent: 100, complained: 11, signupComplained: 1 }), "block", "10 from older contacts");
	assert.deepEqual(judgeRates({ sent: 100, complained: 11, signupComplained: 2 }), { level: "pause", metric: "complaint", rate: 0.11, limit: 0.005, isFromSignups: true });
	assert.equal(judgeRates({ sent: 100, complained: 5, signupComplained: 5 }).isFromSignups, undefined, "under the block level, a pause like any");
	assert.equal(level({ sent: 100, complained: 11, signupComplained: 11, refused: 30 }), "hold", "refusals far over the pause level still wait for an admin");
	assert.equal(level({ sent: 100, complained: 11, signupComplained: 11, refused: 20 }), "pause", "under the hold level, the complaints' pause");
	assert.deepEqual(getCampaignRateProblem({ sent: 100, complained: 11, signupComplained: 11 }), {
		level: "pause",
		metric: "complaint",
		isFromSignups: true,
		reason: "Complaint rate of 11.00% on this campaign (limit 0.50%), from contacts who signed up through your form in the last 3 days. Check where your latest signups come from before you resume",
	});
	assert.match(getAccountRateProblem({ sent: 100, complained: 11, signupComplained: 11 }).reason, /, from contacts who signed up through your form in the last 3 days\. Nothing is paused/);
});

test("unsubscribes: 20 at least to pause over 2%, and never more than a pause", () => {
	assert.equal(level({ sent: 500, unsubscribed: 19 }), null, "19 unsubscribes, at 3.8%");
	assert.equal(level({ sent: 900, unsubscribed: 20 }), "pause", "20 unsubscribes at 2.22%");
	assert.equal(level({ sent: 1000, unsubscribed: 20 }), null, "20 unsubscribes at exactly 2%");
	assert.equal(level({ sent: 100, unsubscribed: 90 }), "pause", "90% only pauses");
	assert.equal(level({ sent: 10_000, unsubscribed: 60 }), null, "a list readers asked for: 0.6%");
	assert.deepEqual(judgeRates({ sent: 1000, bounced: 90, unsubscribed: 50 }), { level: "pause", metric: "bounce", rate: 0.09, limit: 0.08 }, "the others first");
	assert.equal(level({ sent: 1000, complained: 10, unsubscribed: 50 }), "block", "a block before an unsubscribe pause");

	assert.deepEqual(
		getCampaignRateProblem({ sent: 1000, unsubscribed: 30 }, { sent: 100, unsubscribed: 40 }),
		{ level: "pause", metric: "unsubscribe", reason: "Unsubscribe rate of 2.73% on this campaign (limit 2.00%). Check that these contacts expect your emails before you resume." },
		"last-chance emails count as sent, and the readers they let go don't count"
	);
	assert.deepEqual(getFirstSendProblem({ sent: 1000, unsubscribed: 25 }), {
		level: "pause",
		metric: "unsubscribe",
		reason: "The first 1000 new contacts had an unsubscribe rate of 2.50% (limit 2.00%)",
	});
	assert.deepEqual(getAccountRateProblem({ sent: 2000, unsubscribed: 60 }), {
		level: "pause",
		metric: "unsubscribe",
		reason: "Unsubscribe rate of 3.00% over the last 7 days (limit 2.00%). Nothing is paused: check that your contacts expect your emails.",
	});
});

test("hard bounces: 80 at least to pause over 8%, 100 at least to block over 10%", () => {
	assert.equal(level({ sent: 100, bounced: 79 }), null, "79 bounces, at 79%");
	assert.equal(level({ sent: 999, bounced: 80 }), "pause", "80 bounces just over 8%");
	assert.equal(level({ sent: 1000, bounced: 80 }), null, "80 bounces at exactly 8%");
	assert.equal(level({ sent: 200, bounced: 99 }), "pause", "99 bounces never block, even at 49.5%");
	assert.equal(level({ sent: 999, bounced: 100 }), "block", "100 bounces just over 10%");
	assert.equal(level({ sent: 1000, bounced: 100 }), "pause", "100 bounces at exactly 10%");
	assert.equal(level({ sent: 0, bounced: 100 }), null);
});

test("each place words its level: a campaign, a first send's slice, the last 7 days", () => {
	assert.deepEqual(getCampaignRateProblem({ sent: 900, bounced: 75 }, { sent: 100, bounced: 10 }), {
		level: "pause",
		metric: "bounce",
		reason:
			"Bounce rate of 8.50% on this campaign (limit 8.00%). Check where these contacts came from before you resume: at 10.00% with 100 bounces, the account is blocked.",
	});
	assert.equal(getCampaignRateProblem({ sent: 800, bounced: 75 }, { sent: 300, bounced: 10 }), null, "last-chance emails count too: 7.73% in all");
	assert.deepEqual(getCampaignRateProblem({ sent: 900, complained: 4 }, { sent: 100, complained: 8 }), {
		level: "block",
		metric: "complaint",
		reason: "Complaint rate of 1.20% on a campaign (limit 0.50%)",
	});
	assert.match(getCampaignRateProblem({ sent: 1000, complained: 5 }).reason, /^Complaint rate of 0.50% on this campaign \(limit 0.40%\)\. Check that these contacts asked/);
	assert.deepEqual(getCampaignRateProblem({ sent: 900, refused: 20 }, { sent: 100, refused: 5 }), {
		level: "pause",
		metric: "refusal",
		reason:
			"Refusal rate of 2.50% on this campaign (limit 2.00%). Inboxes like Gmail refuse emails they read as unsolicited: check that these contacts asked for your emails before you resume: at 5.00% with 25 refusals, a person at MailCheap takes a look before the rest goes out.",
	});
	assert.deepEqual(
		getCampaignRateProblem({ sent: 400, refused: 30 }),
		{ level: "hold", metric: "refusal", reason: "Refusal rate of 7.50% on this campaign (limit 5.00%)" },
		"7.50% refused waits for an admin, and never blocks: what the admins read, its owner reads that a person takes a look"
	);

	assert.deepEqual(getFirstSendProblem({ sent: 1000, bounced: 90 }), {
		level: "pause",
		metric: "bounce",
		reason: "The first 1000 new contacts had a bounce rate of 9.00% (limit 8.00%)",
	});
	assert.deepEqual(getFirstSendProblem({ sent: 1000, bounced: 120 }), {
		level: "block",
		metric: "bounce",
		reason: "The first 1000 new contacts had a bounce rate of 12.00% (limit 10.00%)",
	});
	assert.equal(getFirstSendProblem({ sent: 200, complained: 1 }), null);
	assert.deepEqual(getFirstSendProblem({ sent: 1000, refused: 24 }), {
		level: "pause",
		metric: "refusal",
		reason: "The first 1000 new contacts had a refusal rate of 2.40% (limit 2.00%)",
	});
	assert.deepEqual(getFirstSendProblem({ sent: 200, refused: 61 }), {
		level: "hold",
		metric: "refusal",
		reason: "The first 200 new contacts had a refusal rate of 30.50% (limit 5.00%)",
	});

	assert.deepEqual(getAccountRateProblem({ sent: 1000, delivered: 880, bounced: 120 }), {
		level: "block",
		reason: "Bounce rate of 12.00% over the last 7 days (limit 10.00%)",
	});
	assert.match(getAccountRateProblem({ sent: 900, bounced: 82 }).reason, /^Bounce rate of 9.11% over the last 7 days \(limit 8.00%\)\. Nothing is paused/);
	assert.equal(getAccountRateProblem({ sent: 900, bounced: 82 }).level, "pause");
	assert.equal(
		getAccountRateProblem({ sent: 1000, refused: 25 }).reason,
		"Refusal rate of 2.50% over the last 7 days (limit 2.00%). Nothing is paused: check where your recent contacts came from."
	);
	assert.deepEqual(
		getAccountRateProblem({ sent: 400, refused: 30 }),
		{
			level: "pause",
			metric: "refusal",
			reason: "Refusal rate of 7.50% over the last 7 days (limit 5.00%). Nothing is paused: check where your recent contacts came from.",
		},
		"the account's last days only warn: what's held is a send"
	);
});

test("the account check adds up the last 7 days, or the days since an admin unblocked it", () => {
	const now = new Date("2026-11-02T16:00:00Z");
	const weekAgo = new Date("2026-10-26T16:00:00Z");
	assert.deepEqual(getAccountCheckWindow(now, undefined), { since: weekAgo, where: "over the last 7 days" });
	assert.deepEqual(getAccountCheckWindow(now, new Date("2026-10-20T09:00:00Z")), { since: weekAgo, where: "over the last 7 days" }, "an older unblock");
	const unblockedAt = new Date("2026-11-02T15:27:00Z");
	const window = getAccountCheckWindow(now, unblockedAt);
	assert.deepEqual(window, { since: unblockedAt, where: "since the account was unblocked" });
	assert.equal(getAccountRateProblem({ sent: 1200, bounced: 140 }, window.where).reason, "Bounce rate of 11.67% since the account was unblocked (limit 10.00%)");
});
