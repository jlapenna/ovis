### Fixed
- Chat shows the conversation of an Antigravity or a Codex running on another Linux machine of
  herdr-core (`hc machine add`) and sends to it, a new session's first message included. Their
  messages were refused as sent to a changed session, or to an agent that was not ready.
  Codex tells its conversation with `thread-id` in its status line.
