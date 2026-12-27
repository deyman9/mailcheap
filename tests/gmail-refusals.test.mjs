import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { getEventPlan, withRefusal } from "../lib/email-event-rules.js";
import { normalizePostshibaEvent } from "../lib/email-provider/postshiba-events.js";
import { createUnsubscribeToken } from "../lib/unsubscribe.js";
import {
	activate,
	addAuthor,
	as,
	catchRedirect,
	endSenderWarmup,
	form,
	jsonRequest,
	platformEmails,
	signIn,
	startTestApp,
	telegramMessages,
	withEnv,
} from "./helpers/app.mjs";
import { flushAfter } from "./stubs/next-server.mjs";
import { published } from "./stubs/qstash.mjs";

const TELEGRAM = { TELEGRAM_BOT_TOKEN: "123456:test-bot-token-never-logged", TELEGRAM_CHAT_ID: "424242" };
// Gmail's words as PostShiba's refusals carry them: a "blocked" bounce, its 5.7.1 kept apart in status.
const GMAIL_UNSOLICITED =
	"[192.0.2.10      12] Gmail has detected that this message is likely unsolicited mail. To reduce the amount of spam sent to Gmail, this message has been blocked. For more information, go to  https://support.google.com/mail/?p=UnsolicitedMessageError abc123 - gsmtp";

test("only Gmail refusing an email to a Gmail address as unsolicited counts as a refusal", () => {
	const READER = "reader@gmail.com";
	const plan = (fields) => getEventPlan(normalizePostshibaEvent({ email: READER, sg_message_id: "abc", ...fields }));
	const bounce = (reason, fields = {}) => plan({ event: "bounce", type: "blocked", status: "5.7.1", bounce_classification: "Reputation", reason, ...fields });
	const counts = (event, recipient = READER) => withRefusal(event, recipient).firsts.some(({ field }) => field === "refusedAt");

	const refused = bounce(GMAIL_UNSOLICITED);
	assert.deepEqual(withRefusal(refused, READER).firsts, [{ field: "softBouncedAt" }, { field: "refusedAt", stat: "refused" }]);
	assert.deepEqual([refused.status, refused.suppression], [null, null], "the email stays sent, and its contact as it is");
	assert.match(refused.error, /^Soft bounce: Reputation, \[192\.0\.2\.10 +12\] Gmail has detected that this message is likely unsolicited mail/);
	assert.ok(counts(bounce("Gmail has detected that this message is likely unsolicited mail. - gsmtp"), "reader@googlemail.com"), "Gmail's words alone");
	assert.equal(counts(refused, "reader@example.org"), false, "another mail server saying Gmail's words");
	assert.equal(
		counts(bounce("Gmail has detected that this message is likely suspicious due to the very low reputation of the sending IP address. - gsmtp")),
		false,
		"Gmail refusing the sending IP"
	);
	assert.equal(counts(bounce("The recipient's inbox is out of storage space. - gsmtp", { status: "5.2.2" })), false);

	const hard = plan({ event: "bounce", type: "bounce", reason: GMAIL_UNSOLICITED });
	assert.deepEqual(withRefusal(hard, READER).firsts, [{ field: "bouncedAt", stat: "bounced" }], "a hard bounce counts as one already");
	assert.equal(counts(plan({ event: "deferred", reason: GMAIL_UNSOLICITED })), false, "a deferral isn't a refusal");
});

