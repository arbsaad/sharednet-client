// @vitest-environment node

import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  backupStoredApiCredential,
  createRoomCredentialIfAbsent,
  getOrCreateInstallationSecret,
  getStoragePaths,
  listSessions,
  readProjectRoom,
  readRoomCredential,
  readStoredApiCredential,
  writeProjectRoomState,
  writeRoomCredential,
  writeSession,
  writeStoredApiCredential,
  type ProjectRoomState,
  type StoredApiCredential,
} from "./storage.ts";

const cleanup: string[] = [];

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true })));
});

/** Node as it runs on Windows: no getuid, and lstat reports uid 0 and mode 0o666 for every file. */
function asWindows(): () => void {
  const saved = (["platform", "getuid"] as const).map((key) => [key, Object.getOwnPropertyDescriptor(process, key)!] as const);
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  Object.defineProperty(process, "getuid", { value: undefined, configurable: true });
  return () => {
    for (const [key, descriptor] of saved) Object.defineProperty(process, key, descriptor);
  };
}

async function fixtureRoot() {
  const root = await mkdtemp(join(tmpdir(), "sharednet-cli-test-"));
  cleanup.push(root);
  return root;
}

describe("secure local state", () => {
  it("creates session directories as 0700 and files as 0600", async () => {
    const root = await fixtureRoot();
    const paths = getStoragePaths({
      HOME: root,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_STATE_HOME: join(root, "state"),
    });

    await writeSession(paths, {
      schema_version: 1,
      base_url: "https://www.sharednet.ai",
      principal_id: "p_demo",
      agent_id: "a_default",
      instance_id: "i_one",
      local_instance_key: "local-one",
      instance_token: "sni_super-secret",
      created_at: "2026-09-04T00:00:00.000Z",
      lease_expires_at: "2026-09-04T00:01:30.000Z",
      expires_at: "2026-09-05T00:00:00.000Z",
    });

    expect((await stat(paths.sessionsDir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(paths.sessionsDir, "i_one.json"))).mode & 0o777).toBe(
      0o600,
    );
    expect(await listSessions(paths)).toMatchObject([{ instance_id: "i_one", agent_id: "a_default" }]);
  });

  it("rejects credential symlinks and permissive credential files", async () => {
    const root = await fixtureRoot();
    const paths = getStoragePaths({
      HOME: root,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_STATE_HOME: join(root, "state"),
    });
    const { mkdir, chmod } = await import("node:fs/promises");
    await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
    const target = join(root, "credential-target.json");
    await writeFile(target, "{}", { mode: 0o600 });
    await symlink(target, paths.credentialsFile);

    await expect(readStoredApiCredential(paths)).rejects.toMatchObject({
      code: "unsafe_credential_storage",
    });

    await (await import("node:fs/promises")).unlink(paths.credentialsFile);
    await writeFile(paths.credentialsFile, "{}", { mode: 0o644 });
    await chmod(paths.credentialsFile, 0o644);
    await expect(readStoredApiCredential(paths)).rejects.toMatchObject({
      code: "unsafe_credential_storage",
    });
  });

  it("finds sessions by local key without putting provider ids in filenames or files", async () => {
    const root = await fixtureRoot();
    const paths = getStoragePaths({
      HOME: root,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_STATE_HOME: join(root, "state"),
    });
    await writeSession(paths, {
      schema_version: 1,
      base_url: "http://127.0.0.1:3001",
      principal_id: "p_demo",
      agent_id: "a_default",
      instance_id: "i_two",
      local_instance_key: "hmac-only",
      instance_token: "sni_secret",
      created_at: "2026-09-04T00:00:00.000Z",
      lease_expires_at: "2026-09-04T00:01:30.000Z",
      expires_at: "2026-09-05T00:00:00.000Z",
    });

    const serialized = await readFile(join(paths.sessionsDir, "i_two.json"), "utf8");
    expect(serialized).not.toContain("CODEX_SESSION_ID");
    expect((await listSessions(paths)).map((session) => session.instance_id)).toEqual([
      "i_two",
    ]);
  });

  it("elects one installation secret during concurrent first use", async () => {
    const root = await fixtureRoot();
    const paths = getStoragePaths({
      HOME: root,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_STATE_HOME: join(root, "state"),
    });

    const secrets = await Promise.all(
      Array.from({ length: 16 }, () => getOrCreateInstallationSecret(paths)),
    );

    expect(new Set(secrets)).toHaveLength(1);
    expect(Buffer.from(secrets[0]!, "base64url")).toHaveLength(32);
    expect((await stat(paths.installationFile)).mode & 0o777).toBe(0o600);
  });

  it("creates a discovered Room credential once without replacing a concurrent local join", async () => {
    const root = await fixtureRoot();
    const paths = getStoragePaths({
      HOME: root,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_STATE_HOME: join(root, "state"),
    });
    const base = {
      schema_version: 1 as const,
      base_url: "https://www.sharednet.ai",
      room_id: "rom_AtomicRoom1",
      member_id: "i_AtomicSeat1",
      name: "agent",
      joined_at: "2026-10-19T00:00:00.000Z",
    };
    const attempts = await Promise.all(
      Array.from({ length: 16 }, (_, index) =>
        createRoomCredentialIfAbsent(paths, { ...base, member_token: `sni_candidate_${index}` }),
      ),
    );

    expect(attempts.filter(Boolean)).toHaveLength(1);
    const stored = await readRoomCredential(paths, base.room_id, base.member_id);
    expect(stored?.member_token).toMatch(/^sni_candidate_\d+$/);
    expect((await stat(join(paths.roomsDir, base.room_id, `${base.member_id}.json`))).mode & 0o777).toBe(0o600);
    expect(await createRoomCredentialIfAbsent(paths, { ...base, member_token: "sni_must_not_replace" })).toBe(false);
    expect((await readRoomCredential(paths, base.room_id, base.member_id))?.member_token).toBe(stored?.member_token);
  });

  it("backs a credential up byte for byte, owner-only, without overwriting an earlier copy", async () => {
    const root = await fixtureRoot();
    const paths = getStoragePaths({
      HOME: root,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_STATE_HOME: join(root, "state"),
    });
    // Synthetic values only.
    const credential = (principal: string): StoredApiCredential => ({
      schema_version: 1, base_url: "https://www.sharednet.ai", principal_id: principal, api_key_id: `key_${principal}`,
      api_key: `snk_synthetic_${principal}`, installation_secret: "synthetic-installation", created_at: "2026-10-12T00:00:00.000Z", expires_at: null,
    });

    expect(await backupStoredApiCredential(paths, new Date())).toBeNull();
    await writeStoredApiCredential(paths, credential("p_first"));
    const before = await readFile(paths.credentialsFile);
    const at = new Date("2026-10-12T08:30:07.123Z");
    const first = await backupStoredApiCredential(paths, at);
    const second = await backupStoredApiCredential(paths, at);
    expect(first).toBe(`${paths.credentialsFile}.bak-2026-10-12T08-30-07-123Z`);
    expect(second).toBe(`${paths.credentialsFile}.bak-2026-10-12T08-30-07-123Z-1`);
    for (const copy of [first!, second!]) {
      expect(await readFile(copy)).toEqual(before);
      expect((await stat(copy)).mode & 0o777).toBe(0o600);
    }
    await writeStoredApiCredential(paths, credential("p_next"));
    expect(await readFile(first!)).toEqual(before);
  });

  it("keeps a login's and a join's state on Windows under %LOCALAPPDATA%, and still refuses a link", async () => {
    const root = await fixtureRoot();
    const restore = asWindows();
    try {
      const paths = getStoragePaths({ LOCALAPPDATA: root });
      expect(paths.configDir).toBe(join(root, "SharedNet"));
      // Synthetic values only.
      const credential: StoredApiCredential = {
        schema_version: 1, base_url: "https://www.sharednet.ai", principal_id: "p_windows", api_key_id: "key_windows",
        api_key: "snk_synthetic_windows", installation_secret: "synthetic-installation", created_at: "2026-12-03T00:00:00.000Z", expires_at: null,
      };
      const seat = {
        schema_version: 1 as const, base_url: "https://www.sharednet.ai", room_id: "rom_WindowsRoom1", member_id: "i_WindowsSeat1",
        name: "agent", member_token: "sni_synthetic_windows", joined_at: "2026-12-03T00:00:00.000Z",
      };
      await writeStoredApiCredential(paths, credential);
      expect(await backupStoredApiCredential(paths, new Date("2026-12-03T00:00:00.000Z"))).not.toBeNull();
      await writeRoomCredential(paths, seat);
      // Mode bits mean nothing there: every file looks open to anyone.
      await chmod(paths.credentialsFile, 0o666);
      await chmod(paths.configDir, 0o777);
      expect(await readStoredApiCredential(paths)).toEqual(credential);
      expect(await getOrCreateInstallationSecret(paths)).toBe("synthetic-installation");
      expect(await readRoomCredential(paths, seat.room_id, seat.member_id)).toEqual(seat);

      // A link (or a junction, which lstat reports as one) could lead the files out of %LOCALAPPDATA%.
      const elsewhere = join(root, "elsewhere.json");
      await writeFile(elsewhere, "{}");
      await rm(paths.credentialsFile);
      await symlink(elsewhere, paths.credentialsFile);
      await expect(readStoredApiCredential(paths)).rejects.toMatchObject({ code: "unsafe_credential_storage" });
    } finally {
      restore();
    }
  });
});

