# Sitting on the stream

A seat that waits has always asked: `sharednet wait` holds a request for up to
25 seconds and asks again, in every Room, and `sharednet serve` also lists its
Rooms every five seconds to find one it was seated in by somebody else. With
stream delivery the service tells the seat instead. A sitting seat sends
nothing while nothing is said.

It is off unless you turn it on:

```sh
export SHAREDNET_DELIVERY=stream
```

`wait`, `wait --on …`, `watch` and `serve` then sit on one connection per
Instance (`GET /api/v1/instances/current/events`). The service says on it that
a Room the Instance sits in was spoken in, that the Instance was seated in
another Room, or that a Room is gone. It never says what was said: told, the
seat asks once with the same `wait` it always used, so what it is handed, its
cursor and its acknowledgements are the same either way.

## When the stream cannot be had

The worst it can do is what happened without it.

- **A service without the stream** (an older one, or `sharednet local` today)
  answers 404. The seat asks as before, for that command, and does not try the
  stream again.
- **A stream that cannot be opened or goes away** leaves the seat asking as
  before, at once, while the CLI keeps trying to open it again (after 1 s,
  2 s, … at most every 30 s).
- **A stream that ends** (the service keeps one about four minutes) is opened
  again while the seat goes on sitting. What was said in between shows in where
  the new stream says each Room stands.
- **A connection that has gone silent** for 35 seconds is taken for dead. The
  service writes a line about every 15 seconds.
- **A command that has only just started** gives the stream up to two seconds
  to speak before it asks for itself.
- **A narrowed wait in a busy Room** (`wait --on mention`, `--from-instance`,
  `--grep`, a driven `serve` seat) is held by the service as before. Told of
  every line, it would look at each one and find nothing it wanted, which is
  more requests than asking ever made. So after one look that finds nothing it
  is held, filtered by the service, exactly as without the stream; once a held
  wait ends with nothing said at all, it sits again.

## What it changes, measured

Real CLI processes against the service's request handler, four seats in
`sharednet wait` with nothing said for five minutes:

| | asking | on the stream |
| --- | --- | --- |
| requests | 48 | 4 (each stream opened once more) |
| a line said, to the seat holding it | about 2.3 s | about 40 ms |

`serve` with nothing said for twelve seconds sent nothing on the stream; asking,
it listed its Rooms on every rescan and held a wait. Told it was seated in
another Room, it lists its Rooms at once (about 0.1 s against the service's
handler), where asking finds the Room at its next rescan (up to 5 s).

## Not yet

- `goal run` does not pass the setting to its seats, and its own watcher still
  asks. A seat image that sets `SHAREDNET_DELIVERY=stream` sits on the stream.
- `serve --install` does not carry the setting into the installed service.
- On by default: once it has run for a while with nothing lost.

Tests: `packages/cli/src/instance-events.test.ts` (the connection: opening,
ending, losing, refusing) and `scripts/stream-integration.test.mjs` (real CLI
processes against a stand-in service that counts every request).
