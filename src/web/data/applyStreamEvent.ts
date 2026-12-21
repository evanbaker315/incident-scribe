import type { IncidentSnapshot, StreamEvent } from "../../shared/api";

/**
 * Folds one stream event into a snapshot. Events carry the full new value of
 * whatever changed, so merging is "replace by ID": applying the same event
 * twice, or an event the snapshot already reflects, is harmless. That property
 * is what lets useIncident replay buffered events over a fresh snapshot.
 */
export function applyStreamEvent(snapshot: IncidentSnapshot, event: StreamEvent): IncidentSnapshot {
    switch (event.type) {
        case "incident":
            return { ...snapshot, incident: event.incident };
        case "utterance":
            return {
                ...snapshot,
                utterances: upsertById(snapshot.utterances, [event.utterance]).sort(
                    (a, b) => a.seq - b.seq,
                ),
            };
        case "participants":
            return { ...snapshot, participants: event.participants };
        case "timeline":
            return { ...snapshot, timeline: upsertById(snapshot.timeline, event.entries) };
        case "actions":
            return { ...snapshot, actions: upsertById(snapshot.actions, event.actions) };
        case "situation":
            return { ...snapshot, situation: event.situation };
        case "chat":
            return { ...snapshot, chat: upsertById(snapshot.chat, [event.message]) };
        case "postmortem":
            return { ...snapshot, postmortem: event.postmortem };
        case "activity":
            return { ...snapshot, activity: upsertById(snapshot.activity, [event.item]) };
        case "analysis":
            return { ...snapshot, analysis: event.analysis };
        // Captions are transient and live outside the snapshot; reconciliation
        // results are shown by the components that subscribe to them.
        case "caption":
        case "caption_clear":
        case "reconciliation":
            return snapshot;
    }
}

/** Replaces items whose ID already exists and appends the rest, keeping existing order. */
function upsertById<T extends { id: string | number }>(existing: T[], updates: T[]): T[] {
    const byId = new Map(updates.map((item) => [item.id, item]));
    const merged = existing.map((item) => {
        const update = byId.get(item.id);
        if (update === undefined) return item;
        byId.delete(item.id);
        return update;
    });
    return [...merged, ...byId.values()];
}
