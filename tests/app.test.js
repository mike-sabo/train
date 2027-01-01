import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createApp } from "../server/app.js";
import { makeEntry, resolveEntry } from "../shared/workouts.js";
import { addDays, today } from "../server/schema.js";
const origin = "http://localhost:5173";
async function fixture(t, path = ":memory:", config = {}) {
  const app = createApp({
    dbPath: path,
    origin,
    production: false,
    emailMode: "development",
    ownerEmail: "mike@example.com",
    ...config,
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    app.locals.db.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(
    path,
    body,
    cookie = "",
    method = body ? "POST" : "GET",
    requestOrigin = origin,
  ) {
    // Send the block the app would be showing, unless the test chooses one.
    if (method === "PUT" && path.startsWith("/logs/"))
      body = {
        blockId: await shownBlock(path.slice(6), cookie),
        ...body,
      };
    const r = await fetch(base + "/api" + path, {
      method,
      headers: {
        origin: requestOrigin,
        "content-type": "application/json",
        cookie,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return {
      status: r.status,
      data: await r.json(),
      cookie: r.headers.get("set-cookie")?.split(";")[0],
    };
  }
  async function shownBlock(date, cookie) {
    const { data } = await request("/state", undefined, cookie);
    return data.blocks?.find((b) => b.start <= date && b.end >= date)?.id;
  }
  async function login(email) {
    const sent = await request("/auth/send", { email });
    assert.equal(sent.status, 200);
    const verified = await request("/auth/verify", {
      email,
      code: sent.data.developmentCode,
    });
    assert.equal(verified.status, 200);
    return verified.cookie;
  }
  return { app, request, login };
}
test("invitation-only email authentication, single-use codes, and owner permissions", async (t) => {
  const { request, login } = await fixture(t);
  assert.equal((await request("/state")).status, 401);
  const outsider = await request("/auth/send", {
    email: "outside@example.com",
  });
  assert.deepEqual(outsider.data, { ok: true });
  assert.equal(
    (
      await request("/auth/verify", {
        email: "outside@example.com",
        code: "123456",
      })
    ).status,
    400,
  );
  const owner = await login("mike@example.com");
  assert.equal(
    (
      await request(
        "/invites",
        { name: "Jason", email: "jason@example.com" },
        owner,
        "POST",
        "https://evil.example",
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await request(
        "/invites",
        { name: "Jason", email: "jason@example.com" },
        owner,
      )
    ).status,
    200,
  );
  const sent = await request("/auth/send", { email: "JASON@example.com" });
  const verify = await request("/auth/verify", {
    email: "jason@example.com",
    code: sent.data.developmentCode,
  });
  assert.equal(verify.status, 200);
  assert.equal(
    (
      await request("/auth/verify", {
        email: "jason@example.com",
        code: sent.data.developmentCode,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await request(
        "/invites",
        { name: "Other", email: "other@example.com" },
        verify.cookie,
      )
    ).status,
    403,
  );
  assert.equal((await request("/plans", {}, verify.cookie)).status, 403);
  const state = (await request("/state", undefined, verify.cookie)).data;
  assert.equal(state.me.name, "Jason");
  assert.equal(state.members.length, 2);
  assert.ok(state.members.every((m) => !("email" in m)));
  await request("/auth/logout", {}, verify.cookie);
  assert.equal((await request("/state", undefined, verify.cookie)).status, 401);
});
test("expired codes and repeated incorrect codes cannot authenticate", async (t) => {
  const { request, app } = await fixture(t);
  let sent = await request("/auth/send", { email: "mike@example.com" });
  app.locals.db.prepare("UPDATE challenges SET expires=0").run();
  assert.equal(
    (
      await request("/auth/verify", {
        email: "mike@example.com",
        code: sent.data.developmentCode,
      })
    ).status,
    400,
  );
  sent = await request("/auth/send", { email: "mike@example.com" });
  for (let i = 0; i < 5; i++)
    assert.equal(
      (
        await request("/auth/verify", {
          email: "mike@example.com",
          code: "000000",
        })
      ).status,
      400,
    );
  assert.equal(
    (
      await request("/auth/verify", {
        email: "mike@example.com",
        code: sent.data.developmentCode,
      })
    ).status,
    400,
  );
});
test("workouts are durable, scoped to the signed-in member, and preserve plan versions", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "train-together-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { request, login, app } = await fixture(t, join(dir, "test.sqlite"));
  const owner = await login("mike@example.com");
  const state = (await request("/state", undefined, owner)).data;
  const plan = state.plans[0];
  const date = addDays(
    today(),
    -((new Date(today() + "T12:00:00Z").getUTCDay() + 6) % 7),
  );
  const planKey = `${plan.id}@${plan.version}`;
  assert.equal(
    (await request("/blocks", { planKey, start: date, weeks: 8 }, owner))
      .status,
    200,
  );
  assert.equal(
    (await request("/blocks", { planKey, start: date, weeks: 6 }, owner))
      .status,
    409,
  );
  const entries = Object.fromEntries(
    plan.days[0].exercises.map((e) => [
      e.id,
      {
        done: true,
        variant: e.id,
        sets: Array.from({ length: e.sets }, () => ({ weight: 40, reps: 10 })),
      },
    ]),
  );
  const log = { entries, completed: true, revision: 0, member_id: 999 };
  assert.equal((await request("/logs/" + date, log, owner, "PUT")).status, 200);
  assert.equal((await request("/logs/" + date, log, owner, "PUT")).status, 409);
  assert.equal(
    (await request("/logs/" + addDays(date, 1), log, owner, "PUT")).status,
    400,
  );
  assert.equal(
    (await request("/logs/" + addDays(today(), 7), log, owner, "PUT")).status,
    400,
  );
  const nothingDone = structuredClone(log);
  for (const entry of Object.values(nothingDone.entries)) entry.done = false;
  const firstId = plan.days[0].exercises[0].id;
  const skipped = {
    ...log,
    entries: { ...nothingDone.entries, [firstId]: entries[firstId] },
  };
  const save = (body) => request("/logs/" + date, body, owner, "PUT");
  const reopened = { ...nothingDone, completed: false, revision: 1 };
  assert.equal((await save(reopened)).status, 200);
  assert.equal((await save({ ...skipped, revision: 2 })).status, 200);
  for (const entries of [nothingDone.entries, {}]) {
    const result = await save({ ...skipped, entries, revision: 3 });
    assert.equal(result.status, 400);
    assert.match(result.data.error, /at least one exercise/);
  }
  await request(
    "/invites",
    { name: "Jason", email: "jason@example.com" },
    owner,
  );
  const jason = await login("jason@example.com");
  await request("/blocks", { planKey, start: date, weeks: 8 }, jason);
  await request(
    "/logs/" + date,
    { entries: {}, completed: false, revision: 0, member_id: 1 },
    jason,
    "PUT",
  );
  const nextVersion = Math.max(...state.plans.map((plan) => plan.version)) + 1;
  const next = { ...plan, version: nextVersion, name: "Next block" };
  assert.equal((await request("/plans", next, owner)).status, 200);
  assert.equal((await request("/plans", next, owner)).status, 409);
  assert.equal(
    (
      await request(
        "/blocks",
        {
          planKey: `${plan.id}@${nextVersion}`,
          start: addDays(date, 56),
          weeks: 6,
        },
        owner,
      )
    ).status,
    200,
  );
  const result = (await request("/state?week=" + date, undefined, owner)).data;
  assert.equal(
    result.logs.find((l) => l.member_id === result.me.id).completed,
    1,
  );
  assert.equal(
    result.logs.find((l) => l.member_id !== result.me.id).completed,
    0,
  );
  assert.equal(result.plans.find((p) => p.version === 1).name, plan.name);
  assert.equal(
    result.blocks.find((b) => b.id === result.logs[0].block_id).plan_key,
    planKey,
  );
  const second = createApp({
    dbPath: join(dir, "test.sqlite"),
    production: false,
    origin,
    emailMode: "development",
  });
  assert.equal(
    second.locals.db.prepare("SELECT COUNT(*) AS count FROM logs").get().count,
    2,
  );
  second.locals.db.close();
  assert.equal(
    app.locals.db.prepare("SELECT COUNT(*) AS count FROM plans").get().count,
    state.plans.length + 1,
  );
});
test("switching plans keeps earlier workouts and clears what was planned after the switch", async (t) => {
  const { request, login, app } = await fixture(t);
  const db = app.locals.db;
  const owner = await login("mike@example.com");
  await request(
    "/invites",
    { name: "Jason", email: "jason@example.com" },
    owner,
  );
  const jason = await login("jason@example.com");
  const start = addDays(
    today(),
    -((new Date(`${today()}T12:00:00Z`).getUTCDay() + 6) % 7) - 7,
  );
  const plannedMonday = addDays(start, 14);
  const switchDay = addDays(start, 16);
  const oldKey = "three-day-foundation@5";
  const newKey = "three-day-foundation@4";
  const lastBlock = addDays(start, 140);
  for (const token of [owner, jason])
    for (const block of [start, addDays(start, 56), lastBlock])
      assert.equal(
        (
          await request(
            "/blocks",
            { planKey: oldKey, start: block, weeks: 8 },
            token,
          )
        ).status,
        200,
      );
  const blocksFor = async (token) =>
    (await request("/state", undefined, token)).data.blocks;
  const blockIds = async () => (await blocksFor(owner)).map((b) => b.id);
  const [currentId, nextId] = await blockIds();
  const jasonBlocks = await blocksFor(jason);
  const save = (
    token,
    date,
    exercise,
    { done = false, sets = 3, blockId = currentId } = {},
  ) =>
    request(
      `/logs/${date}`,
      {
        entries: {
          [exercise]: {
            done,
            variant: exercise,
            sets: Array(sets).fill({ weight: 40, reps: 10 }),
          },
        },
        completed: done,
        revision: 0,
        blockId,
      },
      token,
      "PUT",
    );
  for (const [token, date, exercise, options] of [
    [owner, start, "leg-press", { done: true }],
    [owner, plannedMonday, "leg-press"],
    [owner, switchDay, "biceps"],
    [jason, switchDay, "biceps", { blockId: jasonBlocks[0].id }],
  ])
    assert.equal((await save(token, date, exercise, options)).status, 200);
  db.prepare("INSERT INTO logs VALUES (1,?,1,'today',?,0,1)").run(
    today(),
    JSON.stringify({ any: { done: true } }),
  );
  const change = {
    planKey: newKey,
    start: switchDay,
    weeks: 8,
    replaces: [currentId, nextId],
  };
  for (const [body, token, status, error] of [
    [change, jason, 409, /schedule changed/],
    [{ ...change, replaces: [currentId] }, owner, 409, /schedule changed/],
    [
      { ...change, start: addDays(today(), -1) },
      owner,
      400,
      /today or a later/,
    ],
    [{ ...change, start: today() }, owner, 409, /already checked off/],
  ]) {
    const result = await request("/blocks", body, token);
    assert.equal(result.status, status);
    assert.match(result.data.error, error);
  }
  assert.equal((await request("/blocks", change, owner)).status, 200);
  const expectedBlocks = [
    { plan_key: oldKey, start, end: addDays(switchDay, -1), weeks: 3 },
    {
      plan_key: newKey,
      start: switchDay,
      end: addDays(switchDay, 55),
      weeks: 8,
    },
    {
      plan_key: oldKey,
      start: lastBlock,
      end: addDays(lastBlock, 55),
      weeks: 8,
    },
  ];
  const expectedDates = [start, today(), plannedMonday];
  assert.deepEqual(
    db
      .prepare(
        "SELECT plan_key,start,end,weeks FROM blocks WHERE member_id=1 ORDER BY start",
      )
      .all()
      .map((block) => ({ ...block })),
    expectedBlocks,
  );
  assert.deepEqual(
    db
      .prepare("SELECT date FROM logs WHERE member_id=1 ORDER BY date")
      .all()
      .map((log) => log.date),
    expectedDates,
  );
  const oldPage = await save(owner, switchDay, "biceps", { blockId: null });
  assert.equal(oldPage.status, 400);
  assert.match(oldPage.data.error, /Reload the page/);
  const stale = await save(owner, switchDay, "biceps");
  assert.equal(stale.status, 409);
  assert.match(stale.data.error, /plan for this day changed/);
  // Version 4 has two sets of this exercise, so this only saves against the new plan.
  const [, switchedId] = await blockIds();
  assert.equal(
    (await save(owner, switchDay, "biceps", { sets: 2, blockId: switchedId }))
      .status,
    200,
  );
  // The owner's switch leaves Jason's schedule and planned weights alone.
  assert.deepEqual(await blocksFor(jason), jasonBlocks);
  const jasonWeek = (
    await request(`/state?week=${plannedMonday}`, undefined, jason)
  ).data;
  assert.ok(jasonWeek.logs.some((l) => l.date === switchDay && l.body?.biceps));
  assert.deepEqual(
    jasonWeek.groupBlocks
      .filter((b) => b.start <= switchDay && b.end >= switchDay)
      .map((b) => [b.member_id, b.plan_key])
      .sort(),
    [
      [1, newKey],
      [2, oldKey],
    ],
  );
  // Members switch for themselves, whatever the owner has already checked off.
  const ownerBlocks = await blocksFor(owner);
  assert.equal(
    (
      await request(
        "/blocks",
        {
          ...change,
          start: today(),
          replaces: jasonBlocks.slice(0, 2).map((b) => b.id),
        },
        jason,
      )
    ).status,
    200,
  );
  assert.equal(
    (await blocksFor(jason)).find((b) => b.start === today()).plan_key,
    newKey,
  );
  assert.deepEqual(await blocksFor(owner), ownerBlocks);
  // Switching again on the block's first day replaces it entirely.
  const again = { ...change, planKey: oldKey, replaces: [switchedId] };
  assert.equal((await request("/blocks", again, owner)).status, 200);
  const { blocks } = (await request("/state", undefined, owner)).data;
  assert.deepEqual(
    blocks.map((b) => [b.plan_key, b.start]),
    [
      [oldKey, start],
      [oldKey, switchDay],
      [oldKey, lastBlock],
    ],
  );
  assert.ok(![currentId, nextId, switchedId].includes(blocks[1].id));
});

test("production refuses development authentication and unconfigured owners", () => {
  assert.throws(
    () =>
      createApp({
        production: true,
        emailMode: "development",
        origin: "https://example.com",
      }),
    /Production requires/,
  );
});

test("only the admin can revoke access, and removal preserves history across a fresh invitation", async (t) => {
  const { request, login, app } = await fixture(t);
  const owner = await login("mike@example.com");
  await request(
    "/invites",
    { name: "Jason", email: "jason@example.com" },
    owner,
  );
  const jason = await login("jason@example.com");
  const member = app.locals.db
    .prepare("SELECT * FROM members WHERE email=?")
    .get("jason@example.com");
  const ownerMember = app.locals.db
    .prepare("SELECT * FROM members WHERE role='owner'")
    .get();
  const date = addDays(
    today(),
    -((new Date(today() + "T12:00:00Z").getUTCDay() + 6) % 7),
  );
  await request(
    "/blocks",
    { planKey: "three-day-foundation@2", start: date, weeks: 8 },
    jason,
  );
  await request(
    "/logs/" + date,
    { entries: {}, completed: false, revision: 0 },
    jason,
    "PUT",
  );
  const unusedCode = (await request("/auth/send", { email: member.email })).data
    .developmentCode;
  assert.equal(
    (await request(`/members/${member.id}/revoke`, {}, jason)).status,
    403,
  );
  assert.equal(
    (await request(`/members/${ownerMember.id}/revoke`, {}, owner)).status,
    403,
  );
  assert.equal(
    (
      await request(
        `/members/${member.id}/revoke`,
        {},
        owner,
        "POST",
        "https://evil.example",
      )
    ).status,
    403,
  );
  assert.equal(
    (await request(`/members/${member.id}/revoke`, {}, owner)).status,
    200,
  );
  assert.equal((await request("/state", undefined, jason)).status, 401);
  assert.equal(
    (
      await request(
        "/logs/" + date,
        { entries: {}, completed: false, revision: 1 },
        jason,
        "PUT",
      )
    ).status,
    401,
  );
  assert.equal(
    (await request("/auth/verify", { email: member.email, code: unusedCode }))
      .status,
    400,
  );
  assert.deepEqual(
    (await request("/auth/send", { email: member.email })).data,
    { ok: true },
  );
  assert.equal(
    app.locals.db
      .prepare("SELECT COUNT(*) AS n FROM logs WHERE member_id=?")
      .get(member.id).n,
    1,
  );
  assert.equal(
    app.locals.db
      .prepare("SELECT COUNT(*) AS n FROM sessions WHERE member_id=?")
      .get(member.id).n,
    0,
  );
  assert.equal(
    app.locals.db
      .prepare("SELECT COUNT(*) AS n FROM challenges WHERE email=?")
      .get(member.email).n,
    0,
  );
  const adminState = (await request("/state?week=" + date, undefined, owner))
    .data;
  assert.ok(adminState.members.find((m) => m.id === member.id).removed_at);
  assert.equal(
    adminState.logs.find((l) => l.member_id === member.id).revision,
    1,
  );
  await request("/invites", { name: "Jason", email: member.email }, owner);
  const restored = app.locals.db
    .prepare("SELECT * FROM members WHERE email=?")
    .get(member.email);
  assert.equal(restored.id, member.id);
  assert.equal(restored.role, "member");
  assert.equal(restored.joined, null);
  assert.equal((await request("/state", undefined, jason)).status, 401);
  assert.equal(
    (await request("/auth/verify", { email: member.email, code: unusedCode }))
      .status,
    400,
  );
  // Expire the send limit so a fresh sign-in can be tested without waiting ten minutes.
  app.locals.db
    .prepare("UPDATE limits SET expires=0 WHERE key=?")
    .run(`send:${member.email}`);
  const freshSession = await login(member.email);
  const restoredState = (
    await request("/state?week=" + date, undefined, freshSession)
  ).data;
  assert.equal(restoredState.me.id, member.id);
  assert.equal(
    restoredState.logs.find((l) => l.member_id === member.id).revision,
    1,
  );
});

test("pending invitations can be revoked and members cannot grant themselves privileges", async (t) => {
  const { request, login, app } = await fixture(t);
  const owner = await login("mike@example.com");
  assert.equal(
    (
      await request(
        "/invites",
        { name: "Intruder", email: "intruder@example.com", role: "owner" },
        owner,
      )
    ).status,
    400,
  );
  await request(
    "/invites",
    { name: "Jason", email: "jason@example.com" },
    owner,
  );
  const member = app.locals.db
    .prepare("SELECT * FROM members WHERE email=?")
    .get("jason@example.com");
  const code = (await request("/auth/send", { email: member.email })).data
    .developmentCode;
  assert.equal(
    (await request(`/members/${member.id}/revoke`, {}, owner)).status,
    200,
  );
  assert.equal(
    (await request("/auth/verify", { email: member.email, code })).status,
    400,
  );
  assert.equal(
    (await request(`/members/${member.id}/revoke`, {}, owner)).status,
    200,
  );
  await request("/invites", { name: "Jason", email: member.email }, owner);
  const jason = await login(member.email);
  for (const path of ["/invites", "/plans", `/members/${member.id}/revoke`]) {
    assert.equal((await request(path, {}, jason)).status, 403);
  }
  assert.equal(
    (await request("/setup", { email: member.email }, jason)).status,
    403,
  );
  assert.equal(
    app.locals.db
      .prepare("SELECT COUNT(*) AS n FROM members WHERE role='owner'")
      .get().n,
    1,
  );
  assert.throws(
    () =>
      app.locals.db
        .prepare("UPDATE members SET role='owner' WHERE id=?")
        .run(member.id),
    /UNIQUE/,
  );
});

test("member responses reveal group completion without other members' private logs or emails", async (t) => {
  const { request, login, app } = await fixture(t);
  const owner = await login("mike@example.com");
  const initial = (await request("/state", undefined, owner)).data;
  const date = addDays(
    today(),
    -((new Date(today() + "T12:00:00Z").getUTCDay() + 6) % 7),
  );
  await request(
    "/blocks",
    { planKey: "three-day-foundation@1", start: date, weeks: 8 },
    owner,
  );
  const entries = Object.fromEntries(
    initial.plans[0].days[0].exercises.map((e) => [
      e.id,
      {
        done: true,
        variant: e.id,
        sets: Array.from({ length: e.sets }, () => ({ weight: 120, reps: 10 })),
      },
    ]),
  );
  await request(
    "/logs/" + date,
    { entries, completed: true, revision: 0 },
    owner,
    "PUT",
  );
  await request(
    "/invites",
    { name: "Jason", email: "jason@example.com" },
    owner,
  );
  const jason = await login("jason@example.com");
  await request(
    "/blocks",
    { planKey: "three-day-foundation@1", start: date, weeks: 8 },
    jason,
  );
  const state = (await request("/state?week=" + date, undefined, jason)).data;
  assert.deepEqual(state.logs[0], {
    member_id: initial.me.id,
    date,
    completed: 1,
  });
  assert.ok(state.members.every((m) => !("email" in m)));
  const adminState = (await request("/state?week=" + date, undefined, owner))
    .data;
  assert.deepEqual(adminState.logs[0].body, entries);
  assert.equal(
    adminState.members.find((m) => m.name === "Jason").email,
    "jason@example.com",
  );
  const id = app.locals.db
    .prepare("SELECT id FROM members WHERE email=?")
    .get("jason@example.com").id;
  await request(`/members/${id}/revoke`, {}, owner);
  await request(
    "/invites",
    { name: "Friend", email: "friend@example.com" },
    owner,
  );
  const friend = await login("friend@example.com");
  const friendState = (await request("/state", undefined, friend)).data;
  assert.ok(!friendState.members.some((m) => m.id === id));
  assert.deepEqual(friendState.blocks, []);
  assert.deepEqual(
    friendState.groupBlocks.map((b) => b.member_id),
    [initial.me.id],
  );
});

test("changing OWNER_EMAIL cannot create another admin or promote an existing member", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "train-together-owner-test-"));
  const path = join(dir, "test.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { request, login, app } = await fixture(t, path);
  const owner = await login("mike@example.com");
  await request(
    "/invites",
    { name: "Jason", email: "jason@example.com" },
    owner,
  );
  for (const email of ["jason@example.com", "another@example.com"]) {
    assert.throws(
      () =>
        createApp({
          dbPath: path,
          production: false,
          emailMode: "development",
          ownerEmail: email,
        }),
      /existing admin/,
    );
  }
  const restarted = createApp({
    dbPath: path,
    production: false,
    emailMode: "development",
    ownerEmail: "MIKE@example.com",
  });
  restarted.locals.db.close();
  assert.equal(
    app.locals.db
      .prepare("SELECT COUNT(*) AS n FROM members WHERE role='owner'")
      .get().n,
    1,
  );
});

test("upgrading existing accounts preserves their roles, sessions, and active status", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "train-together-upgrade-test-"));
  const path = join(dir, "test.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE members(id INTEGER PRIMARY KEY,name TEXT NOT NULL,email TEXT UNIQUE NOT NULL,role TEXT NOT NULL CHECK(role IN ('owner','member')),joined INTEGER);
    CREATE TABLE sessions(token TEXT PRIMARY KEY,member_id INTEGER REFERENCES members(id),expires INTEGER NOT NULL);
    INSERT INTO members VALUES (1,'Mike','mike@example.com','owner',1),(2,'Jason','jason@example.com','member',2);
    INSERT INTO sessions VALUES ('existing-session',2,9999999999999);
  `);
  old.close();
  const { app, login, request } = await fixture(t, path);
  const accounts = app.locals.db
    .prepare(
      "SELECT id,role,joined,removed_at,access_version FROM members ORDER BY id",
    )
    .all();
  assert.deepEqual(
    accounts.map((row) => ({ ...row })),
    [
      { id: 1, role: "owner", joined: 1, removed_at: null, access_version: 0 },
      { id: 2, role: "member", joined: 2, removed_at: null, access_version: 0 },
    ],
  );
  assert.equal(
    app.locals.db
      .prepare("SELECT member_id FROM sessions WHERE token='existing-session'")
      .get().member_id,
    2,
  );
  const member = await login("jason@example.com");
  assert.equal(
    (await request("/state", undefined, member)).data.me.role,
    "member",
  );
});

test("upgrading a shared schedule gives each member a copy and keeps their workouts linked", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "train-together-upgrade-test-"));
  const path = join(dir, "test.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE members(id INTEGER PRIMARY KEY,name TEXT NOT NULL,email TEXT UNIQUE NOT NULL,role TEXT NOT NULL CHECK(role IN ('owner','member')),joined INTEGER);
    CREATE TABLE plans(key TEXT PRIMARY KEY,body TEXT NOT NULL);
    CREATE TABLE blocks(id INTEGER PRIMARY KEY,plan_key TEXT REFERENCES plans(key),start TEXT NOT NULL,end TEXT NOT NULL,weeks INTEGER NOT NULL);
    CREATE TABLE logs(member_id INTEGER REFERENCES members(id),date TEXT NOT NULL,block_id INTEGER REFERENCES blocks(id),day_id TEXT NOT NULL,body TEXT NOT NULL,completed INTEGER NOT NULL DEFAULT 0,revision INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(member_id,date));
    INSERT INTO members VALUES (1,'Mike','mike@example.com','owner',1),(2,'Jason','jason@example.com','member',2);
    INSERT INTO plans VALUES ('a@1','{}'),('b@1','{}');
    INSERT INTO blocks VALUES (1,'a@1','2026-10-26','2026-12-20',8),(2,'b@1','2026-12-21','2027-02-14',8);
    INSERT INTO logs VALUES (1,'2026-10-26',1,'monday','{}',1,1),(2,'2026-10-26',1,'monday','{}',1,1),(2,'2026-12-21',2,'monday','{}',1,1);
  `);
  old.close();
  const { app } = await fixture(t, path);
  const rows = app.locals.db
    .prepare(
      `SELECT b.member_id,b.plan_key,l.date FROM blocks b LEFT JOIN logs l
       ON l.block_id=b.id AND l.member_id=b.member_id ORDER BY b.member_id,b.start`,
    )
    .all();
  assert.deepEqual(
    rows.map((row) => Object.values(row)),
    [
      [1, "a@1", "2026-10-26"],
      [1, "b@1", null],
      [2, "a@1", "2026-10-26"],
      [2, "b@1", "2026-12-21"],
    ],
  );
});

test("an email finishing after revocation and re-invitation cannot restore the old sign-in code", async (t) => {
  const savedKey = process.env.RESEND_API_KEY;
  const savedFrom = process.env.EMAIL_FROM;
  process.env.RESEND_API_KEY = "test-only-key";
  process.env.EMAIL_FROM = "test@example.com";
  t.after(() => {
    if (savedKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = savedKey;
    if (savedFrom === undefined) delete process.env.EMAIL_FROM;
    else process.env.EMAIL_FROM = savedFrom;
  });
  const originalFetch = globalThis.fetch;
  const messages = [];
  let delayNextCode = false;
  let finishDelivery;
  let deliveryStarted;
  const started = new Promise((resolve) => {
    deliveryStarted = resolve;
  });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url !== "https://api.resend.com/emails")
      return originalFetch(url, options);
    const message = JSON.parse(options.body);
    messages.push(message);
    if (
      delayNextCode &&
      message.subject === "Your Train Together sign-in code"
    ) {
      delayNextCode = false;
      await new Promise((resolve) => {
        finishDelivery = resolve;
        deliveryStarted();
      });
    }
    return new Response("{}", { status: 200 });
  });
  const { app, request } = await fixture(t, ":memory:", {
    emailMode: "resend",
  });
  await request("/auth/send", { email: "mike@example.com" });
  const ownerCode = messages.at(-1).text.match(/\b\d{6}\b/)[0];
  const owner = (
    await request("/auth/verify", {
      email: "mike@example.com",
      code: ownerCode,
    })
  ).cookie;
  assert.ok(owner);
  assert.equal(
    (
      await request(
        "/invites",
        { name: "Jason", email: "jason@example.com" },
        owner,
      )
    ).status,
    200,
  );
  const memberId = app.locals.db
    .prepare("SELECT id FROM members WHERE email='jason@example.com'")
    .get().id;
  delayNextCode = true;
  const pending = request("/auth/send", { email: "jason@example.com" });
  await started;
  const staleCode = messages.at(-1).text.match(/\b\d{6}\b/)[0];
  try {
    assert.equal(
      (await request(`/members/${memberId}/revoke`, {}, owner)).status,
      200,
    );
    assert.equal(
      (
        await request(
          "/invites",
          { name: "Jason", email: "jason@example.com" },
          owner,
        )
      ).status,
      200,
    );
  } finally {
    finishDelivery();
  }
  assert.equal((await pending).status, 200);
  assert.equal(
    app.locals.db
      .prepare("SELECT * FROM challenges WHERE email='jason@example.com'")
      .get(),
    undefined,
  );
  assert.equal(
    (
      await request("/auth/verify", {
        email: "jason@example.com",
        code: staleCode,
      })
    ).status,
    400,
  );
});