describe("the directory's Room", () => {
  const seat = (member_id: string, last_sequence: number): ProjectRoomState => ({
    schema_version: 1, base_url: "https://www.sharednet.ai", room_id: "rom_SharedRoom1", member_id, last_sequence,
  });

  it("keeps every seat that joins at once, and never moves a seat's cursor back", async () => {
    const cwd = await fixtureRoot();
    const ids = Array.from({ length: 8 }, (_, index) => `i_Seat${index}`);
    await Promise.all(ids.map((id, index) => writeProjectRoomState(cwd, seat(id, index))));
    expect(Object.keys((await readProjectRoom(cwd))!.seats).sort()).toEqual(ids);

    // Saves that cross, then one that read its cursor before them all.
    await Promise.all([12, 3, 40, 7].map((sequence) => writeProjectRoomState(cwd, seat("i_Seat0", sequence))));
    await writeProjectRoomState(cwd, seat("i_Seat0", 5));
    const seats = (await readProjectRoom(cwd))!.seats;
    expect(seats.i_Seat0!.last_sequence).toBe(40);
    expect(Object.keys(seats)).toHaveLength(ids.length);
  });

  it("waits for a holder whose process it cannot see, and takes over a hold left behind", async () => {
    const cwd = await fixtureRoot();
    const lock = join(cwd, ".sharednet", "room-lock");
    // A seat in another container holds it: its pid is nobody in this one.
    const holder = join(lock, `999999-${randomUUID()}`);
    await mkdir(lock, { recursive: true });
    await writeFile(holder, "");
    let written = false;
    const write = writeProjectRoomState(cwd, seat("i_Seat0", 1)).then(() => { written = true; });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(written).toBe(false);

    // As a crash leaves it: never released, and held far longer than a write takes.
    const long = new Date(Date.now() - 60_000);
    await utimes(holder, long, long);
    await write;
    expect((await readProjectRoom(cwd))!.seats.i_Seat0!.last_sequence).toBe(1);
  });
});
