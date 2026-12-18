# Security policy

Please report vulnerabilities privately to the maintainer rather than in a public issue. Include steps to reproduce and the affected version.

## Design summary
- The agent only reads and writes inside the open folder; paths are resolved through symlinks and junctions before every access.
- Writes, shell commands, Python, MCP tool calls and media generation require approval unless the user enables auto-approve in *user* settings (never from workspace settings).
- In untrusted folders (Restricted Mode) the agent is read-only and no MCP servers are started.
- API keys are stored in VS Code Secret Storage, never in settings files.
- Local engine commands run without a shell (arguments are passed as a list), so text from a model cannot inject shell commands.
- Webviews use a strict Content Security Policy; chat content is escaped before rendering.
- No telemetry is collected.
