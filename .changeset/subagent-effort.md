---
'ai-sdk-harness-plugins': patch
---

A subagent sets its reasoning effort with `effort` (`low`, `medium`, `high`, `xhigh`, `max`): Claude Code reads it in the head of the subagent's file, and the loader of Claude Code plugins reads it there too. Without it, the subagent keeps the main agent's effort, as a Codex subagent always does. The Codex runtime no longer writes a Claude model id (`claude-…`) as the model of a subagent: like the Claude Code aliases, it names no Codex model.
