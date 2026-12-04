/** Journal envelopes for runner-owned, schema-validated session events. */
import { integer, literal, object, optional, string } from "./schema.js";
import {
  sessionEvent as hostEvent,
  SESSION_EVENTS_VERSION,
} from "./session-events.js";
export { permissionRequest } from "./permissions.js";
export { sessionEvent as hostEvent } from "./session-events.js";
export const journalEntryFields = {
  v: literal(SESSION_EVENTS_VERSION),
  seq: integer,
  at: string,
  event: hostEvent,
  journalId: optional(string),
};
export const journalEntry = object(journalEntryFields);
