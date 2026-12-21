import type { Caption, StreamEvent } from "../../shared/api";

type CaptionEvent = Extract<StreamEvent, { type: "caption" | "caption_clear" }>;

/**
 * Live captions on the dashboard side.
 *
 * Captions are in-progress speech that the server never stores, so they live
 * here instead of in the incident snapshot and are simply dropped whenever the
 * page cannot be sure they are current (see useIncident).
 *
 * Recall can revise a caption several times a second. Updates are collected
 * and handed to React at most once per animation frame, keeping only the
 * newest text per caption key. A clear is applied at once, so the caption
 * disappears in the same frame as the final utterance that replaces it.
 */
export class CaptionFrames {
    private readonly shown = new Map<string, Caption>();
    private readonly pending = new Map<string, Caption>();
    private frame: number | null = null;

    constructor(
        private readonly onChange: (captions: Caption[]) => void,
        private readonly schedule: (flush: () => void) => number = (flush) =>
            requestAnimationFrame(flush),
        private readonly cancel: (frame: number) => void = (frame) => cancelAnimationFrame(frame),
    ) {}

    apply(event: CaptionEvent): void {
        if (event.type === "caption") {
            this.pending.set(event.caption.key, event.caption);
            this.frame ??= this.schedule(() => this.flush());
            return;
        }
        this.pending.delete(event.key);
        if (this.shown.delete(event.key)) this.emit();
    }

    /** Drops everything, e.g. when the stream disconnects or capture ends. */
    clear(): void {
        this.pending.clear();
        if (this.frame !== null) this.cancel(this.frame);
        this.frame = null;
        if (this.shown.size > 0) {
            this.shown.clear();
            this.emit();
        }
    }

    private flush(): void {
        this.frame = null;
        for (const [key, caption] of this.pending) this.shown.set(key, caption);
        this.pending.clear();
        this.emit();
    }

    private emit(): void {
        this.onChange([...this.shown.values()]);
    }
}

export function isCaptionEvent(event: StreamEvent): event is CaptionEvent {
    return event.type === "caption" || event.type === "caption_clear";
}
