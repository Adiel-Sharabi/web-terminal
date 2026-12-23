# Moving the Duet bridge

The Duet bridge is one Claude Code session through which the owner's Duet app reaches web-terminal (README, "Duet
bridge"; [MCP.md](MCP.md)). It runs on ONE machine of the cluster at a time. Move it when that machine is going to be
off, reinstalled or busy for a while, or when another one is the better host.

## The command

```
node scripts/duet-bridge.js move --to <machine>
```

Run it from a checkout on a machine that has a bridge folder (`~/.wt-bridge/bridge.json`). `<machine>` is the server's
cluster name. It checks the target first, stops the bridge on the old machine, starts it on the target and confirms the
old one is gone. If the check fails, nothing is stopped. A restart hold on the target fails the check (a server under a
hold refuses new sessions); `start` and `restart` refuse under one too, before they stop anything. Measured once, to a prepared second machine and back: about 10
seconds each way.

- `--host <machine>` names the bridge to move when more than one is listed.
- `--remote-repo <path>` is for a checkout at a different path on the other machine.
- Another machine is driven through its server's `/api/exec`, so remote exec has to be on there.

## What the owner sees

- **A new thread in Duet.** `move` says so every time, also on the way back.
- The login and the conversation never leave the machine they were made on. The new host's bridge knows nothing of what
  was said on the old one.
- A machine that hosted the bridge before resumes the conversation it saved, so moving back picks that one up.

## What a new host needs first

Do all of this before the move; only the move itself is quick.

1. A current web-terminal checkout and server (1.187.0 or later, the entry servers too), Windows, and `claude.exe` from
   the native installer. The checkout's path must not contain the word `claude`. If `bridge.json` has a `hosts` list,
   the machine's name must be on it.
2. `node scripts/duet-bridge.js install --from <machine>`, naming a machine that has a bridge. It makes the folder and
   writes `bridge.json` with that machine's settings (title, model, entry servers, authority, hosts, ntfy, ado). No token
   and no login is copied. The `ado` command line is copied only when every part of it is recognised (a program or script
   path, a package name, a plain word, the usual options), so that a credential written into it stays behind; `install` says
   when it did. The
   program `ado.command` names, and the credential that program reads, must be on this machine. For the first bridge of a
   cluster use `install --server Name=https://host.example` instead (one `--server` per entry server, up to two, in the
   SAME command: once `bridge.json` exists, `--server` and `--from` are ignored).
3. **A token from each entry server.** The `install` of step 2 sets each missing one up by itself: it makes the token on the
   new host and sends the entry server only its SHA-256, so nothing secret travels. The entry server needs a cluster link from
   the new host, remote exec on, and a current web-terminal checkout (pull it first; `--remote-repo <path>` if it is elsewhere
   there). If it says a token is not confirmed, run `install` again. Where it cannot do it, it prints the command to run by hand:
   for another machine that writes the token to a temporary file there; copy that file over a private channel to
   `~/.wt-bridge/tokens/<Name>.token` on the new host and delete the temporary one. Copy it into the folder rather than moving
   it there, so that it takes the folder's permissions.
4. `node scripts/duet-bridge.js login`, in a terminal on the new host: the owner signs in, answers yes to the
   folder-trust question and leaves with `/exit`.
5. `node scripts/duet-bridge.js check` on the new host lists what is still missing, a restart hold on it included. The
   bridge that is running now shows up as a problem; that one is expected, `move` leaves it out.

**The keeper:** when the new host has none running, `move` installs it there (`keeper-install`), and says so if that
failed: without one nothing restarts a bridge whose claude ended. The old host's keeper stays installed and does nothing
while the bridge is stopped there.

## When it does not come back

Start with `node scripts/duet-bridge.js status`: it says where a bridge is listed, its state, the login, the tokens,
the keeper and any stop marker.

| What you see | What to do |
|---|---|
| `<target> is not ready, so <old> is left running` | Nothing changed. Fix the listed problems on the target and move again. |
| `could not stop the bridge on <old>` | The target was not started. Run `stop --host <old>` again, then move or `start`. |
| `the bridge did not start on <target>; it is stopped on <old> too` | Do what the rest of the message says. When a session is left on the target (or that is not known), it blocks a start elsewhere: either keep the bridge there, or `stop --host <target>` and then `start --host <old>`. |
| `<machine> is under a restart hold` | Let it restart, or cancel the hold, then run the command again. Nothing was stopped. |
| `TWO BRIDGES` | `stop --host <old>`. |
| `stuck: the start screen ... is waiting for the owner` | Run `login` on that machine and answer the question, then `restart`: the stuck session does not move on by itself. |
| `not ready after ... s` | The session stays. Look at `status` again. |
| `lost its claude before it was ready` | Read the `screen:` line, then `stop` and `start`. |
| `usage freeze on this machine` | No bridge is started while the freeze holds. Lifting it is the owner's decision. |
| The login is missing | Run `login` on that machine. |
| The login has expired | Renew it on the Claude logins page, or run `login` on that machine. |
| `token for <Name> refused` | Delete `~/.wt-bridge/tokens/<Name>.token`, then run `install` again (step 3). `install` leaves an existing file as it is. |
| The bridge dies again and again | `logs/keeper.log` in the bridge folder. The keeper stops trying after three failed starts in a row. |

**The old machine does not answer at all:** `move` needs to reach it. Use
`node scripts/duet-bridge.js start --host <target> --ignore-down <old>`. The bridge there may still be running. Run
`stop --host <old>` as soon as that machine is back, because it has no stop marker and can bring its session up again.

## Switching `ado.mode`

| Mode | Azure DevOps changes |
|---|---|
| `read` | None, not even as a request. |
| `card` (default) | The bridge files a request; the owner approves it on a card and the server writes it. |
| `full` | The bridge also gets named write tools and **writes without a card**. |

Read tools need `ado.command` in every mode, and `full` needs it for its write tools. Set `ado.mode` in `bridge.json`
on the machine that runs the bridge, then `node scripts/duet-bridge.js restart` (same conversation). Each host has its
own `bridge.json`: change the others too, or the next move brings the old mode back.