describe("a send Gmail refuses as unsolicited, or its readers leave", () => {
	let app;
	let m;

	async function account(email) {
		const user = await signIn(email);
		await activate(user, { limitOverrides: { emailsPerMonth: 100_000, subscribers: 100_000 } });
		return user;
	}

	// A newsletter's campaign going out from a domain Gmail already knows, to contacts at readersAt, mailed before unless
	// isNew. Its jobs: the send's batches, and its first-send checks.
	async function sending(email, contacts, { readersAt = "gmail.com", isNew = false } = {}) {
		const user = await account(email);
		const slug = email.split("@")[0];
		const url = await as(user, () => catchRedirect(m.newsletters.saveNewsletter(null, form({ name: slug, slug, postalAddress: "1 Main St" }))));
		const send = { user, accountId: user.accountId, newsletterId: url.split("/").at(-1) };
		await addAuthor(user, send.newsletterId);
		await endSenderWarmup(send);
		await m.Contact.insertMany(
			Array.from({ length: contacts }, (_, index) => ({
				accountId: user.accountId,
				newsletterId: send.newsletterId,
				email: `mailcheap-test-${slug}-${index}@${readersAt}`,
				status: "active",
				...(!isNew && { lastSentAt: new Date(Date.now() - 3 * 86_400_000) }),
			}))
		);
		const draftUrl = await as(user, () => catchRedirect(m.campaigns.createCampaign(send.newsletterId)));
		send.campaignId = draftUrl.split("/").at(-1);
		await as(user, () => m.campaigns.saveCampaign(send.campaignId, { subject: "Issue", previewText: "Hi", body: "<p>Hello</p>" }));
		send.from = published.length;
		assert.deepEqual(await as(user, () => m.campaigns.sendCampaign(send.campaignId, {})), { ok: true });
		return send;
	}

	// The send's jobs published since it last ran them, in order: batches, or first-send checks.
	async function runJobs(send, name = "send-batch", limit = Infinity) {
		const route = name === "send-batch" ? m.sendBatchRoute : m.checkRoute;
		const jobs = published
			.slice(send.from)
			.filter(({ url, body }) => url.endsWith(`/api/jobs/${name}`) && String(body.accountId) === String(send.accountId))
			.filter((job) => !send.ran?.has(job))
			.slice(0, limit);
		send.ran ??= new Set();
		for (const job of jobs) {
			send.ran.add(job);
			await route.POST(jsonRequest(job.url, { method: "POST", body: job.body }));
		}
		return jobs.length;
	}

	// What the provider's webhook hands over when Gmail refuses one of the campaign's emails (lib/email-events.js): the
	// next ones not refused yet, or again the ones given.
	async function refuse(send, count, { messages, firstSend } = {}) {
		const refusing =
			messages ??
			(await m.Message.find({ accountId: send.accountId, campaignId: send.campaignId, kind: "campaign", status: "sent", refusedAt: null, ...(firstSend && { firstSend: true }) })
				.limit(count)
				.lean());
		for (const message of refusing) {
			await m.emailEvents.handleEmailEvent({
				type: "bounce",
				recordAs: "bounce",
				bounce: "soft",
				accountId: String(send.accountId),
				messageId: String(message._id),
				providerMessageId: null,
				email: message.email,
				reason: `Reputation, ${GMAIL_UNSOLICITED}`,
				occurredAt: new Date(),
				data: { type: "blocked", status: "5.7.1", reason: GMAIL_UNSOLICITED },
			});
		}
		return refusing;
	}

	const campaignOf = (send) => m.Campaign.findOne({ accountId: send.accountId, _id: send.campaignId }).lean();
	const accountOf = (send) => m.Account.findById(send.accountId).lean();

	// Nothing stopped the send: no pause, no wait for an admin, no word of either to anyone.
	async function assertGoing(send) {
		const campaign = await campaignOf(send);
		assert.deepEqual([campaign.status, campaign.pauseCode, campaign.sendCheck?.holdReason], ["sending", undefined, undefined]);
		const account = await accountOf(send);
		assert.deepEqual([account.status, account.sendingHold?.at], ["active", undefined]);
		assert.equal(await m.Alert.exists({ key: new RegExp(`${send.campaignId}$`) }), null);
		return campaign;
	}

	// A reader leaving through the unsubscribe link of the email they got, each from their own address.
	let leavers = 0;
	async function leave(send, contactId) {
		const token = createUnsubscribeToken({ contactId, newsletterId: send.newsletterId });
		leavers += 1;
		const headers = { "x-forwarded-for": `198.51.${Math.floor(leavers / 250)}.${(leavers % 250) + 1}` };
		const response = await m.unsubscribeRoute.POST(new Request(`http://localhost:3000/api/unsubscribe?token=${token}`, { method: "POST", headers }));
		assert.equal(response.status, 200);
	}

	const sentMessages = (send, limit) => m.Message.find({ accountId: send.accountId, campaignId: send.campaignId, status: "sent" }).sort({ _id: 1 }).limit(limit).lean();

	before(async () => {
		app = await startTestApp({ QSTASH_CURRENT_SIGNING_KEY: "sig-current", QSTASH_NEXT_SIGNING_KEY: "sig-next", SEND_RATE_PER_SECOND: "1000" });
		m = {
			newsletters: await import("../app/(app)/newsletters/actions.js"),
			campaigns: await import("../app/(app)/campaigns/actions.js"),
			sendBatchRoute: await import("../app/api/jobs/send-batch/route.js"),
			checkRoute: await import("../app/api/jobs/check-first-send/route.js"),
			emailEvents: await import("../lib/email-events.js"),
			unsubscribeRoute: await import("../app/api/unsubscribe/route.js"),
			siteExtensions: (await import("../lib/site-extensions.js")).siteExtensions,
			Account: (await import("../models/Account.js")).default,
			Alert: (await import("../models/Alert.js")).default,
			Campaign: (await import("../models/Campaign.js")).default,
			Contact: (await import("../models/Contact.js")).default,
			Message: (await import("../models/Message.js")).default,
		};
	});

	after(() => app?.stop());

	test("however many Gmail refuses, it goes on to its end: they're counted, and its owner reads once that nothing is paused", async () => {
		const send = await sending("refused-list@example.com", 600);
		await runJobs(send, "send-batch", 4);
		const before = { emails: platformEmails.length, telegram: telegramMessages.length };
		const [again] = await withEnv(TELEGRAM, () => refuse(send, 199));
		// The account's check runs once a minute at most: the last one reads them all.
		await m.Account.updateOne({ _id: send.accountId }, { $unset: { health: 1 } });
		await withEnv(TELEGRAM, () => refuse(send, 1));
		assert.equal((await assertGoing(send)).stats.refused, 200, "every email so far");
		await refuse(send, 1, { messages: [await m.Message.findOne({ accountId: send.accountId, _id: again._id }).lean()] });
		assert.equal((await campaignOf(send)).stats.refused, 200, "the same refusal delivered twice counts once");

		await withEnv(TELEGRAM, () => runJobs(send));
		const sent = await campaignOf(send);
		assert.deepEqual([sent.status, sent.stats.sent, sent.stats.refused], ["sent", 600, 200]);
		assert.equal((await accountOf(send)).status, "active");
		const emails = platformEmails.slice(before.emails).filter(({ to }) => to[0] === "refused-list@example.com");
		assert.equal(emails.some(({ subject }) => /paused|in review/i.test(subject)), false);
		const warnings = emails.filter(({ subject }) => subject === "[MailCheap] Bounces, complaints or refusals are high");
		assert.equal(warnings.length, 1);
		assert.match(warnings[0].text, /Refusal rate of [\d.]+% over the last 7 days \(limit 2\.00%\)\. Nothing is paused/);
		assert.equal(telegramMessages.length, before.telegram);
	});

	test("resumed by its owner after its bounces paused it, no refusal and no unsubscribe stops it again", async () => {
		const send = await sending("resumed-refused@example.com", 1000);
		await runJobs(send, "send-batch", 18);
		const messages = await sentMessages(send, 900);
		for (const message of messages.slice(0, 80)) {
			await m.emailEvents.handleEmailEvent({
				type: "bounce",
				bounce: "hard",
				reason: "550 5.1.1 user unknown",
				accountId: String(send.accountId),
				messageId: String(message._id),
				email: message.email,
				emails: [message.email],
			});
		}
		const paused = await campaignOf(send);
		assert.deepEqual([paused.status, paused.pauseCode], ["paused", "high_rates"], "80 bounces of 900 still pause it");
		await refuse(send, 100, { messages: messages.slice(80, 180) });
		assert.deepEqual([(await campaignOf(send)).status, (await campaignOf(send)).pauseCode], ["paused", "high_rates"], "refusals don't turn its pause into an admin's");

		send.from = published.length;
		assert.deepEqual(await as(send.user, () => m.campaigns.resumeCampaign(send.campaignId)), { ok: true });
		await refuse(send, 120, { messages: messages.slice(180, 300) });
		for (const { contactId } of messages.slice(300, 400)) await leave(send, contactId);
		await flushAfter();
		assert.equal((await campaignOf(send)).status, "sending");
		await runJobs(send);
		const sent = await campaignOf(send);
		assert.deepEqual([sent.status, sent.stats.sent, sent.stats.refused, sent.stats.unsubscribed], ["sent", 1000, 220, 100]);
		assert.equal((await accountOf(send)).status, "active");
	});

	test("however many readers leave, it goes on, and none of them gets the rest of it or a later issue", async () => {
		const send = await sending("readers-leave@example.com", 400);
		await runJobs(send, "send-batch", 2);
		const got = await sentMessages(send, 100);
		assert.equal(got.length, 100);
		for (const { contactId } of got.slice(0, 60)) await leave(send, contactId);
		const waiting = await m.Message.findOne({ accountId: send.accountId, campaignId: send.campaignId, status: "queued" }).lean();
		await leave(send, waiting.contactId);
		await flushAfter();
		assert.equal((await assertGoing(send)).stats.unsubscribed, 60, "60% of the readers it reached");
		await runJobs(send);
		const sent = await campaignOf(send);
		assert.deepEqual([sent.status, sent.stats.sent], ["sent", 399], "all but the one who left before their email");

		const left = [...got.slice(0, 60).map(({ contactId }) => contactId), waiting.contactId];
		const contacts = await m.Contact.find({ accountId: send.accountId, _id: { $in: left } }).lean();
		assert.equal(contacts.length, 61);
		assert.ok(contacts.every(({ status, unsubscribedAt }) => status === "unsubscribed" && unsubscribedAt instanceof Date), "each one is recorded");

		const nextUrl = await as(send.user, () => catchRedirect(m.campaigns.createCampaign(send.newsletterId)));
		const next = { ...send, campaignId: nextUrl.split("/").at(-1), from: published.length, ran: undefined };
		await as(send.user, () => m.campaigns.saveCampaign(next.campaignId, { subject: "Next issue", previewText: "Hi", body: "<p>Hello again</p>" }));
		assert.deepEqual(await as(send.user, () => m.campaigns.sendCampaign(next.campaignId, {})), { ok: true });
		await runJobs(next);
		const later = await campaignOf(next);
		assert.deepEqual([later.status, later.stats.sent], ["sent", 339]);
		assert.equal(await m.Message.countDocuments({ accountId: send.accountId, campaignId: next.campaignId, contactId: { $in: left } }), 0, "nobody who left is in it");
	});

	test("another mail server saying Gmail's words, to pause a newsletter, changes nothing", async () => {
		const send = await sending("not-gmail-refusals@example.com", 400, { readersAt: "example.org" });
		await runJobs(send, "send-batch", 1);
		await refuse(send, 50);
		await runJobs(send, "send-batch", 1);
		const campaign = await campaignOf(send);
		assert.deepEqual([campaign.status, campaign.stats.sent, campaign.stats.refused], ["sending", 100, 0]);
	});

	test("a first send's step Gmail refuses lets the next one go", async () => {
		const send = await sending("refused-first-send@example.com", 2000, { isNew: true });
		assert.deepEqual((await campaignOf(send)).firstSend.steps, [1000, 1000]);
		await runJobs(send);
		// The step's results, as the provider's events leave them: 600 refused, the others delivered.
		const sent = (await sentMessages(send, 1000)).map(({ _id }) => _id);
		await m.Message.updateMany({ accountId: send.accountId, _id: { $in: sent.slice(0, 600) } }, { $set: { refusedAt: new Date() } });
		await m.Message.updateMany({ accountId: send.accountId, _id: { $in: sent.slice(600) } }, { $set: { status: "delivered", deliveredAt: new Date() } });
		await runJobs(send, "check-first-send");
		await assertGoing(send);
		assert.equal(await m.Message.countDocuments({ accountId: send.accountId, campaignId: send.campaignId, status: "held" }), 0);
		await runJobs(send);
		assert.equal((await campaignOf(send)).stats.sent, 2000, "its next step went out");
	});

	test("a first send's step any mail server refuses has its results in, whatever its words, and the next one goes", async () => {
		const send = await sending("blocked-first-send@example.com", 2000, { readersAt: "example.org", isNew: true });
		await runJobs(send);
		const sent = await sentMessages(send, 1000);
		const REASONS = ["550 5.7.1 message rejected as spam", "550 5.7.1 blocked by policy", "550 part of their network is on our block list", "452 4.2.2 mailbox full"];
		for (const [index, message] of sent.slice(0, 600).entries()) {
			await m.emailEvents.handleEmailEvent({
				type: "bounce",
				bounce: "soft",
				accountId: String(send.accountId),
				messageId: String(message._id),
				email: message.email,
				reason: REASONS[index % REASONS.length],
				occurredAt: new Date(),
			});
		}
		await m.Message.updateMany({ accountId: send.accountId, _id: { $in: sent.slice(600).map(({ _id }) => _id) } }, { $set: { status: "delivered", deliveredAt: new Date() } });
		await runJobs(send, "check-first-send");
		assert.deepEqual([(await assertGoing(send)).stats.refused ?? 0, (await campaignOf(send)).firstSend.step], [0, 2]);
		await runJobs(send);
		assert.equal((await campaignOf(send)).stats.sent, 2000, "its next step went out");
	});

	test("what MailCheap Cloud's count takes out still holds a first send's step for an admin, whose release sends the next one", async () => {
		const send = await sending("cloud-held-step@example.com", 2000, { isNew: true });
		await runJobs(send);
		await m.Message.updateMany({ accountId: send.accountId, campaignId: send.campaignId, status: "sent" }, { $set: { status: "delivered", deliveredAt: new Date() } });
		const { adjustRates } = m.siteExtensions;
		m.siteExtensions.adjustRates = async (counts) => ({ ...counts, holdReason: "Inboxes refused many" });
		try {
			await runJobs(send, "check-first-send");
		} finally {
			m.siteExtensions.adjustRates = adjustRates;
		}
		const held = await campaignOf(send);
		assert.deepEqual([held.status, held.pauseCode, held.sendCheck.holdReason], ["paused", "send_review", "Inboxes refused many"]);
		const countHeld = () => m.Message.countDocuments({ accountId: send.accountId, campaignId: send.campaignId, status: "held" });
		assert.equal(await countHeld(), 1000, "the rest waits");
		assert.match((await as(send.user, () => m.campaigns.resumeCampaign(send.campaignId))).error, /^In review/, "its owner can't resume it");

		const admin = await signIn("admin@example.com");
		const { releaseSendHoldAction } = await import("../app/admin/actions.js");
		send.from = published.length;
		assert.deepEqual(await as(admin, () => releaseSendHoldAction(String(send.campaignId))), { ok: true });
		await runJobs(send, "check-first-send");
		await runJobs(send);
		assert.deepEqual([(await campaignOf(send)).stats.sent, await countHeld()], [2000, 0]);
	});
});
