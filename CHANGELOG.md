# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

--------------------------------------------------------------
## [1.5.1]

The theme: **every way to connect over the network now has a way to authenticate** - including
clients that cannot open a browser and Komodo accounts that cannot sign in with a password. Nothing
changes unless you use one of the new options; `stdio`, the browser login and the read-only mode
with authentication switched off behave as in 1.5.0.

> **Upgrade notes**
> - **Node.js 22.23.4 or newer is required** (or 24.22.1+ / 26.12.1+). Older Node.js releases have a
>   security flaw (Node2Shell, CVE-2026-111497). The Docker image already uses the newest Node.js 22.
> - **Settings are checked strictly.** A config file with an unknown section or key is invalid. If you
>   set it with `MCP_CONFIG_FILE_PATH`, the server does not start and lists every problem. A file found
>   in the working directory stops the start too when it has `[tools]`, `[redaction]`, `[auth]`,
>   `[security]` or the audit log settings; `MCP_CONFIG_DISCOVERY=false` turns that search off. Yes/no
>   settings only accept `true`/`false`, `1`/`0`, `yes`/`no` or `on`/`off`. See
>   [Strict Checking](config/README.md#strict-checking).
> - **One signed-in user can have at most 50 sessions at a time**; more are refused. If many clients
>   share one account, raise `MCP_MAX_SESSIONS_PER_PRINCIPAL`.
> - **Audit log files are no longer deleted** by log rotation or retention. Remove old ones yourself.
> - **An unknown name in the tool filter stops the start.** `MCP_TOOLS_ALLOWED_CATEGORIES`,
>   `MCP_TOOLS_EXCLUDED_CATEGORIES` and `MCP_TOOLS_EXCLUDED_TOOLS` (or `[tools]` in the config file)
>   accept only categories and tools that exist, in any case. Before, an unknown one was ignored.
> - **Every setting in a `.env` file now takes effect.** Check a `.env` in the server's working
>   directory: until now only some of its settings applied, see Fixed.
> - **Requests to Komodo end after `KOMODO_API_TIMEOUT_MS`** (30 s by default), refreshing a resource
>   sync included, which pulls the sync's git repo. Raise the setting if that takes longer for you.
> - **`komodo_exec` runs each call in a terminal of its own.** To keep a shell's state (working
>   directory, variables) between calls, name a terminal: `terminal: "mcp"` gives back the shared
>   terminal on a server that calls used before. Programs started in the background (`nohup … &`)
>   keep running after their terminal is removed.
> - **Check a config you copied from an example in `config/`.** The examples allowed CORS from every
>   origin, trusted a proxy on the same machine and switched HSTS off for HTTPS, see Fixed.
> - **Clients sign in again once** after the upgrade (as after any restart - sessions live in memory).
> - **Plain HTTP with a non-`localhost` `MCP_BASE_URL`:** OAuth needs HTTPS. The server now says so
>   at startup and stops, instead of failing with an unhelpful error. Use HTTPS, or see
>   [Plain HTTP on private networks](config/README.md#plain-http-on-private-networks).

### Added

- **Sign in with a Komodo API key.** The login page has a second tab next to username/password. Use
  it when your Komodo account signs in through SSO (OIDC, GitHub, Google), has two-factor
  authentication, or when the client should act as a service user. When Komodo has local login
  switched off, the password tab is hidden.
- **Connect without a browser: OAuth client credentials.** Gateways, automation and other
  machine-to-machine clients can request a token from `POST /token` with the standard
  `client_credentials` grant - `client_id` is a Komodo API key, `client_secret` its secret. The
  client acts as the Komodo user the key belongs to, with that user's permissions. No server
  configuration needed. ([#182](https://github.com/MP-Tool/komodo-mcp-server/issues/182))
- **API-key headers for clients that can only send fixed headers.** With
  `MCP_AUTH_API_KEY_HEADER=true` the server also accepts Komodo's `X-Api-Key` / `X-Api-Secret`
  headers on `/mcp`. Off by default, because the long-lived secret then travels with every request.
- **Sessions that last.** Signed-in clients get a refresh token, so a login no longer ends after an
  hour: a password session lasts as long as the Komodo login behind it (Komodo's `jwt_ttl`, one
  day by default), an API-key session as long as the key is valid.
- **The login page shows which client is signing in** and where you are sent back to.
- **Machine clients can give a token back.** A client that got its token with OAuth client
  credentials can now revoke it at `/revoke` before it expires, with the same credentials. Before,
  the server announced that address but turned such clients away.
- New guide: [examples/machine-clients](examples/machine-clients/).
- **Sign-in from desktop apps with their own link scheme.** After sign-in, clients may now also
  return to app links in reverse-domain form (`com.example.app:/callback`). Short schemes of a single
  app can be allowed with `MCP_AUTH_REDIRECT_SCHEMES`. See the
  [configuration reference](config/README.md#mcp-server-authentication).
- **`MCP_MAX_SESSIONS_PER_PRINCIPAL`**: how many sessions one signed-in user may hold at once (default 50).
- **The health check names the framework version** the server runs on, next to its own version - useful
  when reporting a problem.
- **The container list shows resource usage.** `komodo_container_list` now includes each container's
  CPU, memory, network and disk usage and its process count whenever Komodo has collected them - no
  extra calls, no extra permissions. Requested in [#201](https://github.com/MP-Tool/komodo-mcp-server/issues/201), contributed
  by **htazq** in [#227](https://github.com/MP-Tool/komodo-mcp-server/pull/227) - thank you!
- **Mistyped variable names are reported.** An `MCP_` variable the server does not know is named at
  start-up, with the setting you probably meant: `MCP_TOOLS_EXCLUDED_TOOL` → `MCP_TOOLS_EXCLUDED_TOOLS`.
  The server still starts, since other programs may use the same prefix.
- **`MCP_CONFIG_DISCOVERY=false`** stops the search for a config file in the working directory - for an
  agent or a gateway that starts the server where its own `config.yaml` lies
  ([#191](https://github.com/MP-Tool/komodo-mcp-server/issues/191)).

### Changed

- The username/password login no longer forces a new sign-in every hour (see *Sessions that last*).
- With authentication on, the server needs only `KOMODO_URL`; `KOMODO_API_KEY` / `KOMODO_API_SECRET`
  are used for `stdio` and the read-only mode.
- **Stopping the server lets running calls finish**, for up to a few seconds, before it closes the
  sessions. Before, a stop cut off every call in flight.
- **`/ready` no longer reports session counts.** Its status code and `status` text are unchanged.
- **Create, update and delete results show the resource as a JSON block**, like the `*_info` tools,
  and so does refreshing a resource sync. In a block the redaction reads the resource as data, so
  secret variables and alerter URLs are masked there by the same rules as everywhere else.
- **The audit log stays in one file.** The server no longer rotates or deletes it, so it grows until
  you rotate it yourself, for example with logrotate; a file moved aside or deleted is created anew
  with the next record. `LOG_MAX_FILE_SIZE` and `LOG_MAX_FILES` apply to the other log files only.
- **Resource links tell their size.** A result that hands its content over as a resource link now
  says how many bytes the client will read there (`size`), so a client can judge the content before
  fetching it.
- **The TOML export counts what the client gets.** For a linked export, `summary.bytes` is now the
  size of the masked export the client reads, the same as the link's `size`; before, it counted the
  export before masking. An inline export no longer reports `bytes`, since the export itself is in
  the result. Found by **ka0n** - thank you!

### Security

- **No way in without a credential - unchanged, and now spelled out.** The request in #182 was a
  switch that would let unauthenticated network callers act with the server's Komodo credentials
  again. That is the situation advisory GHSA-gf32-w3f6-crx6 was about, so there is no such switch:
  every new option above makes the *caller* present a credential, and the caller then gets exactly
  what that credential is worth in Komodo. With authentication switched off the network server
  stays read-only, whatever else is configured.
- **The server's own Komodo credentials are only used where you put them to use:** for `stdio` and
  for the read-only mode. A signed-in user never acts through them.
- **Sessions belong to whoever opened them.** A session id alone is no longer enough to use a
  session; the request has to be authenticated as the same user or client.
- **Stricter sign-in protocol:** tokens are issued by the server itself (random, stored only as
  digests, bound to the client and to this server), refresh tokens are rotated on every use and a
  replayed one ends the session, authorization codes can only be redeemed by the client they were
  issued to, and the login form only works for a sign-in the server itself started.
- **Permission changes take effect sooner.** A session is re-checked against Komodo whenever its
  token is refreshed: a deleted API key or a disabled user ends it, changed permissions are picked up.
- **Guessing API keys is stopped.** An address that tries 20 different wrong keys within 15 minutes
  is locked out until that window ends. A client that keeps sending one outdated key does not count
  as guessing, so it does not lock out others behind the same address, and keys that worked before
  keep working during a lockout. Input that does not look like a Komodo API key is rejected without
  being forwarded to Komodo.
- **One caller's failed sign-ins no longer lock everyone out.** Komodo blocks an address for a short
  while after a few failed sign-ins. Every request the MCP server makes to Komodo is made for one of
  its callers, so until now Komodo saw all of them under the MCP server's address: a few wrong keys
  from anyone, or a client that kept using a deleted key, blocked every user. The server now names
  the caller on every request to Komodo, the way a reverse proxy does (`Forwarded` and
  `X-Forwarded-For`), so only that caller's address is blocked. If the MCP server itself runs behind
  a reverse proxy, set `MCP_TRUST_PROXY` so it knows the real address.
- **A blocked sign-in says so.** When Komodo turns sign-ins away for now, clients get "too many
  attempts" (HTTP 429) with the time to wait, instead of a server error.
- **Failed sign-ins on the login page are recorded in the audit log** (without what was typed).
- **Sign-in pages are never stored** by the browser or a proxy in between.
- **A token can only be revoked by the client it was issued to.**
- **Compressed request bodies are refused** (`415`). Unpacking them was the way in for Node2Shell.
- **Secret redaction covers more**: error messages of failed tools, secrets nested below a sensitive
  key, and more formats in text (quoted, numeric and URL credentials).
- **Secrets are masked however they are quoted.** A value in quotes with escaped quotes inside, in
  triple quotes, or spread over several lines - such as a private key in an environment variable -
  could show up partly or fully readable in tool results, most of all in the text of create and
  update results and in full `*_info` output. Such values are now masked whatever their quoting or
  escaping, private keys as a whole block, and the rules for secret variables and alerter URLs also
  apply to the TOML file of a resource sync. A value that is masked in one part of a result is
  masked in every other part as well. The fix comes with MCP Server Framework 1.3.0, see its
  advisory GHSA-fqh4-6wx2-4c5h. Reported by **ka0n** - thank you!
- **A TOML export that cannot be read is withheld.** Secret variables and alerter URLs in an export
  are masked by rules that need it as a TOML document. Should Komodo return an export that does not
  read as TOML, the tool now reports an error instead of showing it with masking that may be
  incomplete. Found by **ka0n** - thank you!
- **The audit log no longer loses records.** Rotation used to delete the oldest file, so a flood of
  rejected requests could push older records out.
- **A broken config file can no longer lift the tool filter or the redaction rules.** A config file
  found in the working directory is ignored when it is invalid, since it may belong to another program.
  One with `[tools]` or `[redaction]` now stops the start instead, as one with `[auth]` already did:
  ignoring it offered every tool again, or masked less. If such a file belongs to another program, set
  `MCP_CONFIG_DISCOVERY=false`.

### Fixed

- **Clients that authenticate with HTTP Basic are served everywhere.** The token endpoint accepted
  `client_id`/`client_secret` in the `Authorization` header only for client credentials, and did
  not announce it at all - clients that follow the announcement strictly could not connect. It is
  now accepted for every kind of token request and announced.
- **Refusals follow the HTTP standard.** When a client's credentials are refused at the token
  address, the answer now always says how a client can authenticate - before, that was missing
  unless the client had used HTTP Basic, which strict clients and proxies can stumble over. A wrong
  password on the login page is now answered as "refused" (HTTP 403) instead of 401; the page looks
  the same. If you watch your access log for failed sign-ins, look for 403 on `/authorize/local`.
- **Clients that listen on the IPv6 loopback address** (`http://[::1]:...`) can sign in; they were
  turned away before.
- **Discovery follows the standard more closely:** the server now describes its `/mcp` endpoint
  exactly under the address clients are told to look at (RFC 9728). Clients that connected before
  keep working.
- **Tools on a single resource work for non-admin users.** In 1.5.0, tools that look at or act on one
  specific resource (info, logs, start/stop, update, ...) could refuse a signed-in Komodo user who is
  not an admin with `requires ..., but you have undefined` - even though Komodo itself would have
  allowed the call. Listing was not affected. Reported in [#217](https://github.com/MP-Tool/komodo-mcp-server/issues/217) and fixed by **htazq** in
  [#226](https://github.com/MP-Tool/komodo-mcp-server/pull/226) - thank you!
- **Permissions granted on one specific resource are honoured.** A user who may, for example, operate
  a single deployment was turned away when the deployment was addressed by its name instead of its
  id. Both now follow what the user is allowed to do in Komodo.
- **A config file of another program in the working directory no longer stops the server** (#191). A
  file found automatically that is invalid for this server is ignored, and the reasons are logged.
- **A start that fails on its settings says why, in a few lines** (#191). Before, the error log of
  your MCP client showed a stack trace or a raw validation dump. Now it lists each setting with its
  problem and what to do, for example
  `MCP_CONFIRM_FALLBACK: Invalid option: expected one of "deny"|"allow"`.
- **Confirmation prompts reach clients without a separate event stream.** Destructive actions ask for
  confirmation, and that question was sent where some clients never listen. It now arrives with the
  tool call, and canceling the call also cancels the question.
- **A session no longer expires while a call is running** or an event stream is open.
- **Settings with fixed values accept any upper or lower case** (#191), in the environment and in the
  config file: `LOG_LEVEL=INFO` and `MCP_CONFIRM_FALLBACK=Allow` work like `info` and `allow`.
- **Tool descriptions pass MCP Inspector's checks.** Some tools described free-form data and values that
  may be empty in a way that MCP Inspector warns about and that some clients (for example ones that
  hand tools on to Gemini) may reject. They now use the form every client understands, and the full
  resource of an `*_info` tool and the Docker data of an `*_inspect` tool are declared as objects.
  The results themselves are unchanged.
- **Running a resource sync is reported as a run.** `komodo_resource_sync_action` with `run` said the
  sync was "deployed" and returned `"action": "deploy"`. It now says `run`, like the other run actions.
- **Refreshing a resource sync works in strict clients.** `komodo_resource_sync_action` with `refresh`
  answered with text only, although the tool promises a structured result, so strict clients refused
  the answer (`Output validation error`). Fixed by **Shyrka973** in [#192](https://github.com/MP-Tool/komodo-mcp-server/pull/192) - thank you!
- **Creating and deleting API keys works when the server connects to Komodo with an API key.**
  `komodo_user_create_api_key` and `komodo_user_delete_api_key` failed in that setup. Fixed by
  **htazq** in [#223](https://github.com/MP-Tool/komodo-mcp-server/pull/223) - thank you!
- **The TOML export is valid TOML when shown inline** (`inline_full`). It was masked twice, and the
  second pass could break escaped characters in quoted values, so the file no longer parsed.
- **The TOML export says whether its secrets are masked.** Its first line always claimed secrets
  were "masked as [[VAR]]" - not the mask actually used, and not true when redaction is switched
  off. It now says "secret values masked", or warns that secret values are in plain text.
- **Log messages about credentials are readable.** Secret redaction took the word "credentials" in
  two log lines for a secret field and masked what followed: the reason when the server's own login
  to Komodo fails, and part of the start-up line about sign-in. Both are readable now; a secret
  inside them is still masked.
- **The Docker examples for Claude Desktop and VS Code in the README work.** They left out
  `MCP_TRANSPORT=stdio`, so the container started its HTTP server and the client got no answers.
  The full guides under `examples/` were already right.
- **The builder list shows every builder on Komodo Core 2.3 and later.** 1.5.0 fixed this for the
  other lists ([#174](https://github.com/MP-Tool/komodo-mcp-server/issues/174)), but
  `komodo_builder_list` still stopped after Core's first page and reported that page as the total.
  Fixed by **ka0n** in [#254](https://github.com/MP-Tool/komodo-mcp-server/pull/254) - thank you!
- **A typo in the tool filter no longer offers every tool.** An allowlist whose categories were all
  unknown (`MCP_TOOLS_ALLOWED_CATEGORIES=stakc`) counted as no limit, so every tool was offered, and a
  misspelled name in `MCP_TOOLS_EXCLUDED_TOOLS` left that tool available. An unknown category or tool
  now stops the start, and the error lists the valid categories. Found by **ka0n** in
  [#251](https://github.com/MP-Tool/komodo-mcp-server/pull/251) - thank you!
- **Settings in a `.env` file take effect.** A `.env` file in the working directory is a documented
  source, but only the framework's own settings were read from it: the Komodo connection, the tool
  filter, confirmations, redaction and resource settings there did nothing, without a word. They now
  follow the documented order, and an empty value counts as not set. A credential in `.env` counts as
  an environment variable and wins over the config file.
- **A Komodo that stops answering no longer holds the server up.** Requests to Komodo Core had no
  time limit and kept running when their call was cancelled: a Komodo that stopped answering held the
  tool call for good, and the server's connection check too, so it never reconnected. Every request now
  ends after `KOMODO_API_TIMEOUT_MS` with a message that names the setting, and cancelling a call ends
  its requests at once. What Komodo already accepted keeps running; the tool's `cancel` action stops
  it there. Found by **ka0n** in [#256](https://github.com/MP-Tool/komodo-mcp-server/pull/256) and
  [#257](https://github.com/MP-Tool/komodo-mcp-server/pull/257) - thank you!
- **A command that hangs no longer blocks `komodo_exec`**
  ([#229](https://github.com/MP-Tool/komodo-mcp-server/issues/229)). Every call ran in the same
  terminal on a server (`mcp`), and in one shared terminal per container: a command that hung - or
  printed nothing - blocked every later call there, and a second session could read the first one's
  output. Each call now runs in a terminal of its own, which is removed afterwards, also after a
  timeout or a cancellation, and a command that prints nothing still ends after five minutes.
  Reported by **DUC750** in #229 and first fixed by **ka0n** in
  [#255](https://github.com/MP-Tool/komodo-mcp-server/pull/255) - thank you!
- **The example configs are safe to copy.** Copied as they were, they changed settings: CORS for
  every origin, a trusted proxy, HSTS off for HTTPS, the transport - as a Docker `env_file`, the
  `.env` example even put the container on `stdio` - and all five Komodo credentials as placeholders,
  so a username and password you filled in lost to the placeholder API key. Every active line now
  shows the default, everything else is commented out, and the defaults they name are the real ones.
- **The configuration reference names the real defaults.** Without a value, `MCP_ALLOWED_HOSTS`
  accepts only the localhost names - not every host -, `MCP_HELMET_HSTS` is on when the server itself
  serves HTTPS, and telemetry exports traces with `otlp` and reports its own problems at `warn`. The
  list of tool categories is complete.
- **Your own Content Security Policy no longer brings a false warning.** With `MCP_HELMET_CSP` set,
  the server warned that the login form could post anywhere. It cannot: a policy of your own changes
  only the directives it names, so `form-action 'self'` stays unless you set form-action yourself.
- **Security log lines name the path a request asked for.** A refused request to `/mcp`, or one for
  another user's session, was recorded with the path `/` in the log and in the audit log.
- **A secret file named in the config file is refused instead of ignored.** `[komodo]` accepted
  `api_key_file`, `api_secret_file`, `jwt_token_file`, `username_file` and `password_file`, but never
  read them, so the server started without that credential. Secret files are read through the
  `KOMODO_*_FILE` environment variables, as documented; such a key in the config file now stops the
  start.

### Dependencies

- `mcp-server-framework` 1.2.0 → 1.3.0, which brings the sign-in changes above and Zod 4. Zod is no
  longer a dependency of its own.
- All other dependencies updated to their latest versions.
- OpenTelemetry 0.222.0, through the framework: with telemetry switched on, the query of a request
  to the server reached the tracing backend as it was, signatures included (GHSA-3v2p-hm54-8qcq).
  Telemetry is off by default.
- `@hono/node-server` 2.1.11 and `hono` 4.13.23 (GHSA-qv5m-9pm6-hqp3, GHSA-jpvv-r467-5p4w).

### Notes

- Sign-ins and sessions live in the server's memory: run one instance per address, not several
  replicas behind a load balancer.

--------------------------------------------------------------
## [1.5.0]

The main themes: **sign in with your own Komodo account**, **secure by default** over the network,
**safer** destructive actions, and a **cleaner, unified configuration**.

> **Upgrade notes**
> - **Login is now required by default** over HTTP/HTTPS - clients must sign in with a Komodo
>   username and password. To keep the old open behavior, set `MCP_AUTH_ENABLED=false` (an open
>   network server then runs **read-only**). Local `stdio` is unaffected.
> - **Some settings from earlier releases were renamed** - update them if you use them:
>   the env vars `API_TIMEOUT_MS` -> `KOMODO_API_TIMEOUT_MS` and `KOMODO_RESOURCE_*` -> `MCP_RESOURCE_*`,
>   and in the **config file** the `[logging].dir` key is now `[logging].log_dir` (the `LOG_DIR`
>   environment variable is unchanged). See the [configuration reference](config/README.md).
> - The `komodo_configure` tool was removed (see Removed).

### Added

- **More tools: Docker introspection, builders, tags, and TOML export.** 19 new tools —
  inspect Docker images/networks/volumes per server (`komodo_docker_*`), manage Builders
  (`komodo_builder_*`, so you can attach one to a build), manage Tags (`komodo_tag_*`), and export your
  resources as sync TOML (`komodo_toml_export_*`). Adapted from **ATreemanDork**'s
  `komodo-mcp-server_extended` fork — thank you! Read tools respect the read-only-when-open rule;
  writes require the appropriate permission and confirm before deleting.
- **Sign in with your own Komodo account.** Over HTTP/HTTPS each person logs in with their own Komodo
  username and password and gets their own session with their own permissions, instead of everyone
  sharing a single connection. (External Google/GitHub/OIDC login is planned, not in this release.)
- **Choose which tools are available.** Limit the tool list to restrict what the assistant can do
  (for example read-only, or no terminal access) and to keep the list small:
  `MCP_TOOLS_ALLOWED_CATEGORIES`, `MCP_TOOLS_EXCLUDED_CATEGORIES`, `MCP_TOOLS_EXCLUDED_TOOLS`. See the
  [configuration reference](config/README.md).
- **Server branding.** MCP clients that support it now show the server's name and the Komodo logo.
- **Public URL setting for reverse-proxy/domain setups.** Set `MCP_BASE_URL` (for example
  `https://mcp.example.com`) so sign-in links and OAuth redirects use the address clients actually
  reach - not the internal bind host/port. That host is also trusted automatically, so you don't have
  to repeat it in the allowed-hosts list.

### Security

- **Authentication is on by default** for HTTP/HTTPS - clients must sign in (see Upgrade notes). To
  run without it, set `MCP_AUTH_ENABLED=false`.
- **An open network server is read-only.** If you turn authentication off on HTTP/HTTPS, anonymous
  callers get read/list tools only - write, delete and terminal tools (including `komodo_exec`) are
  hidden and refused. Local `stdio` stays fully capable. Hardens advisory GHSA-gf32-w3f6-crx6.
- **Secrets are hidden from tool output.** API keys, tokens, secret variables, webhook URLs and
  similar values are automatically removed from results before they reach the assistant or the chat
  transcript - including terminal and log output, and the TOML export. On by default
  (`MCP_SECRET_SCRUB_ENABLED`); best-effort, so don't treat it as your only safeguard. (The
  create-API-key tool still returns its key on purpose.)
- **The TOML export no longer hands out secrets.** `komodo_toml_export_all` and
  `komodo_toml_export_resources` are read tools, so they are available even on an open, read-only
  server - but their output was only being redacted with plain text matching, which missed secret
  variable values, server passkeys and alerter webhook URLs, and which mangled the `is_secret` flag
  so the exported file no longer parsed. Komodo itself only masks variable values, and only for
  non-admins, so nothing else was catching this. The export is now redacted properly and stays valid
  TOML. Because the values are masked, treat the export as something to read and diff rather than to
  re-apply as-is, and the `secrets_masked` field now tells you truthfully whether redaction ran.
- **Destructive actions ask first.** Deletes, `destroy`, prune, terminal commands, and
  procedure/action/sync runs now require your confirmation before running - a single approve click, no
  extra checkbox. On by default; tune with `MCP_CONFIRM_DESTRUCTIVE` and `MCP_CONFIRM_FALLBACK` (clients
  that can't show a prompt may need `MCP_CONFIRM_FALLBACK=allow`). The prompt now waits up to 5 minutes
  for your answer, adjustable with `MCP_CONFIRM_TIMEOUT_MS` (e.g. `30s`, `5m`, `1h`).
- **Per-user permissions are enforced.** A signed-in user can only act on the Komodo resources their
  account allows; anything else fails fast with a clear error instead of a raw Komodo failure. This
  now also covers **creating** resources and **managing variables** - previously those were sent
  straight to Komodo, so you got a bare "forbidden" back instead of a useful message. The checks
  mirror Komodo's own rules and never refuse something Komodo would have allowed.
- **A complete audit trail.** The audit log now records, for each tool call, what was requested, which
  resources were affected, and the outcome - with a shared request id linking an action to its
  permission and confirmation entries. Secrets are stripped first. Tune how much request/result detail
  is kept with `LOG_AUDIT_TOOL_IO` (`off` / `summary` / `full`; default `summary`).

### Changed

- **Read tools return a useful summary by default.** Large results (inspect, logs, full resources) are
  offloaded to a session resource and the tool returns a concise summary of the key facts - for example
  a container inspect now shows its state and image, not just its name. Pass `inline_full: true` to get
  the entire result inline instead. This now works over **local `stdio` too** - previously the full
  payload was still dumped inline there, which is exactly where most clients (Claude Desktop, Cursor)
  connect. A container inspect went from ~9,700 characters of chat context down to ~160 plus a link
  the client fetches only if it needs the detail.
- **You only see the tools you may actually use.** When signed in, the tool list is now filtered by your
  own Komodo permissions - a read-only account no longer sees the write, delete and terminal tools it
  would only ever get refused on. Fewer irrelevant tools also means a smaller, cheaper prompt for the
  assistant. Local `stdio` is unchanged (one local user, full list), and an open server without
  authentication keeps showing exactly the read-only set it already did.
- **Unified configuration.** Every setting now works both as an environment variable and in the
  config file (TOML/YAML/JSON), with consistent naming - `KOMODO_*` for the Komodo connection, `MCP_*`
  for the server's own behavior. Time settings accept plain-language durations (`30s`, `5m`, `1h`) as
  well as milliseconds. Some keys were renamed (see Upgrade notes). The example configs and the
  [configuration reference](config/README.md) document the full, current set of settings.
- **The generic redaction settings now work too.** The underlying server framework has its own
  `MCP_SCRUB_ENABLED`, `MCP_SCRUB_ADDITIONAL_KEYS` and `MCP_SCRUB_ALLOW_KEYS`, which previously had no
  effect here. They now act as the base layer, and Komodo's `MCP_SECRET_SCRUB_*` settings extend it -
  extra key names from both are combined, and if you set the Komodo switch it wins. Setting nothing
  keeps redaction on, as before.

### Fixed

- **Better compatibility with MCP clients** during connection setup: the server now negotiates the
  MCP protocol version the way the spec intends, so newer clients (e.g. MCP Inspector v2) connect
  cleanly instead of failing the handshake.
- **Lists no longer cut off at the first page** on Komodo Core 2.3+
  ([#174](https://github.com/MP-Tool/komodo-mcp-server/issues/174)): list tools now fetch the complete
  set instead of silently returning only the first ~50 items. Also updated for Core 2.3's renamed
  container APIs while staying compatible with Core 2.0-2.3+.
- **Paging through the update history no longer skips entries.** `komodo_update_list` handed out your
  requested page size but then jumped a whole Komodo page forward, so most of every page was
  unreachable - asking for 25 at a time silently skipped 75 of every 100 entries. Paging now walks the
  history completely and in order. Its default page size is also 25 now, matching every other list
  tool. Cursors from an older version keep working.
- **Clear "please upgrade" message** when a tool needs a newer Komodo core, instead of a cryptic error
  (generalizes [#151](https://github.com/MP-Tool/komodo-mcp-server/pull/151), thanks @jjsmackay).
  Terminal exec and Docker Swarm tools require Core 2.0+.
- **`komodo_exec` returns the real output** on containers, deployments and stack services - it
  previously returned the echoed command with no exit code
  ([#159](https://github.com/MP-Tool/komodo-mcp-server/pull/159), thanks @jjsmackay).
- **Listing and update tools handle "not set yet" values**
  ([#158](https://github.com/MP-Tool/komodo-mcp-server/pull/158), thanks @sai-roda): actions and
  procedures that never ran, in-progress updates, and swarm service replicas no longer cause an error,
  and update pagination no longer loops on the last page.

### Removed

- **`komodo_configure` tool.** The Komodo connection is now set only at startup (config file or
  `KOMODO_*` env vars) or via per-user login - it can no longer be changed from a chat tool. Use
  `komodo_health_check` to check the connection status.

## [1.4.1] - Fixes tools and update dependencies

### Fixed

- **`komodo_exec` — `target: "server"` failed with HTTP 500 on Komodo Core v2** ([#135](https://github.com/MP-Tool/komodo-mcp-server/issues/135)): Running a command on a server target always returned an error. The terminal session was not being initialised before the command was sent, which Komodo v2 requires. The `shell` parameter (default `sh`) now also applies to `target: "server"`, consistent with the other targets.
- **`komodo_exec` — exit code was always missing or showed `%d` instead of a number** ([#135](https://github.com/MP-Tool/komodo-mcp-server/issues/135)): The exit code reported by Komodo was not being recognised correctly, so `exit_code` was always `null` for server targets and sometimes showed the raw placeholder `%d` for container/deployment/stack targets. Both cases are now handled and invalid values are returned as `null`.
- **`komodo_exec` — `target: "server"` returned garbled output instead of the command result** ([#135](https://github.com/MP-Tool/komodo-mcp-server/issues/135)): Instead of showing the actual command output, the response contained internal protocol markers from Komodo. Caused by a known issue in Komodo Periphery where the terminal echoes the command scaffold back into the output stream before the real output arrives. Fixed client-side; a separate bug report has been filed with the Komodo project.
- **`komodo_user_delete_api_key` — deleting by key name returned HTTP 404**: The tool expected the raw `K_...` key string, but a name like `"test"` was a natural and expected input. When the name was passed, Komodo returned 404 because it could not find a key matching that identifier. The tool now accepts either the key name or the full `K_...` string. If a name is provided, it is resolved to the key string via `ListApiKeys` before deletion. If multiple keys share the same name, the tool asks for the full key string to avoid ambiguity.

### Dependencies
- Bumped: mcp-server-framework from 1.1.0 to 1.1.2, qs from 6.15.1 to 6.15.2, typescript-eslint from 8.59.3 to 8.59.4, @grpc/grpc-js from 1.14.3 to 1.14.4, hono from 4.12.18 to 4.12.26 and all other dependencies to their latest versions for security and stability

---

## [1.4.0] - Full Komodo Coverage & Context Efficiency

A major release focused on **breadth, clarity and context efficiency**. The tool surface grew from 51 to **70 tools across 16 categories** and now covers every Komodo resource type — Builds, Repos, Procedures, Actions, Alerters, Docker Swarms, Variables, Resource Syncs and the Update audit log — while large payloads no longer flood your AI assistant's context window.

### Highlights

- 🧰 **Full Komodo coverage** — Manage every Komodo resource from your AI assistant: containers, servers, stacks, deployments, builds, repos, procedures, actions, alerters, Docker Swarms (Komodo v2), variables, resource syncs and the audit log.
- 🪶 **Smaller context, faster answers** — Big responses (`inspect`, `info`, `logs`, `search_logs`) are no longer dumped into the chat. They live as session-scoped resources your client fetches on demand. Pass `inline_full: true` to opt out.
- 📑 **Cursor pagination on every list** — Stop pulling thousands of containers, deployments or update entries into a single response. Default page size is 50 (1–100), and a `next_cursor` lets your assistant page through results without overwhelming the LLM.
- 📊 **Typed responses for both humans and LLMs** — Every read tool now returns rich Markdown (state badges, formatted logs, exec output) for the user *and* a typed `structuredContent` payload for the LLM. Modern clients render both; legacy clients see clean Markdown.
- 🪝 **Consistent tool names** — All tools follow `komodo_<domain>_<action>` (e.g. `komodo_container_list`, `komodo_server_info`). Easier to remember, easier to teach your AI assistant.
- 📂 **Categories & RBAC scopes** — Every tool carries a `_meta.category` (16 categories) and `requiredScopes` (`komodo:read` / `komodo:operate` / `komodo:admin`), so MCP gateways and clients can filter or gate tools cleanly.

### Added

#### New resource domains

- **Builds (6 tools)** — List, inspect, run, cancel, fetch logs and create/update/delete Komodo Builds. The `run` tool reports live progress while the build executes.
- **Repos (5 tools)** — List, inspect and create/update/delete Komodo Repos plus a single `komodo_repo_action` covering `clone` / `pull` / `build` / `cancel_build`.
- **Procedures (5 tools)** — Run and manage multi-stage Komodo Procedures, with live per-stage progress reporting while a procedure executes.
- **Actions (5 tools)** — Run, cancel and manage Komodo Actions (KomodoTS scripts). Live progress for `run`.
- **Alerters (4 tools)** — List, inspect and create/update/delete Komodo Alerter sinks (Slack, Discord, Pushover, Custom HTTP …).
- **Docker Swarm (7 tools, Komodo v2)** — Manage Swarm clusters end-to-end: list/info, list nodes, list services, create/update/delete, plus a single `komodo_swarm_action` covering node updates and removal of nodes / services / stacks.
- **Variables (4 tools)** — Manage Komodo Variables and Secrets. `apply` handles both create and update of value, description and the `is_secret` flag.
- **Resource Syncs (5 tools)** — Manage Komodo's GitOps-style ResourceSyncs: list/info, run, refresh and create/update/delete.
- **Update audit log (2 tools, read-only)** — Query the global Komodo Update log with server-side filtering by `operation`, `target_type` and `target_id`, paginated through the standard cursor envelope.

#### Smarter, leaner responses

- **Ephemeral resource links** — `komodo_container_inspect`, `komodo_container_logs`, `komodo_container_search_logs`, `komodo_server_info`, `komodo_deployment_info`, `komodo_stack_info` and most `info` tools now register their full payload as a session-scoped `ephemeral://…` resource. The text response shrinks to a one-line pointer; the assistant can fetch the full payload on demand via `resources/read`. Pass `inline_full: true` to keep the legacy inline behavior. Stateless clients automatically fall back to inlining — nothing breaks.
- **Cursor-based pagination** on every list tool (`{ cursor?, page_size? }`, 1–100, default 50) with a `page: { next_cursor?, total }` envelope. The Markdown renderer appends a clear footer when more results exist.
- **Typed `structuredContent` on every read and state-change tool** — Per the MCP 2025-06-18 "Structured Content" recommendation, modern clients receive a validated typed payload alongside the human-readable Markdown. This includes 11 read tools, every `*_action`, every `*_apply`, every `*_delete`, plus `komodo_exec`, `komodo_health_check`, `komodo_configure`, `komodo_user_list_api_keys`, `komodo_user_create_api_key` and `komodo_user_delete_api_key`.
- **Rich Markdown formatting** — Bullet lists with state badges (`✅ Running`, `🟡 Paused`, `❌ Exited`), embedded JSON for inspect/info, fenced code blocks for logs and exec output, and multi-line action results showing `Status`, `Update ID`, `Version` plus the most relevant log excerpts (last two stages on success, all failed/stderr stages on failure).

#### Operability

- **`_meta.category` on every tool** — One of 16 categories. MCP clients and gateways can filter or group tools by category.
- **`requiredScopes` on every tool** — Three-tier RBAC (`komodo:read` / `komodo:operate` / `komodo:admin`). Currently passive (Komodo has no OIDC yet); the framework's scope filter will activate automatically once tokens carry scopes.
- **New environment variables** for the resource-link cache: `KOMODO_RESOURCE_TTL_INFO` (default `15m`), `KOMODO_RESOURCE_TTL_LOGS` (default `2m`) and `KOMODO_RESOURCE_MAX_ENTRIES` (default `1000`). Logs use a shorter TTL because of their volatility.

### Changed (Breaking)

- **Tool naming** — All tools were renamed to `komodo_<domain>_<action>`. Examples: `komodo_list_containers` → `komodo_container_list`, `komodo_get_server_info` → `komodo_server_info`, `komodo_create_api_key` → `komodo_user_create_api_key`. See **Migration** below.
- **Lifecycle consolidation** — Per-verb container/stack/deployment/repo lifecycle tools were collapsed into a single `*_action` tool per domain with an `action` discriminator. `komodo_container_action` covers `start` / `stop` / `restart` / `pause` / `unpause`; `komodo_stack_action` and `komodo_deployment_action` cover `deploy` / `pull` / `start` / `restart` / `pause` / `unpause` / `stop` / `destroy`; `komodo_repo_action` covers `clone` / `pull` / `build` / `cancel_build`.
- **CRUD consolidation (`*_apply`)** — `komodo_<domain>_create` and `komodo_<domain>_update` were merged into `komodo_<domain>_apply` with `{ action: "create" | "update" }` for `server`, `stack`, `deployment`, `build`, `repo`, `procedure`, `swarm` and the new domains (Action, Alerter, ResourceSync, Variable). 14 tools became 7.
- **Build run/cancel consolidation** — `komodo_build_run` and `komodo_build_cancel` merged into `komodo_build_action`.
- **Procedure run consolidation** — `komodo_procedure_run` renamed to `komodo_procedure_action` for naming consistency.
- **Terminal consolidation** — `komodo_server_exec`, `komodo_container_exec`, `komodo_deployment_exec` and `komodo_stack_service_exec` merged into a single `komodo_exec` tool with a `target` discriminator (`server` / `container` / `deployment` / `stack_service`).
- **Prune relocation** — The standalone `komodo_prune` tool is gone. Pruning is now part of `komodo_server_action`, alongside the new batch container ops (`start_all_containers`, `restart_all_containers`, `pause_all_containers`, `unpause_all_containers`, `stop_all_containers`), the full prune family (`prune_containers` / `prune_images` / `prune_volumes` / `prune_networks` / `prune_system` / `prune_docker_builders` / `prune_buildx`) and named-resource deletion (`delete_network` / `delete_image` / `delete_volume`). All require `komodo:admin`.

### Fixed

- **`komodo_exec` no longer leaves an orphan rejected promise on auth failure ([#124](https://github.com/MP-Tool/komodo-mcp-server/pull/124))** — When an API key lacked the `Terminal` permission, the exec helper produced a second, unhandled rejection alongside the real error. Cleanup now runs through a single `.finally()` chain so the side-channel rejection no longer exists. Thanks to @puigru for the report and original patch.
- **`KomodoClient.login()` timer leak ([#125](https://github.com/MP-Tool/komodo-mcp-server/issues/125))** — The login timeout's `setTimeout` was never cleared after the race resolved, keeping the process alive for up to `API_TIMEOUT_MS` longer than necessary and risking an unhandled rejection on a late timer fire. The timer is now cleared in `finally` on both the success and error paths.

### Removed

- **Builder tools (4 tools)** — `komodo_builder_list`, `komodo_builder_info`, `komodo_builder_apply` and `komodo_builder_delete` were removed. In Komodo v2, Builders are conceptually Komodo Servers/Nodes — the dedicated tools added duplicate surface without operational value. Use `komodo_server_*` instead.

### Dependencies

- Bumped `mcp-server-framework` from `^1.0.5` to `^1.1.0` for the new `structured()` response helper, typed `output` schemas on `defineTool()`, the dynamic resource registry powering `ephemeral://…` links, and per-call resource read context.

### Migration

The renames and consolidations are breaking. Update any client prompts, scripts or AI assistant instructions that hard-code old tool names.

- **Renames** — Replace `komodo_list_*` / `komodo_get_*` / `komodo_*_container` calls with the new `komodo_<domain>_<action>` names. Examples: `komodo_list_containers` → `komodo_container_list`, `komodo_get_server_info` → `komodo_server_info`, `komodo_create_api_key` → `komodo_user_create_api_key`.
- **Lifecycle (`*_action`)** — Replace per-verb container/stack/deployment/repo tools with the consolidated `*_action` tool. Example: `komodo_repo_clone` → `komodo_repo_action` with `{ action: "clone", repo: "<id-or-name>" }`.
- **CRUD (`*_apply`)** — Replace `*_create` / `*_update` with `*_apply`:
  - Create: `{ action: "create", name: "<name>", config: { … } }`
  - Update: `{ action: "update", <domain>: "<id-or-name>", config: { … } }` (e.g. `server: "prod-1"`, `stack: "my-stack"`)
- **Builds** — `komodo_build_run` and `komodo_build_cancel` → `komodo_build_action` with `{ action: "run" | "cancel", build: "<id-or-name>" }`.
- **Terminal** — `komodo_server_exec` / `komodo_container_exec` / `komodo_deployment_exec` / `komodo_stack_service_exec` → `komodo_exec` with `{ target: "server" | "container" | "deployment" | "stack_service", … }`.
- **Prune** — `komodo_prune` → `komodo_server_action` with `{ action: "prune_containers" | "prune_images" | … }`.
- **Builders** — Tools removed. Use `komodo_server_list` / `komodo_server_info` / `komodo_server_apply` for the underlying Komodo Server resource.

--------------------------------------------------------------

## [1.3.2] - Quality & Maintenance

### Dependencies

- Updated `komodo_client` to 2.1.1 with latest API improvements
- Updated all other dependencies to their latest versions for security and stability

--------------------------------------------------------------

## [1.3.1] - Improved Progress Reporting & Connection Stability

### Improved

- **Real-time operation stages**: Deploy, start, stop and other long-running operations now show exactly what Komodo is doing (e.g. "Pulling Image", "Starting Container") instead of a generic timer — you always know what's happening
- **Better progress bars in terminal tools**: Remote command execution now shows proper progress indicators compatible with all MCP clients
- **Live log streaming to AI client**: During tool execution, server logs are automatically forwarded to the AI assistant — the AI sees what's going on behind the scenes for better troubleshooting
- **SSE streaming enabled by default**: Progress updates, log messages, and operation status are now reliably delivered during tool execution (previously could be silently dropped in JSON response mode)
- **Stable connections behind proxies**: Long-running connections are kept alive with periodic heartbeats — no more random disconnects when using reverse proxies, load balancers, or cloud deployments

### Fixed

- **Docker startup with missing config file**: The server no longer crashes if `MCP_CONFIG_FILE_PATH` points to a file that doesn't exist yet (e.g. Docker volume not mounted). It now starts gracefully with a warning and uses environment variables only
- **Noisy AI client notifications**: Removed unnecessary debug-level notifications that were being forwarded to the AI client, reducing clutter in the conversation

### Security

- Hardened CI/CD pipeline against supply-chain attacks (pinned dependencies, reproducible builds)
- Added automated code scanning for common security patterns (OWASP)
- Improved rate limiting, clickjacking protection, and regex safety in the underlying framework

### Dependencies

- Updated `mcp-server-framework` to v1.0.5

--------------------------------------------------------------

## [1.3.0]

### Added

- **Live progress reporting**: Long-running operations (deploy, start, stop, restart, etc.) now report progress updates to the AI client in real time — no more silent waiting
- **Cancellation support**: All lifecycle operations can be cancelled mid-flight — the AI client can abort running deployments, stack operations, or container actions at any time
- **Richer operation results**: Completed operations now include success/failure status, version info, and relevant log output directly in the response — faster diagnosis without separate log queries
- **Stack file dependencies**: Full support for Komodo v2 stack file dependencies with service mappings and cross-stack requires
- **Environment file tracking**: Stack environment files now support the `track` flag for change detection
- **Compose wrapper includes**: New `compose_cmd_wrapper_include` field for selective compose command wrapping

- **Remote command execution**: Run shell commands directly on servers, inside containers, deployments, and stack services — diagnose issues, run maintenance tasks, or check application state without leaving the AI conversation
- **Live output with progress**: Terminal output streams back in real time with progress updates — long-running commands show what's happening instead of going silent
- **API key management**: List, create, and delete API keys for the currently authenticated user — manage access credentials directly through the AI assistant

- **Three authentication methods**: Support for API Key, JWT Token, and Username/Password authentication — choose the method that fits your setup
- **JWT Token support**: Use pre-existing JWT tokens from browser-based logins (OIDC, GitHub, Google OAuth) to authenticate without storing credentials
- **Automatic connection on startup**: When credentials are configured via environment variables or config file, the server connects to Komodo automatically at launch — no manual `komodo_configure` call needed
- **Connection monitoring with auto-reconnect**: Periodic health checks detect connection loss and automatically re-establish the connection with exponential backoff
- **Login method discovery**: The `komodo_configure` tool queries available login methods (local, GitHub, Google, OIDC) from the Komodo server and displays them for informational purposes
- **Auth rejection detection**: Authentication failures (invalid credentials, expired tokens, unknown users) are clearly distinguished from network errors and reported with actionable messages
- **Error extraction utilities**: Komodo API errors are parsed and formatted into human-readable messages with proper error classification

- **Complete configuration reference**: New `config/` directory with a central reference guide and ready-to-use example configs (TOML, YAML, .env) — every setting documented in one place so you can get started without guessing environment variable names
- **Copy-and-customize config templates**: Just copy `example.config.toml` (or YAML/.env) into your project, adjust the values, and you're done — no more searching through docs for the right variable names
- **Streamlined Docker deployment**: New `docker/` directory with a step-by-step guide, ready-to-use `compose.yaml`, and preconfigured `.env` template — get a production-ready container running in minutes with just `docker compose up -d`
- **Node.js / npx setup guide**: New `examples/node/` guide for running the server natively without Docker — covers npx, global install, and platform-specific instructions for Linux, macOS, and Windows
- **Improved client integration guides**: Overhauled setup guides for Claude Desktop and VS Code / GitHub Copilot with clearer steps and updated example configs
- **Refreshed README**: Cleaner feature overview, streamlined quick start, and better navigation to all documentation and integration guides

- **Modernized DevContainer**: Faster container startup with lighter `postCreateCommand`, correct port forwarding (8000), Prettier and TypeScript SDK preconfigured — just open in VS Code and start coding
- **Improved MCP Registry metadata**: Richer server.json with repository verification, Docker runtime hints, and input placeholders — MCP clients can display better setup guidance and verify package integrity

### Changed

- **komodo_client v2.0.0 Auth API**: Migrated authentication calls to namespaced API (`auth.login()`, `auth.manage()`) — supports `JwtOrTwoFactor` discriminated union response with explicit 2FA rejection
- **Login options**: `getLoginOptions()` now includes `registration_disabled` field from Komodo v2
- **Connection architecture**: Unified connection management — a single `KomodoConnection` class handles client lifecycle, authentication, health monitoring, and reconnect logic
- **Configure tool**: Richer feedback on connection status including Komodo version, health check results, and available login methods
- **Health check tool**: Reports detailed connection state including server version, MCP server version, and clear status indicators
- **Credential configuration**: Support for Docker secrets (`*_FILE` env vars), config file (`[komodo]` section), and direct environment variables with clear priority chain
- **Environment variable naming**: `KOMODO_JWT_TOKEN` (was `KOMODO_JWT_SECRET`) — clearly identifies the value as a token, not a signing key
- **Validation error handling**: Invalid tool inputs (e.g. multiple auth methods) return clean MCP error responses with server-side warning logs instead of unhandled exceptions

### Fixed

- **localStorage crash on startup**: Added temporary polyfill for `localStorage` in Node.js — `mogh_auth_client` (transitive dependency of `komodo_client` v2) calls `localStorage.getItem()` at module load, which crashes in Node.js 22+ where `localStorage` exists but has no methods without `--localstorage-file`

### Removed

- Framework's `ConnectionStateManager` dependency — connection management is now fully self-contained

### Dependencies

- Updated `komodo_client` to v2.0.0
- Updated `mcp-server-framework` to v1.0.3

--------------------------------------------------------------

## [1.2.2] - Docker Security & Build Optimization

### 🔐 Security

- **Hardened Runtime User**: Use built-in `node` user (UID 1000) with `/sbin/nologin` shell
  - No interactive login possible for the service account
  - Replaces custom `komodo` user for better security alignment with base image
- **Immutable Build Artifacts**: Build files owned by `root:root`, runtime user cannot modify them
  - `node_modules/` and `build/` are read-only for the application
- **Tini Init System**: Added [tini](https://github.com/krallin/tini) as PID 1 for proper signal handling
  - Ensures graceful shutdown on SIGTERM
  - Prevents zombie processes
- **Signed Git Tags**: Release tags are now cryptographically signed via GitHub API
  - Annotated tags with release notes for better traceability

### ✨ New Features

- **ARM/v6 Support**: Added 32-bit ARMv6 architecture (Raspberry Pi Zero/1)
  - Docker images now available for: `linux/amd64`, `linux/arm64`, `linux/arm/v7`, `linux/arm/v6`

### 📦 Improvements

- **Healthcheck: curl → wget**: Replaced `curl` with `wget --spider` for healthchecks
  - `wget` is included in Alpine (BusyBox) - no additional package installation needed
  - `--spider` performs HEAD request only (more efficient)
- **Optimized Docker Build**: Reduced unnecessary steps and improved layer caching
  - Copy only `src/` and `tsconfig*.json` instead of entire context
  - Removed `curl` dependency from production stage
  - Combined multiple `LABEL` statements into one
- **Build Metadata**: Embedded VERSION, BUILD_DATE, and COMMIT_SHA into container
  - Files available at `/app/build/VERSION`, `/app/build/BUILD_DATE`, `/app/build/COMMIT_SHA`
  - OCI labels include version, created date, and revision
- **GHCR Metadata Fix**: Added `DOCKER_METADATA_ANNOTATIONS_LEVELS: manifest,index` to CI
  - Fixes missing description in GitHub Container Registry for multi-arch images
- **Release Workflow Cleanup**: Removed separate attestation images from GHCR
  - Provenance and SBOM are now embedded directly in image manifest
  - Cleaner registry without `sha-*` tagged attestation artifacts

### 🐛 Bug Fixes

- **CI Annotations**: Multi-arch images now correctly display metadata in GHCR package page
- **OpenSSF Signed-Releases**: Export SLSA attestations as GitHub Release assets
  - Enables OpenSSF Scorecard to verify signed releases
  - Attestations available as `attestations.intoto.jsonl` in each release

### ⬆️ Dependencies

- `@modelcontextprotocol/sdk`: 1.25.2 → 1.26.0
- `@opentelemetry/auto-instrumentations-node`: 0.68.0 → 0.69.0
- `@opentelemetry/exporter-trace-otlp-http`: 0.210.0 → 0.211.0
- `@opentelemetry/sdk-node`: 0.210.0 → 0.211.0
- `hono`: 4.11.4 → 4.11.7

--------------------------------------------------------------
## [1.2.1] - Minojr Bug Fixes

### 🐛 Bug Fixes

- **Docker ARM64 Build**: Fixed QEMU emulation failure during ARM64 cross-compilation
  - Moved `npm prune --omit=dev` to builder stage to avoid running npm in production stage under QEMU
  - Production stage now copies pre-pruned `node_modules` from builder instead of running `npm ci`
  - Resolves "Illegal instruction (core dumped)" error on ARM64 builds

- **Version Resolution in Docker**: Fixed server failing to start with "Server version is required" error
  - Version is now baked into `build/VERSION` during Docker build from `package.json`
  - Single Source of Truth: `package.json` → immutable once image is built
  - Fallback chain: `build/VERSION` → `npm_package_version` → `package.json`

### ✨ New Features

- **ARM/v7 Support**: Added 32-bit ARM architecture support (Raspberry Pi 3, older ARM devices)
- Docker images now available for: `linux/amd64`, `linux/arm64`, `linux/arm/v7`

### 📦 Improvements

- **Dockerfile Optimization**: Improved multi-stage build with better documentation and layer caching
- **Build Performance**: Production stage no longer runs npm operations, reducing build time and complexity
- **Removed VERSION Build-Arg**: Version is now extracted from `package.json` during build, not passed as argument

--------------------------------------------------------------

## [1.2.0] - Major Architecture Overhaul

This release introduces a complete internal restructuring of the codebase for better maintainability, 
performance, and extensibility. The external API remains backwards compatible.

### ✨ Highlights

- **Clean Architecture**: Complete separation of framework (`server/`) and application (`app/`) layers
- **New Server Builder Pattern**: Declarative, fluent API for MCP server construction
- **OpenTelemetry Support**: Optional distributed tracing and metrics collection
- **Dynamic Tool Availability**: Tools are now enabled/disabled based on Komodo connection status
- **Improved Container Health Checks**: Smart readiness probes for better orchestration
- **Legacy SSE Support**: Optional backwards compatibility for older MCP clients

### 🔐 Security
- **Docker Image Signing**: All images are now signed using Sigstore/Cosign keyless signing
- **Build Attestation**: SLSA provenance is attached to all Docker images
- **SBOM Generation**: Software Bill of Materials included with every release
- **CORS Protection**: Wildcard origins blocked in production mode
- **Rate Limiting**: Configurable request limits (default: 1000/15min)
- **Session Limits**: Prevent memory exhaustion attacks

### 🚀 New Features

#### MCP Registry & npm Publishing
- **MCP Registry Publishing**: New workflow to publish to the official MCP Registry (`io.github.mp-tool/komodo-mcp-server`)
- **server.json**: Added MCP Registry metadata file for discoverability
- **npm Publishing**: New workflow for npm registry releases
- **Production Build**: Optimized builds without source maps for npm releases

#### Server Builder Pattern
Build MCP servers with a clean, declarative API:
```typescript
const server = new McpServerBuilder<KomodoClient>()
  .withOptions(serverOptions)
  .withToolProvider(toolAdapter)
  .build();
```

#### Dynamic Tool Availability
- Tools requiring Komodo connection are disabled until connected
- `komodo_configure` is always available
- MCP clients automatically receive updated tool lists

#### OpenTelemetry Observability
- Enable with `OTEL_ENABLED=true`
- Automatic tracing for all API calls and tool executions
- Metrics collection for request counts, durations, and errors
- Compatible with Jaeger, Zipkin, and Datadog (not Tested)

#### Improved Health & Readiness Probes
- `/health` - Liveness probe (always 200 if server is running)
- `/ready` - Smart readiness with accurate status codes:
  - `200` - Ready to accept traffic
  - `503` - Komodo configured but not connected
  - `429` - Session limits reached

#### Legacy SSE Transport
- Enable with `MCP_LEGACY_SSE_ENABLED=true`
- Supports older MCP clients using protocol 2024-11-05
- Both modern Streamable HTTP and legacy SSE can run simultaneously

### 🔧 Improvements

#### CI/CD Pipeline
- **Release Workflow**: Enhanced with image signing, build attestation, and improved release notes
- **Pre-release Support**: Versions with hyphen (e.g., `1.2.0-beta.1`) are now marked as pre-releases
- **Job Timeouts**: All CI jobs now have explicit timeouts for reliability
- **Dependabot**: Automated dependency updates for npm, GitHub Actions, and Docker
- **OSV Scanner**: New vulnerability scanning workflow for known CVEs

#### Performance
- **Faster Logging**: Pre-compiled regex patterns (~50-80% faster under load)
- **Cached Tool Registry**: Eliminates repeated array allocations
- **Efficient History Tracking**: O(1) circular buffer for connection state

#### Developer Experience
- **Structured Logging**: ECS-compatible JSON format for log aggregation
- **Request Cancellation**: Full AbortSignal support through all layers
- **Better Error Messages**: User-friendly recovery hints in error responses

### 📦 Configuration

New environment variables:

| Variable | Description | Default |
|----------|-------------|---------|
| `OTEL_ENABLED` | Enable OpenTelemetry tracing | `false` |
| `MCP_LEGACY_SSE_ENABLED` | Enable legacy SSE transport | `false` |
| `SESSION_MAX_COUNT` | Max Streamable HTTP sessions | `100` |
| `LEGACY_SSE_MAX_SESSIONS` | Max legacy SSE sessions | `50` |

### 🔄 Migration Notes

This release is **backwards compatible**. No changes required for existing deployments.

Internal changes (for contributors):
- Source code reorganized: `src/app/` for Komodo-specific code, `src/server/` for reusable framework
- API client moved from `src/api/` to `src/app/api/`
- Configuration split into `src/app/config/` and `src/server/config/`
- Error system moved to `src/server/errors/`

--------------------------------------------------------------

## [1.1.0] - Feature Parity Release

### 🚀 New Tools
- **Container Logs**: `komodo_get_container_logs`, `komodo_search_logs`
- **Deployment Lifecycle**: pull, start, stop, restart, pause, unpause, destroy
- **Stack Lifecycle**: pull, start, stop, restart, pause, unpause, destroy

### 🔧 Improvements
- Modernized transport layer using native MCP SDK
- Improved type safety across all 44 tools
- Better AI-agent-friendly tool descriptions
- Centralized schema system for consistent validation

--------------------------------------------------------------

## [1.0.7] - Security & Auth

### 🔒 Security
- Added `helmet` middleware for HTTP security headers
- API Key authentication support (`KOMODO_API_KEY`, `KOMODO_API_SECRET`)

### 📖 Documentation
- Comprehensive JSDoc documentation for all public APIs

--------------------------------------------------------------

## [1.0.6] - Advanced Logging

### 📝 Logging System
- Structured logging with configurable levels
- Automatic sensitive data redaction
- JWT and Bearer token scrubbing
- Log injection prevention (CWE-117)
- File logging support (`LOG_DIR`)
- JSON format support (`LOG_FORMAT=json`)

--------------------------------------------------------------

## [1.0.5] - Security Hardening

### 🔒 Security
- CodeQL and OpenSSF Scorecard workflows
- Automated dependency review
- DNS rebinding protection
- Rate limiting for MCP endpoints
- Protocol version validation

### 🔄 Transport
- Migrated to Streamable HTTP Transport (MCP Spec 2025-06-18)
- Active heartbeat mechanism
- Session resilience with fault tolerance

--------------------------------------------------------------

## [1.0.4] - Architecture Refactoring

### 🏗️ Architecture
- Refactored from monolithic to modular design
- Updated to latest `@modelcontextprotocol/sdk`
- Added Zod schemas for input validation
- Dynamic tool registry system

--------------------------------------------------------------

## [1.0.0] - Initial Release

First public release of Komodo MCP Server.

### Features
- Docker container management (start, stop, restart, pause, unpause)
- Server management and monitoring
- Stack management for Docker Compose
- Deployment management
- Dual transport support (Stdio and HTTP)
