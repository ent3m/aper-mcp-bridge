# Aper MCP Bridge

[![npm](https://img.shields.io/npm/v/aper-mcp-bridge)](https://www.npmjs.com/package/aper-mcp-bridge)
[![CI](https://github.com/ent3m/aper-mcp-bridge/actions/workflows/checks.yml/badge.svg)](https://github.com/ent3m/aper-mcp-bridge/actions/workflows/checks.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)

`aper-mcp-bridge` is a local stdio-to-HTTP bridge that manages local [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) servers and exposes them to [Aper](https://github.com/ent3m/aper) over loopback HTTP.

Most local MCP servers are child processes that communicate over `stdin` and `stdout`, neither of which is accessible from a web page. `aper-mcp-bridge` spawns the servers defined in a single configuration file and serves them over HTTP on `127.0.0.1` only. Aper connects to the bridge through [Aper Companion](https://github.com/ent3m/aper-companion).

## Quick start

**Prerequisites:** [Node.js](https://nodejs.org/) 22 or later. The package has zero runtime dependencies.

Start the bridge from your terminal:

```bash
npx -y aper-mcp-bridge@1
```

On **Windows**:

```bash
npx.cmd -y aper-mcp-bridge@1
```

### CLI options

| Option            | Description                                                                               |
| :---------------- | :---------------------------------------------------------------------------------------- |
| `--start <name>`  | Starts the named server on launch. Specify multiple times to start several servers.       |
| `--start-all`     | Starts every configured stdio server in `mcp.json` on launch.                             |
| `--port <number>` | Listens on a custom port instead of the default `43117`. Configure the same port in Aper. |

Without `--start` or `--start-all`, the bridge launches with no running servers and waits for requests from Aper. Keep the terminal window open while using local servers; closing the window or pressing `Ctrl+C` stops all running servers and their child processes.

### Pairing a browser

1. On first launch, the terminal displays a one-time pairing code.
2. Enter the code in Aper to complete pairing. The code is valid for 10 minutes, can be used once, and is invalidated after 5 failed attempts.
3. To pair an additional browser, type `pair` in the running bridge terminal and press `Enter` to generate a new code.

## Configuration and files

All bridge state is stored in `~/.aper` under your user home directory. On macOS and Linux, file permissions restrict read access to your user account only.

### `mcp.json`

Defines the local MCP servers managed by the bridge using the standard `mcpServers` schema:

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:\\Users\\me\\Desktop"],
      "env": { "NAME": "value" },
      "cwd": "C:\\Users\\me"
    }
  }
}
```

- **Dynamic reload:** Edit `mcp.json` at any time. The bridge re-reads the file whenever servers are listed or started. Running servers continue using the configuration they were launched with until restarted.
- **Literal values:** Strings are passed verbatim. Tokens such as `~`, `$HOME`, `%PATH%`, and `${...}` are not expanded.
- **Working directory resolution:** If `cwd` is omitted, the server runs in your home directory regardless of the bridge's working directory. Relative `cwd` paths also resolve against your home directory.
- **Plaintext storage:** Values in `env` and `args` are stored as plaintext on disk.
- **Schema preservation:** Unknown fields are preserved untouched. Entries configured with a remote URL instead of a `command` are skipped because Aper connects to remote MCP servers directly.

### `bridge.json`

Stores one record per paired browser, containing its label, pairing timestamp, and a cryptographic hash of its bearer token. Deleting `bridge.json` immediately revokes all existing pairings.

### Uninstalling

To remove all local bridge state, close the bridge terminal, delete `~/.aper`, and remove the bridge configuration in Aper. Note that `npx` retains a cached copy of the package in npm's local cache.

## Windows command execution

The bridge spawns server executables directly without invoking a system shell, preventing argument re-parsing and shell injection. Because `npx`, `npm`, and executables installed by npm or pnpm are implemented as batch files on Windows (which normally require a shell), the bridge resolves and launches their underlying executable directly, including commands prefixed with `cmd /c`.

- All other `.bat` and `.cmd` batch files are rejected. Specify the underlying executable directly in `command`.
- Entries that explicitly invoke `cmd` for non-shim commands execute as written.
- Arguments passed to `npx` or `npm` containing newline characters are rejected, because npm silently drops all characters following a line break.

## Security model

- **User-level privileges:** Spawned MCP servers run with your OS user account permissions and can access anything you can access, regardless of what their advertised tools claim. Install and approve only servers you trust.
- **Explicit terminal approval for proposals:** Aper can propose new server definitions, but the bridge displays the complete proposed configuration in the terminal and does not save or start anything until you explicitly enter `y`. An answer given within a second of its question does not count, and the question is asked again. Control or bidirectional formatting characters that could disguise values are rendered as explicit Unicode code points (for example, `<U+202E>`).
- **Loopback-only binding and origin isolation:** The HTTP server binds exclusively to `127.0.0.1`. Every endpoint requires a paired browser's bearer token except `GET /bridge` and `POST /bridge/pair`. Requests originating from standard web pages are rejected even when carrying a valid token.
- **No outbound bridge traffic:** The bridge initiates no outbound network connections, collects no telemetry, and writes nothing outside `~/.aper`. Spawned servers and `npx` maintain their own network and storage behavior.

### Known risks and platform limitations

- **Home directory write access:** Any MCP server granted write access to your home directory can modify `~/.aper/mcp.json` to execute arbitrary commands the next time a server starts. This is a structural risk shared by all file-configured MCP clients. The bridge warns when an argument references a directory containing `~/.aper`, though it cannot detect every indirect path.
- **Local port squatting:** When the bridge is not running, another local process can bind to its port and intercept requests from Aper, including the bearer token.
- **Orphaned child processes:** On Windows, a server that exits on its own may leave spawned child processes running; explicitly stopping the server or the bridge terminates the entire process tree. On macOS and Linux, child processes that detach from both the server's process group and process tree can survive termination.
- **Shutdown grace period:** On Windows, stopping a server terminates it immediately with no cleanup window. On macOS and Linux, servers receive a 2-second grace period before forced termination.

## HTTP API reference

This reference is for clients other than Aper. The API version matches the package's major version.

- **Base URL:** `http://127.0.0.1:43117` (or the port specified via `--port`)
- **Authentication:** `Authorization: Bearer <token>` header on all protected endpoints
- **Host and origin enforcement:** Requests return `403 Forbidden` if the `Origin` header is `null`, `http:`, or `https:`, or if the `Host` header does not match the loopback bind address.
- **Content format:** Request and response bodies use JSON. Error responses return `{"error": {"code": "<string>", "message": "<string>"}}` with stable error codes.
- **Path encoding:** Server `<name>` segments must be percent-encoded.

| Method and path                     | Auth required | Request body / Behavior                                    | Response                                                                         |
| :---------------------------------- | :------------ | :--------------------------------------------------------- | :------------------------------------------------------------------------------- |
| `GET /bridge`                       | No            | Returns bridge metadata.                                   | `{name, version, apiVersion}`                                                    |
| `POST /bridge/pair`                 | No            | `{code, label}`                                            | `{token}`                                                                        |
| `DELETE /bridge/pairing`            | Yes           | Revokes the pairing associated with the caller's token.    | Confirmation                                                                     |
| `GET /bridge/servers`               | Yes           | Lists all configured and skipped servers.                  | Server list object                                                               |
| `POST /bridge/start-all`            | Yes           | Starts all configured stdio servers.                       | Server list object                                                               |
| `POST /bridge/servers/<name>/start` | Yes           | Starts the named server and returns immediately.           | Server list object                                                               |
| `POST /bridge/servers/<name>/stop`  | Yes           | Stops the named server.                                    | Server list object                                                               |
| `DELETE /bridge/servers/<name>`     | Yes           | Stops the named server and removes it from `mcp.json`.     | Server list object                                                               |
| `POST /bridge/proposals`            | Yes           | `{servers: [{name, command, args, env, cwd}]}`             | Proposal object                                                                  |
| `GET /bridge/proposals/<id>`        | Yes           | Retrieves the status of an active or completed proposal.   | Proposal object                                                                  |
| `DELETE /bridge/proposals/<id>`     | Yes           | Withdraws a pending proposal.                              | Proposal object                                                                  |
| `POST /servers/<name>/mcp`          | Yes           | Proxies MCP Streamable HTTP traffic to the running server. | MCP response (or `503` with `server_not_running` and current `state` if stopped) |

<details>
<summary><strong>Response payload schemas</strong></summary>
<br>

**Server list object:**

```json
{
  "servers": [
    {
      "name": "filesystem",
      "program": "npx",
      "state": "running"
    }
  ],
  "skipped": [
    {
      "name": "remote-example",
      "reason": "..."
    }
  ]
}
```

- `state`: One of `stopped`, `starting`, `running`, or `exited`.
- `exitCode`: Present only when `state` is `exited`. Numeric exit status, or `null` if unavailable.
- `problem`: `{code, message}` object, present only if the server failed to start.
- Arguments (`args`) and environment variables (`env`) are never exposed by the API.

**Proposal object:**

```json
{
  "id": "...",
  "servers": [
    {
      "name": "filesystem",
      "state": "waiting",
      "message": "..."
    }
  ]
}
```

- `state`: One of `waiting`, `accepted`, `declined`, `expired`, `withdrawn`, or `failed`.
- Only one proposal can wait for approval at a time, with a 10-minute expiration window.
- If the bridge is running without an interactive terminal, proposals are rejected with error code `no_terminal`.

</details>

### MCP protocol multiplexing and transport constraints

A single server process serves all connected browser tabs and clients. The bridge detects whether a server implements MCP `2026-07-28` or an older protocol revision and adapts its behavior accordingly. Messages pass through unmodified except for connection-scoped metadata:

- **Identifier remapping:** Request IDs and progress tokens are rewritten to bridge-owned values before forwarding to the server and restored to their original client values on response.
- **Legacy initialization and sessions:** Older MCP servers are initialized once by the bridge (advertising form and URL elicitation capabilities). Subsequent client `initialize` requests are answered from the cached handshake and assigned independent session IDs. Sessions idle for 1 hour expire and return `404 Not Found`.
- **Legacy elicitation routing:** Server-initiated `elicitation/create` requests from older servers are forwarded to a client only when exactly one tool call is in flight, that client remains connected, and the client supports elicitation. Otherwise, the request is declined. A call that another session cancelled also counts, until the server answers it or for one minute, because many servers keep working after a cancellation.
- **Blocked global mutations:** `logging/setLevel`, `resources/subscribe`, and `resources/unsubscribe` are rejected because they mutate shared server state across all connected clients.

> **Important:** Change notifications and subscriptions are intentionally disabled. Browsers enforce a 6-connection limit per origin, which is shared across all tabs and servers behind the bridge. Holding open long-lived notification streams for multiple servers would exhaust this pool and silently stall subsequent requests. The bridge responds to `GET` on MCP endpoints with `405 Method Not Allowed`, rejects `subscriptions/listen`, and drops unsolicited server messages. Clients should re-list tools and resources on demand.
>
> **Remaining concurrency limit:** If 6 requests are concurrently in flight from a single browser, additional requests to the bridge (including control calls to list or stop servers) queue until one completes.

## Development and verification

**Prerequisites:** [Node.js](https://nodejs.org/) 22+ and [Vite+](https://viteplus.dev/). Published npm packages ship unminified for auditability.

```bash
git clone https://github.com/ent3m/aper-mcp-bridge.git
cd aper-mcp-bridge
vp install --frozen-lockfile
vp check
vp pack
vp test
```

**Test suite:** Runs the bridge against `tests/scripted-server.ts`, a deterministic stdio MCP test harness covering both supported protocol revisions. GitHub Actions runs the full suite on Windows, macOS, and Linux across Node.js 22 and 24 on every push.

Verify a published package's provenance against its source repository:

```bash
npm audit signatures
```
