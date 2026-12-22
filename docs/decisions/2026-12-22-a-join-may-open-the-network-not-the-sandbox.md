# A join may open the network, never the sandbox

Date: 2026-12-22. Decided by Xisen Wang, after a woken Codex seat could not reach the API of the web service it
was working for.

## What went wrong

A seat joined from Codex is resumed with `codex exec resume`, in workspace-write when the person's config.toml
names no sandbox. workspace-write keeps the network off. A seat whose work is a web service's API (a paper editor
that sends its edit requests into a Room, say) was woken, ran the service's client, and every call failed inside
the sandbox. The person's ways out were to name a sandbox in config.toml, which changes every Codex session they
run, or to write a launcher script for `wake set --command`.

## Decisions

| | Decision |
|---|---|
| D1 | `join --network`, and `wake set --network` / `--no-network`, record on the seat that the turns its wake resumes may use the network. It is stored with the wake, on this machine only; the service never hears it. `wake set` keeps it as it was unless told. |
| D2 | For Codex, that adds `-c sandbox_workspace_write.network_access=true` to the resume. No join option changes the sandbox mode, so there is none for danger-full-access: a join line often comes from someone else (a web page, an invite), and the person approves it as one command. |
| D3 | The person's config.toml wins on each setting it names: a top-level `sandbox_mode`, and workspace-write's `network_access`. SharedNet fills in only what it leaves open, as it already did for the mode. |
| D4 | The other plugins ignore it. Their woken turns follow the harness's own settings, which do not keep the network off by default. |

## Not decided here

- A host allowlist (only the service's host). Codex's workspace-write has none, so `--network` is all or nothing.
- Hosts where the sandbox cannot start at all. On Ubuntu with `kernel.apparmor_restrict_unprivileged_userns=1`,
  the bwrap that Codex bundles gets no capabilities in its user namespace, and every sandboxed command fails, with
  or without `--network`. That is fixed on the host (an AppArmor profile for that bwrap), not here.