test("each member can persist only their own valid color theme", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "train-together-theme-test-"));
  const path = join(dir, "test.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { request, login } = await fixture(t, path);
  assert.equal(
    (await request("/preferences", { theme: "ocean-mint" }, "", "PUT")).status,
    401,
  );
  const owner = await login("mike@example.com");
  await request(
    "/invites",
    { name: "Jason", email: "jason@example.com" },
    owner,
  );
  const jason = await login("jason@example.com");
  const ownerState = (await request("/state", undefined, owner)).data;
  assert.equal(
    (await request("/preferences", { theme: "porcelain-teal" }, jason, "PUT"))
      .status,
    200,
  );
  assert.equal(
    (
      await request(
        "/preferences",
        { theme: "forest-brass", member_id: ownerState.me.id },
        jason,
        "PUT",
      )
    ).status,
    400,
  );
  assert.equal(
    (await request("/preferences", { theme: "not-a-theme" }, jason, "PUT"))
      .status,
    400,
  );
  assert.equal(
    (
      await request(
        "/preferences",
        { theme: "ocean-mint" },
        jason,
        "PUT",
        "https://outside.example",
      )
    ).status,
    403,
  );
  assert.equal(
    (await request("/state", undefined, owner)).data.me.theme,
    "ember-sky",
  );
  const memberState = (await request("/state", undefined, jason)).data;
  assert.equal(memberState.me.theme, "porcelain-teal");
  assert.ok(memberState.members.every((member) => !("theme" in member)));
  const reopened = createApp({
    dbPath: path,
    production: false,
    emailMode: "development",
    ownerEmail: "mike@example.com",
  });
  assert.equal(
    reopened.locals.db
      .prepare("SELECT theme FROM members WHERE email='jason@example.com'")
      .get().theme,
    "porcelain-teal",
  );
  reopened.locals.db.close();
  await request(`/members/${memberState.me.id}/revoke`, {}, owner);
  assert.equal(
    (await request("/preferences", { theme: "ocean-mint" }, jason, "PUT"))
      .status,
    401,
  );
  assert.equal(
    (await request("/history?before=" + today(), undefined, jason)).status,
    401,
  );
});

