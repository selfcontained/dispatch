Fix agents failing with "did not complete the ACP handshake within 45s" when many launch at once, such as a batch of owner reviews. Each runner now starts at most two Codex and three Claude engines at a time; the rest wait their turn, and their startup timeout begins only when they start. Stopping or archiving an agent that is still waiting means its engine never starts.

A handshake timeout now names the step that did not answer, for example `no reply to session/new after 44.1s`.
