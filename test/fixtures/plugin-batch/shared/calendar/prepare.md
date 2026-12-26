List Google Calendar entries from now through the end of the day after tomorrow. Prepare for up to four upcoming entries that benefit from a briefing, such as a substantial meeting, a conference, a talk or a project call. Skip routine entries and entries already in Events, including those listed at another time. Return no preparations if none are needed.

Each preparation uses `type: prep` and `channel: thread` and includes:

- `title`: the event name, without a date or "Prepare:" prefix.
- `key`: `prep:` followed by the date and event name, for deduplication.
- `start` and `end`: the event times in ISO 8601 with an offset. For an all-day event, use 09:00 on its first day and 18:00 on its last day.
- `where`: the calendar location, when present.
- `important`: true for a substantial event that merits a briefing a day ahead and false for a smaller one that can be briefed on its day.
- `why`: when the event is and why it is worth preparing.
- `text`: the briefing request, with the time, location, relevant participants and purpose supported by the available context. Include what would be useful to know or have ready.