test("previous sets use only earlier completed matching exercises from the signed-in member", async (t) => {
  const { request, login } = await fixture(t);
  const owner = await login("mike@example.com");
  await request(
    "/invites",
    { name: "Jason", email: "jason@example.com" },
    owner,
  );
  const jason = await login("jason@example.com");
  const monday = addDays(
    today(),
    -((new Date(today() + "T12:00:00Z").getUTCDay() + 6) % 7) - 14,
  );
  const friday = addDays(monday, 4);
  const nextMonday = addDays(monday, 7);
  const nextFriday = addDays(monday, 11);
  for (const cookie of [owner, jason])
    for (const block of [
      { planKey: "three-day-foundation@2", start: monday, weeks: 1 },
      { planKey: "three-day-foundation@3", start: nextMonday, weeks: 2 },
    ])
      assert.equal((await request("/blocks", block, cookie)).status, 200);
  const sets = [
    { weight: 120, reps: 12 },
    { weight: 115, reps: 10 },
    { weight: 110, reps: 8 },
  ];
  const save = (date, entries, cookie = owner) =>
    request(
      "/logs/" + date,
      { entries, completed: false, revision: 0 },
      cookie,
      "PUT",
    );
  assert.equal(
    (
      await save(monday, {
        "leg-press": { done: true, variant: "leg-press", sets },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await save(friday, {
        "leg-press": {
          done: true,
          variant: "landmine-squat",
          sets: sets.map(() => ({ weight: 50, reps: 10 })),
        },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await save(
        monday,
        {
          "leg-press": {
            done: true,
            variant: "leg-press",
            sets: sets.map(() => ({ weight: 240, reps: 8 })),
          },
        },
        jason,
      )
    ).status,
    200,
  );
  assert.equal(
    (await request("/history?before=invalid", undefined, owner)).status,
    400,
  );
  assert.deepEqual(
    (await request("/history?before=" + monday, undefined, owner)).data.history,
    {},
  );
  const history = (
    await request("/history?before=" + nextMonday, undefined, owner)
  ).data.history;
  assert.deepEqual(history["leg-press"], { date: monday, sets });
  assert.equal(history["leg-press-calf-raise"], undefined);
  assert.equal(history["lateral-raise"], undefined);
  assert.equal(history["landmine-squat"], undefined);
  assert.equal(
    (
      await request(
        "/history?before=" + nextMonday + "&member_id=1",
        undefined,
        jason,
      )
    ).data.history["leg-press"].sets[0].weight,
    240,
  );
  // Saving uncompleted prefills must not replace the latest performed exercise.
  assert.equal(
    (
      await save(nextMonday, {
        "leg-press": {
          done: false,
          variant: "leg-press",
          sets: sets.map(() => ({ weight: 999, reps: 9 })),
        },
      })
    ).status,
    200,
  );
  const fridayHistory = (
    await request("/history?before=" + nextFriday, undefined, owner)
  ).data.history;
  assert.deepEqual(fridayHistory["leg-press"], { date: monday, sets });
  assert.equal(fridayHistory["landmine-squat"].date, friday);
  assert.equal(fridayHistory["landmine-squat"].sets[0].weight, 50);
  assert.deepEqual(
    (
      await request(
        "/history?before=" + addDays(nextMonday, 1),
        undefined,
        owner,
      )
    ).data.history,
    {},
  );
  const targetPlan = (
    await request("/state", undefined, owner)
  ).data.plans.find((plan) => plan.version === 3);
  const changed = structuredClone(targetPlan);
  changed.id = "different-machine";
  changed.days[0].exercises[0].name = "Different Leg Machine";
  assert.equal((await request("/plans", changed, owner)).status, 200);
  assert.equal(
    (
      await request(
        "/blocks",
        {
          planKey: "different-machine@3",
          start: addDays(monday, 21),
          weeks: 1,
        },
        owner,
      )
    ).status,
    200,
  );
  assert.equal(
    (await request("/history?before=" + addDays(monday, 21), undefined, owner))
      .data.history["leg-press"],
    undefined,
  );
});

test("set links survive saving and reject flags that do not match the planned rows", async (t) => {
  const { request, login, app } = await fixture(t);
  const owner = await login("mike@example.com");
  const state = (await request("/state", undefined, owner)).data;
  const plan = state.plans[0];
  const date = addDays(
    today(),
    -((new Date(today() + "T12:00:00Z").getUTCDay() + 6) % 7),
  );
  await request(
    "/blocks",
    { planKey: `${plan.id}@${plan.version}`, start: date, weeks: 8 },
    owner,
  );
  const exercise = plan.days[0].exercises[0];
  const entry = {
    done: false,
    variant: exercise.id,
    sets: Array.from({ length: exercise.sets }, (_, index) => ({
      weight: index === 1 ? 45 : 50,
      reps: 10,
    })),
    setLinking: {
      enabled: true,
      independent: Array.from(
        { length: exercise.sets },
        (_, index) => index === 1,
      ),
    },
  };
  const body = {
    entries: { [exercise.id]: entry },
    completed: false,
    revision: 0,
  };
  assert.equal(
    (await request("/logs/" + date, body, owner, "PUT")).status,
    200,
  );
  const result = (await request("/state?week=" + date, undefined, owner)).data;
  assert.deepEqual(result.logs[0].body[exercise.id], entry);
  assert.deepEqual(
    JSON.parse(app.locals.db.prepare("SELECT body FROM logs").get().body)[
      exercise.id
    ],
    entry,
  );
  for (const independent of [
    [false],
    [true, ...entry.setLinking.independent.slice(1)],
  ]) {
    const invalid = {
      ...body,
      revision: 1,
      entries: {
        [exercise.id]: { ...entry, setLinking: { enabled: true, independent } },
      },
    };
    assert.equal(
      (await request("/logs/" + date, invalid, owner, "PUT")).status,
      400,
    );
  }
  const switchedOff = {
    ...entry,
    setLinking: { ...entry.setLinking, enabled: false },
  };
  assert.equal(
    (
      await request(
        "/logs/" + date,
        { ...body, revision: 1, entries: { [exercise.id]: switchedOff } },
        owner,
        "PUT",
      )
    ).status,
    200,
  );
  const saved = (await request("/state?week=" + date, undefined, owner)).data;
  assert.deepEqual(saved.logs[0].body[exercise.id], switchedOff);
});

test("future weights persist without allowing early exercise or workout completion", async (t) => {
  const { request, login } = await fixture(t);
  const owner = await login("mike@example.com");
  const plan = (await request("/state", undefined, owner)).data.plans[0];
  const nextMonday = addDays(
    today(),
    7 - ((new Date(today() + "T12:00:00Z").getUTCDay() + 6) % 7),
  );
  assert.equal(
    (
      await request(
        "/blocks",
        {
          planKey: `${plan.id}@${plan.version}`,
          start: nextMonday,
          weeks: 8,
        },
        owner,
      )
    ).status,
    200,
  );
  const exercise = plan.days.find((day) => day.weekday === 1).exercises[0];
  const entries = {
    [exercise.id]: {
      done: false,
      variant: exercise.id,
      sets: Array.from({ length: exercise.sets }, () => ({
        weight: 42.5,
        reps: 8,
      })),
      setLinking: {
        enabled: true,
        independent: Array(exercise.sets).fill(false),
      },
    },
  };
  const body = { entries, completed: false, revision: 0 };
  const path = `/logs/${nextMonday}`;
  assert.equal((await request(path, body, owner, "PUT")).status, 200);
  const otherDevice = await login("mike@example.com");
  const read = () =>
    request(`/state?week=${nextMonday}`, undefined, otherDevice);
  let saved = (await read()).data.logs[0];
  assert.deepEqual(saved.body, entries);
  assert.equal(saved.completed, 0);
  assert.equal(saved.revision, 1);
  assert.equal((await request(path, body, otherDevice, "PUT")).status, 409);
  for (const invalid of [
    { ...body, revision: 1, completed: true },
    {
      ...body,
      revision: 1,
      entries: { [exercise.id]: { ...entries[exercise.id], done: true } },
    },
  ]) {
    const result = await request(path, invalid, otherDevice, "PUT");
    assert.equal(result.status, 400);
    assert.match(result.data.error, /cannot be checked off yet/);
  }
  entries[exercise.id].sets[0].weight = 0;
  entries[exercise.id].setLinking.enabled = false;
  assert.equal(
    (await request(path, { ...body, revision: 1 }, otherDevice, "PUT")).status,
    200,
  );
  saved = (await read()).data.logs[0];
  assert.deepEqual(saved.body, entries);
  assert.equal(saved.revision, 2);
  assert.deepEqual(
    (
      await request(
        `/history?before=${addDays(nextMonday, 7)}`,
        undefined,
        owner,
      )
    ).data.history,
    {},
  );
  assert.equal(
    (await request(`/logs/${addDays(nextMonday, 1)}`, body, owner, "PUT"))
      .status,
    400,
  );
  assert.equal(
    (await request(`/logs/${addDays(nextMonday, 56)}`, body, owner, "PUT"))
      .status,
    400,
  );
});

test("a saved blank day carries later-recorded history into a one-click checkoff", async (t) => {
  const { request, login } = await fixture(t);
  const owner = await login("mike@example.com");
  const monday = addDays(
    today(),
    -((new Date(today() + "T12:00:00Z").getUTCDay() + 6) % 7) - 7,
  );
  const nextMonday = addDays(monday, 7);
  assert.equal(
    (
      await request(
        "/blocks",
        { planKey: "three-day-foundation@5", start: monday, weeks: 2 },
        owner,
      )
    ).status,
    200,
  );
  const plan = (await request("/state", undefined, owner)).data.plans.find(
    (plan) => plan.version === 5,
  );
  const exercise = plan.days[0].exercises[0];
  const save = (date, entries, revision = 0) =>
    request(
      "/logs/" + date,
      { entries, completed: false, revision },
      owner,
      "PUT",
    );
  assert.equal(
    (await save(nextMonday, { [exercise.id]: makeEntry(exercise) })).status,
    200,
  );
  const sets = [
    { weight: 120, reps: 12 },
    { weight: 115, reps: 10 },
    { weight: 110, reps: 8 },
  ];
  assert.equal(
    (
      await save(monday, {
        [exercise.id]: { done: true, variant: exercise.id, sets },
      })
    ).status,
    200,
  );
  const state = (await request("/state?week=" + nextMonday, undefined, owner))
    .data;
  const log = state.logs.find(
    (row) => row.date === nextMonday && row.member_id === state.me.id,
  );
  const history = (
    await request("/history?before=" + nextMonday, undefined, owner)
  ).data.history;
  const entry = resolveEntry(exercise, log.body[exercise.id], history);
  assert.deepEqual(entry.sets, sets);
  assert.equal(entry.done, false);
  assert.equal(
    (
      await save(
        nextMonday,
        { [exercise.id]: { ...entry, done: true } },
        log.revision,
      )
    ).status,
    200,
  );
  const reloaded = (
    await request("/state?week=" + nextMonday, undefined, owner)
  ).data.logs.find(
    (row) => row.date === nextMonday && row.member_id === state.me.id,
  );
  assert.deepEqual(reloaded.body[exercise.id].sets, sets);
  assert.equal(reloaded.body[exercise.id].done, true);
});
