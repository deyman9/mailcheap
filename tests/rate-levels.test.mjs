import assert from "node:assert/strict";
import { test } from "node:test";
import { LIMITS } from "../lib/config.js";
import { getFirstSendProblem } from "../lib/first-send.js";
import { judgeRates, judgeWarnings } from "../lib/rate-levels.js";
import { getAccountCheckWindow, getAccountRateProblem, getCampaignRateProblem } from "../lib/sending-rules.js";

const level = (counts) => judgeRates(counts)?.level ?? null;

test("the levels live in one place", () => {
	assert.deepEqual(LIMITS.pause, {
		bounceRate: 0.08,
		minBounces: 80,
		complaintRate: 0.004,
		minComplaints: 5,
	});
	assert.deepEqual(LIMITS.block, { bounceRate: 0.1, minBounces: 100, complaintRate: 0.005, minComplaints: 10 });
	assert.deepEqual(LIMITS.warn, { refusalRate: 0.02, minRefusals: 20, unsubscribeRate: 0.02, minUnsubscribes: 20 });
	assert.equal(LIMITS.hold, undefined, "no rate holds a send for an admin");
});

test("a send pauses before its account is blocked: every block level is above its pause level", () => {
	for (const [key, value] of Object.entries(LIMITS.block)) assert.ok(value > LIMITS.pause[key], `${key}: ${value} is not above ${LIMITS.pause[key]}`);
});

test("a big send stops over a share of it, never over a handful of early results", () => {
	for (const sent of [50, 100, 300, 600]) {
		assert.equal(level({ sent, bounced: Math.min(sent, 79) }), null, `79 bounces of the first ${sent}`);
		assert.equal(level({ sent, complained: 4 }), null, `4 complaints of the first ${sent}`);
	}
	assert.equal(level({ sent: 20_000, bounced: 1600, complained: 80 }), null, "exactly 8% and 0.4% of 20,000");
	assert.equal(level({ sent: 20_000, bounced: 1601 }), "pause");
	assert.equal(level({ sent: 20_000, complained: 81 }), "pause");
});

test("no number of refusals or unsubscribes stops a campaign, a first send's step or an account", () => {
	for (const sent of [1, 50, 100, 1000, 3503, 100_000]) {
		for (const share of [0.02, 0.021, 0.05, 0.051, 0.31, 1]) {
			const value = Math.ceil(sent * share);
			for (const counts of [{ sent, refused: value }, { sent, unsubscribed: value }, { sent, refused: value, unsubscribed: value }]) {
				const name = JSON.stringify(counts);
				assert.equal(judgeRates(counts), null, name);
				assert.equal(getCampaignRateProblem(counts), null, name);
				assert.equal(getCampaignRateProblem({ sent: 0 }, counts), null, `last-chance emails: ${name}`);
				assert.equal(getFirstSendProblem(counts), null, name);
				assert.equal(getFirstSendProblem(counts, { isAfterResume: true }), null, `resumed: ${name}`);
				assert.notEqual(getAccountRateProblem(counts)?.level, "block", name);
			}
		}
	}
});

test("bounces and complaints stop a send the same with refusals and unsubscribes next to them", () => {
	const others = { refused: 600, unsubscribed: 600 };
	assert.deepEqual(judgeRates({ sent: 1000, bounced: 90, ...others }), { level: "pause", metric: "bounce", rate: 0.09, limit: 0.08 });
	assert.deepEqual(judgeRates({ sent: 1000, bounced: 110, ...others }), { level: "block", metric: "bounce", rate: 0.11, limit: 0.1 });
	assert.deepEqual(judgeRates({ sent: 1000, complained: 5, ...others }), { level: "pause", metric: "complaint", rate: 0.005, limit: 0.004 });
	assert.deepEqual(judgeRates({ sent: 1000, complained: 10, ...others }), { level: "block", metric: "complaint", rate: 0.01, limit: 0.005 });
	assert.equal(level({ sent: 1000, bounced: 80, complained: 4, ...others }), null, "8% and 0.4% are under");
	assert.equal(getAccountRateProblem({ sent: 1000, bounced: 110, ...others }).level, "block", "the account's bounces come before its warnings");
	assert.match(getAccountRateProblem({ sent: 1000, bounced: 90, ...others }).reason, /^Bounce rate of 9\.00%/);
});

test("refusals and unsubscribes only warn, over 2% with 20 at least", () => {
	const warning = (counts) => judgeWarnings(counts)?.metric ?? null;
	for (const [count, metric] of [["refused", "refusal"], ["unsubscribed", "unsubscribe"]]) {
		assert.equal(warning({ sent: 100, [count]: 19 }), null, `19 ${count}, at 19%`);
		assert.equal(warning({ sent: 1000, [count]: 20 }), null, `20 ${count} at exactly 2%`);
		assert.equal(warning({ sent: 999, [count]: 20 }), metric, `20 ${count} just over 2%`);
		assert.equal(warning({ sent: 100_000, [count]: 600 }), null, "a list readers asked for");
		assert.equal(warning({ sent: 0, [count]: 100 }), null);
	}
	assert.deepEqual(judgeWarnings({ sent: 3503, refused: 2140 }), { level: "warn", metric: "refusal", rate: 2140 / 3503, limit: 0.02 });
	assert.equal(judgeWarnings({ sent: 1000, bounced: 900, complained: 900 }), null, "bounces and complaints are judgeRates'");
	assert.equal(judgeWarnings(), null);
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
	assert.equal(level({ sent: 100, complained: 11, signupComplained: 11, refused: 30 }), "pause", "whatever inboxes refused");
	assert.deepEqual(getCampaignRateProblem({ sent: 100, complained: 11, signupComplained: 11 }), {
		level: "pause",
		metric: "complaint",
		isFromSignups: true,
		reason: "Complaint rate of 11.00% on this campaign (limit 0.50%), from contacts who signed up through your form in the last 3 days. Check where your latest signups come from before you resume",
	});
	assert.match(getAccountRateProblem({ sent: 100, complained: 11, signupComplained: 11 }).reason, /, from contacts who signed up through your form in the last 3 days\. Nothing is paused/);
});

test("the account's last 7 days warn its owner of unsubscribes, and pause nothing", () => {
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
			reason: "Refusal rate of 7.50% over the last 7 days (limit 2.00%). Nothing is paused: check where your recent contacts came from.",
		},
		"however many, they only warn"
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
