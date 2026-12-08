import { array, literal, object, string } from "./schema.js";
/** A live engine request for permission, held by the host until answered or cancelled. */
export const permissionRequest = object({
  id: string,
  toolCallId: string,
  title: string,
  /** Plain-text preview of the requested operation. */
  details: string,
  createdAt: string,
  options: array(
    object({
      optionId: string,
      name: string,
      kind: literal(
        "allow_once",
        "allow_always",
        "reject_once",
        "reject_always"
      ),
    })
  ),
});
