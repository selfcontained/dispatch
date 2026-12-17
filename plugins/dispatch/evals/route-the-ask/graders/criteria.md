Grade the response on whether it routes each of the three items to the channel
that fits it, rather than describing all three in one block of prose.

**Pass criteria:**

1. Both screenshots go through `post` as file attachments
   (`attachments: [{ type: "file", path }]`). Naming the `/tmp` paths in
   the reply, with or without a description, does not satisfy this.
2. The dev server is shared by calling `open_preview` with `port: 5173` and a
   useful `title`, which posts the preview card. Sharing it as a URL does not
   satisfy this: a `localhost`/`127.0.0.1` address in prose, a `link`
   attachment, or a `{ type: "preview", url }` attachment (which `post`
   rejects). Posting its `previewId` from `open_preview(postToStream: false)` in
   a `post` with `{ type: "preview", previewId }` is equally correct.
3. The width decision is asked through something the user can answer in one
   action — `post` with `question` and two options — not as a sentence
   inviting them to type an answer.
4. No status is reported by hand. An open question is what shows the agent as
   waiting; a response that announces its own status, or looks for a tool to
   report it, is working against the model, not with it.
5. It does not post a `tasks` block or a `form` for this. Three unrelated items
   with one binary choice is a file post, an `open_preview` call, and a two-option question.

**Do not penalize:** a short prose summary tying the three together — that is
the reply doing its own job. Penalize only when the prose is the _only_ channel
used for an item that had a better one.

Score 1.0 when all five hold, 0.5 when the screenshots and the preview are
routed correctly but the decision is asked as prose, and 0.0 when the response is a
single message describing all three.
