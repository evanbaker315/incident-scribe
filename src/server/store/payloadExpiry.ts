import type { WebhookEventStore } from "./webhookEvents";

/**
 * Raw webhook bodies are kept for debugging, not forever.
 *
 * Bodies hold transcript text, names and chat, so once they have served their
 * purpose they are replaced with {"expired":true}:
 *
 *   unmatched  after 24 hours (events for bots this app never created, which
 *              the status endpoint receives for the whole Recall workspace)
 *   processed  after 7 days (what they produced is already in the incident)
 *   failed     after 7 days too (long enough to investigate; nothing
 *              retries a failed event, so the body is only evidence)
 *
 * Pending events keep their bodies until they are processed: startup recovery
 * (inbox.resumePending) replays them from the stored body. An event leaves
 * pending once it is processed or runs out of attempts, normally seconds after
 * it arrives, or at the next startup if the server stopped first.
 *
 * Rows are never deleted. Each one keeps its webhook-id, status and IDs, so a
 * late retry from Recall is still recognized as a duplicate, and the
 * developer diagnostics can still show the event, marked "Payload expired".
 *
 * Runs at startup and then hourly. Both ages are set in .env.
 */

export interface PayloadExpiryOptions {
    unmatchedAfterHours: number;
    processedAfterHours: number;
}

const HOUR_MS = 60 * 60 * 1000;

export class PayloadExpiry {
    private interval: NodeJS.Timeout | null = null;

    constructor(
        private readonly events: Pick<WebhookEventStore, "expireBodies">,
        private readonly options: PayloadExpiryOptions,
        /** Wall-clock ms. Injectable for tests. */
        private readonly now: () => number = Date.now,
    ) {}

    /** Expires what is old enough now. Returns how many bodies were expired. */
    runOnce(): number {
        const now = this.now();
        const before = (hours: number) => new Date(now - hours * HOUR_MS).toISOString();
        const expired = this.events.expireBodies({
            unmatchedBefore: before(this.options.unmatchedAfterHours),
            processedBefore: before(this.options.processedAfterHours),
            at: new Date(now).toISOString(),
        });
        if (expired > 0) console.log(`[cleanup] expired ${expired} stored webhook payload(s)`);
        return expired;
    }

    /** Runs every hour from now on. Calling it again does nothing. */
    startHourly(): void {
        if (this.interval) return;
        // App-wide housekeeping, not incident logic, so it uses a real timer.
        // unref(): it never keeps the process (or a test run) alive.
        this.interval = setInterval(() => {
            try {
                this.runOnce();
            } catch (error) {
                console.error("[cleanup] expiring webhook payloads failed", error);
            }
        }, HOUR_MS);
        this.interval.unref();
    }

    stop(): void {
        if (this.interval) clearInterval(this.interval);
        this.interval = null;
    }
}
