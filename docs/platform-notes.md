# Platform notes (verified on Google Meet)

Google Meet behavior this app relies on, as verified on real calls. Part of [Incident Scribe](../README.md).

- Bots can only send chat to **everyone**. A direct message returns `400 cannot_direct_message_non_zoom_participant`, so catch-ups are public and labeled that way.
- The bot's own chat messages are not echoed back as events, so a sent message can be shown as "accepted by Recall" but not confirmed as seen.
- Incoming chat messages arrive as `participant_events.chat_message`.
- People already in the call get a `participant_events.join` when recording starts; the catch-up ignores that initial roster.
- On rejoin, Meet sometimes keeps a participant's ID and sometimes issues a new one. Signed-in users also carry a stable `static_participant_id`. Someone who was already in the call (the same ID returning, or the same static ID) is not briefed again when they rejoin: they heard the call before, and a public briefing would be noise for everyone else (`recordJoin` in `incidentStore.ts`, `decideCatchup` in `catchup.ts`). This works across restarts, because it is decided from stored participants. A guest who rejoins with a new ID can't be recognized and is treated as new; only the 45-second cooldown between briefings holds back a repeat.
- With `video_mixed_mp4: null` the recording keeps only the transcript, participant events and meeting metadata.
