---
name: claude-code-input-bridge
description: Use when building a tool that answers Claude Code from outside the terminal — a popup, voice app, phone, chat bot or dashboard that replies when Claude stops, asks a question (AskUserQuestion), needs a permission, or wants plan approval. Explains the hook-based method Superwhisper uses (plugin hooks + a blocking hook process + file IPC with a GUI app), with the exact hook JSON.
---

# Claude Code input bridge (the Superwhisper method)

An external app can take over every moment where Claude Code waits for a person. There is no special API for this. It is built entirely from **Claude Code hooks**: a hook process starts, shows the request in another app, **blocks until the person answers**, and prints the answer as hook JSON. If nobody answers, the hook exits with no output and the normal terminal UI takes over.

This was reverse-engineered from Superwhisper 3.4 (plugin `superwhisper@superwhisper` 1.0.0, repo https://github.com/superultrainc/superwhisper-claude-code) and checked against https://code.claude.com/docs/en/hooks (Nov 2026). Lines marked *(inferred)* come from binary strings and logs, not source.

## Architecture

```
Claude Code ──hook event (JSON on stdin)──▶ hook process (blocks)
                                              │ 1. write request → inbox file (+ optional URL-scheme ping)
                                              ▼
                                         GUI app shows popup, takes voice / text / choice
                                              │ 2. write answer → response file
hook process ◀──────── polls response file ───┘
     │ 3. print hook JSON on stdout, exit 0
     ▼
Claude Code continues with the answer
```

Superwhisper's parts:
- **Plugin** (`.claude-plugin/plugin.json` + `hooks/hooks.json`). No code ships in it. Every hook runs `${CLAUDE_HOOK:-/Applications/superwhisper.app/Contents/Resources/claude-hook}`, so the logic updates with the app and an env var can redirect it for testing.
- **Dispatcher**: `claude-hook` is `exec "$(dirname "$0")/agent-hook" claude "$@"`. One Swift binary, `agent-hook <claude|codex|grok>`, with an adapter per agent that maps each one's stdin JSON to shared request types.
- **IPC directory** `/tmp/superwhisper-agent/`: `debug.log`, `<requestId>` message and response files, and `disabled-*` flag files.
- **Inbox** *(inferred)*: a JSON payload per request, read by the app. If the write fails, a `superwhisper://agent-update?agent=…&status=…&summary=…` URL is opened instead.
- **Toggle skill** and **status line** that read the same flag files.

## Hook registration (hooks/hooks.json)

```json
{
  "hooks": {
    "Stop":              [{ "hooks": [{ "type": "command", "command": "${CLAUDE_PLUGIN_ROOT}/bin/bridge" }] }],
    "Notification":      [{ "hooks": [{ "type": "command", "command": "${CLAUDE_PLUGIN_ROOT}/bin/bridge" }] }],
    "PermissionRequest": [{ "hooks": [{ "type": "command", "command": "${CLAUDE_PLUGIN_ROOT}/bin/bridge" }] }],
    "PreToolUse":        [{ "matcher": "AskUserQuestion|ExitPlanMode",
                            "hooks": [{ "type": "command", "command": "${CLAUDE_PLUGIN_ROOT}/bin/bridge" }] }],
    "UserPromptSubmit":  [{ "hooks": [{ "type": "command", "command": "${CLAUDE_PLUGIN_ROOT}/bin/bridge", "timeout": 10 }] }]
  }
}
```

One executable handles every event and branches on `hook_event_name`. Superwhisper matches only `AskUserQuestion` in PreToolUse and handles `ExitPlanMode` in PermissionRequest. Either works.

**Timeouts.** The default is 600 s for command hooks, but only 30 s on UserPromptSubmit. Superwhisper sets none, so an unanswered popup ends at 10 minutes. Set an explicit `timeout` and stop polling a little before it, so you can clean up and exit on your own terms.

## Stdin

Common fields: `session_id`, `transcript_path`, `cwd`, `permission_mode`, `hook_event_name`.

| Event | Extra fields you use |
|---|---|
| Stop | `stop_hook_active`, `last_assistant_message` (Claude's final reply text) |
| PermissionRequest | `tool_name`, `tool_input`, `permission_suggestions` (optional), `mcp_server` for MCP tools |
| PreToolUse | `tool_name`, `tool_input`, `tool_use_id` |
| Notification | `message`, `title` (optional), `notification_type` (`permission_prompt`, `idle_prompt`, `elicitation_dialog`, `agent_needs_input`, …) |
| UserPromptSubmit | `prompt` |

## What to do per event and what to print

Exit 0 with **no stdout** in every case means "do nothing", and Claude Code carries on as if your hook weren't there. That is your fallback for dismissed, timed-out or disabled requests.

### Stop: "Claude finished, what next?"
Show `last_assistant_message`. If the person replies with text, block the stop and Claude carries on with the text as its instruction:
```json
{ "decision": "block", "reason": "<the person's reply>" }
```
- Claude Code overrides the next block after **8 consecutive** stop-blocks and ends the turn. The cap is raised with `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`.
- `stop_hook_active: true` means this stop already follows a block. Superwhisper still prompts on Stop, but skips prompting on other events when it's set.
- Stop does not fire when the user interrupts with Esc.

### PermissionRequest: "Allow this tool call?"
Build the prompt from `tool_name` + `tool_input`. Superwhisper's titles: "Run command?", "Search file contents?", "Search for files?", "Permission needed for <tool>". Its options: allow, deny, "Always allow in <project>", "Bypass permissions for this session".
```json
{ "hookSpecificOutput": { "hookEventName": "PermissionRequest",
  "decision": { "behavior": "allow" } } }
```
```json
{ "hookSpecificOutput": { "hookEventName": "PermissionRequest",
  "decision": { "behavior": "deny", "message": "<why, shown to Claude>", "interrupt": false } } }
```
- **Always allow**: return `"updatedPermissions"` in the allow decision, built from `permission_suggestions`. Entry types are `addRules`, `replaceRules`, `removeRules`, `setMode`, `addDirectories` and `removeDirectories`, and `destination` is `session`, `localSettings`, `projectSettings` or `userSettings`. Superwhisper instead edits `<cwd>/.claude/settings.local.json` itself. Prefer the documented field.
- **Bypass for the session**: Superwhisper remembers it per `session_id` and auto-allows later requests without prompting. Your hook state does this, not Claude Code.
- `updatedInput` (allow only) replaces the whole tool input.
- Exit code 2 is **not** read as a decision on this event. Always use JSON.

### PreToolUse on AskUserQuestion: "Claude asked a multiple-choice question"
`tool_input.questions[]` has `question`, `header`, `options[]` (`label`, `description`) and `multiSelect`. Answer by returning allow **plus** `updatedInput` with `answers` set. Allow alone is not enough:
```json
{ "hookSpecificOutput": { "hookEventName": "PreToolUse",
  "permissionDecision": "allow",
  "updatedInput": { "questions": [ ...unchanged... ],
                    "answers": { "<question text>": "<chosen label or free text>" } } } }
```
- `updatedInput` replaces the input, so copy `questions` back in.
- Key `answers` by the full question text. How to send several multiSelect choices isn't documented. Comma-joined labels is a guess, so test it.
- If a PermissionRequest for `AskUserQuestion` follows and `tool_input.answers` is already set, allow it straight away. Superwhisper logs "auto-approving (answers already provided by PreToolUse hook)". Without answers, exit silently so the terminal shows the question.

### ExitPlanMode: "Approve this plan?"
`tool_input` has `plan` and `planFilePath`, filled in by Claude Code before hooks run. Superwhisper (an older approach) found the plan through the transcript's `"slug"` and read `~/.claude/plans/<slug>.md`, falling back to the newest plan file. It asks "Approve this implementation plan?" with the options "Start implementing the plan" and "Go back and revise the plan". Approve is allow. Revise is deny, with the person's feedback as `message` (PermissionRequest) or `permissionDecisionReason` (PreToolUse).

### Notification
Fire-and-forget. It can't change anything, and its exit code and output are ignored. Use it to update status in your app, for example "waiting for input".

### UserPromptSubmit
The person typed in the terminal instead. Close any open popup for this `session_id` (send a `dismiss`) and exit quickly with no output.

## IPC design (copy this)

- **Request id**: `<session_id>-stop` for Stop and `<session_id>-<hook pid>` for the rest. That gives one Stop popup per session, and a newer Stop replaces the older one.
- **Request payload** (Superwhisper's field names): `kind` (`update`|`dismiss`), `sessionId`, `requestId`, `agent` (`claude-code`), `status` (`completed`|`permission`|`question`), `summary` (short title), `message` or `messageFile` (long text in a side file), `responseFile`, `project` (basename of cwd), `branch`, `title`, `hookPid`.
- **Write files atomically**: write to a temp file, then `rename`. The app should do the same for the response file.
- **Response**: the app writes the answer to `responseFile`, and the hook polls for it every 100–250 ms. **An empty response means dismissed.** Exit with no output and the terminal takes over.
- **Cancellation**: trap SIGINT and SIGTERM, send a `dismiss` for this request and exit 0. Superwhisper logs "SIGINT received … dismissing".
- **Notify**: drop the payload in the inbox. If the app might not be watching, also open a custom URL scheme (`open "mytool://agent-update?requestId=…"`).
- **Logging**: append to a debug log. Never print anything except the final JSON to stdout, because stdout is parsed as JSON only when it is a single object.

## Kill switches (build these in)

- **Per project**: flag file `disabled-<md5(cwd)>`, toggled by a skill. Superwhisper's: `h=$(echo -n "$PWD" | md5 -q); touch /tmp/superwhisper-agent/disabled-$h`.
- **Per session**: flag file `disabled-<session_id>`. In observed logs, every dismissed popup was followed by this file being created, so dismissing mutes the rest of that session *(inferred: the app writes it)*.
- **Global**: disable the plugin (`claude plugin disable <name>@<marketplace>`) or turn it off in the app.
- **Status line**: show ✓/✗ from the same flags so the state is visible.
- Check the flags **first** and exit 0 at once if one is set.

## Minimal hook (Python, file IPC)

```python
#!/usr/bin/env python3
import hashlib, json, os, signal, sys, time

STATE = os.path.join(os.environ.get("TMPDIR", "/tmp"), "mybridge")   # per-user, not world-readable
POLL_LIMIT = 540                                                      # below the hook timeout

def emit(obj=None):
    if obj is not None:
        sys.stdout.write(json.dumps(obj))
    sys.exit(0)

def write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f)
    os.replace(tmp, path)

def ask(inp, status, summary, message, request_id):
    inbox = os.path.join(STATE, "inbox")
    os.makedirs(inbox, mode=0o700, exist_ok=True)
    resp = os.path.join(STATE, request_id + ".response")
    base = {"sessionId": inp["session_id"], "requestId": request_id, "agent": "claude-code",
            "project": os.path.basename(inp.get("cwd", "")), "hookPid": os.getpid()}
    def dismiss(*_):
        write_json(os.path.join(inbox, request_id + ".dismiss.json"), {**base, "kind": "dismiss"})
        emit()
    signal.signal(signal.SIGINT, dismiss)
    signal.signal(signal.SIGTERM, dismiss)
    write_json(os.path.join(inbox, request_id + ".json"),
               {**base, "kind": "update", "status": status, "summary": summary,
                "message": message, "responseFile": resp})
    deadline = time.time() + POLL_LIMIT
    while time.time() < deadline:
        if os.path.exists(resp):
            with open(resp) as f:
                text = f.read().strip()
            os.remove(resp)
            return text or None           # empty = dismissed
        time.sleep(0.2)
    dismiss()

def main():
    inp = json.load(sys.stdin)
    sid, cwd = inp["session_id"], inp.get("cwd", "")
    for flag in (sid, hashlib.md5(cwd.encode()).hexdigest()):
        if os.path.exists(os.path.join(STATE, "disabled-" + flag)):
            emit()
    ev = inp["hook_event_name"]
    if ev == "Stop":
        reply = ask(inp, "completed", "Task complete", inp.get("last_assistant_message", ""), sid + "-stop")
        emit({"decision": "block", "reason": reply} if reply else None)
    if ev == "PreToolUse" and inp.get("tool_name") == "AskUserQuestion":
        ti = inp["tool_input"]
        reply = ask(inp, "question", ti["questions"][0]["question"], json.dumps(ti), f"{sid}-{os.getpid()}")
        if not reply:
            emit()
        answers = json.loads(reply)        # app returns {"<question text>": "<answer>"}
        emit({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow",
                                     "updatedInput": {**ti, "answers": answers}}})
    if ev == "PermissionRequest":
        if inp.get("tool_name") == "AskUserQuestion":
            emit({"hookSpecificOutput": {"hookEventName": "PermissionRequest",
                                         "decision": {"behavior": "allow"}}}
                 if inp["tool_input"].get("answers") else None)
        reply = ask(inp, "permission", f"Allow {inp['tool_name']}?",
                    json.dumps(inp["tool_input"]), f"{sid}-{os.getpid()}")
        if reply in ("allow", "deny"):
            decision = {"behavior": reply}
            if reply == "deny":
                decision["message"] = "Denied from the bridge app"
            emit({"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": decision}})
        emit()
    if ev == "UserPromptSubmit":
        pass                               # send a dismiss for any open request in this session
    emit()                                 # Notification and everything else: no output

main()
```

## Gotchas

- `/tmp/superwhisper-agent/` is world-readable and holds Claude's replies. Use `$TMPDIR` or `~/Library/Application Support/<app>` with mode 0700.
- Hooks for one event **run in parallel** with the user's other hooks (sounds, TTS, other bridges). Two bridges answering the same prompt race each other.
- Keep UserPromptSubmit and Notification handlers fast. Only Stop, PermissionRequest and PreToolUse should block.
- Exit 0 with no output everywhere you aren't sure. A crash or a non-JSON stdout should never wedge the session.
- Test with `claude --debug`. `/hooks` lists what is registered, and an env-var override of the command path (like `CLAUDE_HOOK`) lets you swap in a dev build.
