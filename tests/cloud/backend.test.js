import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import pg from "pg";
import { createHostedHandler, hash } from "../../cloud/handler.js";
import { today, addDays } from "../../server/schema.js";

const connectionString = process.env.TT_TEST_DATABASE_URL;
if (
  !connectionString ||
  !new URL(connectionString).pathname.startsWith("/tt_test_")
)
  throw new Error(
    "Use an isolated database named tt_test_* via TT_TEST_DATABASE_URL.",
  );
const origin = "https://train.example.com";
const plan = JSON.parse(
  readFileSync(new URL("../../plans/foundation-v3.json", import.meta.url)),
);
const planKey = `${plan.id}@${plan.version}`;
const previousMonday = addDays(
  today(),
  -((new Date(`${today()}T12:00:00Z`).getUTCDay() + 6) % 7) - 7,
);

async function fixture(t) {
  const db = new pg.Pool({ connectionString });
  t.after(() => db.end());
  const run = (file) => db.query(readFileSync(`supabase/${file}`, "utf8"));
  await db.query(
    "drop schema if exists tt_private cascade; drop function if exists public.tt_rpc(text,jsonb,text,text)",
  );
  for (const role of ["anon", "authenticated", "service_role"]) {
    await db.query(
      `do $$ begin if not exists(select from pg_roles where rolname='${role}') then create role ${role} ${role === "service_role" ? "bypassrls" : ""}; end if; end $$`,
    );
  }
  for (const file of readdirSync("supabase/migrations").sort())
    await run(`migrations/${file}`);
  const rpc = async (action, payload = {}, session = "", ip = "") => {
    const client = await db.connect();
    try {
      await client.query("set role service_role");
      return (
        await client.query("select public.tt_rpc($1,$2,$3,$4) as result", [
          action,
          payload,
          session,
          ip,
        ])
      ).rows[0].result;
    } finally {
      await client.query("reset role");
      client.release();
    }
  };
  const mail = [];
  let onMail;
  const options = {
    rpc,
    ownerEmail: "mike@example.com",
    origin,
    sendEmail: async (email, subject, text) => {
      mail.push({ email, subject, text });
      await onMail?.({ email, subject, text });
    },
  };
  const handler = createHostedHandler(options);
  async function request(
    path,
    body,
    token,
    method = body ? "POST" : "GET",
    from = origin,
  ) {
    // Send the block the app would be showing, unless the test chooses one.
    if (method === "PUT" && path.startsWith("/logs/"))
      body = {
        blockId: await shownBlock(path.slice(6), token),
        ...body,
      };
    const r = await handler(
      new Request(
        `https://example.supabase.co/functions/v1/train-together${path}`,
        {
          method,
          headers: {
            Origin: from,
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        },
      ),
    );
    return {
      status: r.status,
      data: r.status === 204 ? null : await r.json(),
      headers: r.headers,
    };
  }
  const shownBlock = async (date, token) =>
    (await request("/state", undefined, token)).data.blocks.find(
      (b) => b.start <= date && b.end >= date,
    )?.id;
  const send = async (email) => {
    const result = await request("/auth/send", { email });
    assert.equal(result.status, 200, JSON.stringify(result));
    return mail
      .findLast((m) => m.email === email)
      ?.text.match(/code is (\d{6})/)?.[1];
  };
  const login = async (email) => {
    const code = await send(email);
    const result = await request("/auth/verify", { email, code });
    assert.equal(result.status, 200, JSON.stringify(result));
    return result.data.token;
  };
  const invite = async (token, name = "Jason", email = "jason@example.com") => {
    const result = await request("/invites", { name, email }, token);
    assert.equal(result.status, 200, JSON.stringify(result));
  };
  return {
    db,
    run,
    rpc,
    request,
    mail,
    login,
    invite,
    send,
    options,
    onMail: (fn) => {
      onMail = fn;
    },
  };
}

test("rule migrations can be undone and applied again", async (t) => {
  const { db, run } = await fixture(t);
  const definition = async () =>
    (
      await db.query(
        "select pg_get_functiondef('public.tt_rpc(text,jsonb,text,text)'::regprocedure) as body",
      )
    ).rows[0].body;
  const migrated = await definition();
  await run("operations/undo_personal_plans.sql");
  const shared = await definition();
  assert.match(shared, /members, plans, and training blocks/);
  await run("operations/undo_complete_with_skipped_exercises.sql");
  assert.match(await definition(), /Check off each exercise before/);
  await run("migrations/20261231120000_complete_with_skipped_exercises.sql");
  assert.equal(await definition(), shared);
  await run("operations/undo_switch_plans.sql");
  assert.match(await definition(), /block overlaps an existing/);
  assert.match(await definition(), /blockId/);
  await run("migrations/20261231180000_switch_plans.sql");
  await run("migrations/20270101120000_personal_plans.sql");
  assert.equal(await definition(), migrated);
});

test("each member gets a copy of the shared schedule, which can be undone until someone switches", async (t) => {
  const { db, run, login, invite, request } = await fixture(t);
  const admin = await login("mike@example.com");
  await invite(admin);
  await login("jason@example.com");
  await invite(admin, "Friend", "friend@example.com");
  await db.query(
    "update tt_private.members set removed_at=1 where name='Friend'",
  );
  await run("operations/undo_personal_plans.sql");
  await db.query(`
    insert into tt_private.blocks(plan_key,start,"end",weeks) values
      ('three-day-foundation@4','2026-10-26','2026-12-20',8),
      ('three-day-foundation@5','2026-12-21','2027-02-14',8);
    insert into tt_private.logs
      select m.id,b.start,b.id,'monday','{}',1,3 from tt_private.members m, tt_private.blocks b`);
  const workouts = async () =>
    (
      await db.query(
        `select l.*,b.plan_key from tt_private.logs l join tt_private.blocks b on b.id=l.block_id
         order by l.member_id,l.date`,
      )
    ).rows;
  const shared = await workouts();
  await run("migrations/20270101120000_personal_plans.sql");
  const personal = await workouts();
  const withoutBlock = ({ block_id, ...log }) => log;
  assert.deepEqual(personal.map(withoutBlock), shared.map(withoutBlock));
  assert.deepEqual(personal.slice(0, 2), shared.slice(0, 2));
  assert.equal(new Set(personal.map((log) => log.block_id)).size, 6);
  assert.deepEqual(
    (
      await db.query(
        `select distinct l.member_id from tt_private.logs l join tt_private.blocks b
         on b.id=l.block_id and b.member_id=l.member_id order by 1`,
      )
    ).rows.map((row) => row.member_id),
    [1, 2, 3],
  );
  let owner = await login("mike@example.com");
  const openPage = (await request("/state", undefined, owner)).data.blocks;
  await run("operations/undo_personal_plans.sql");
  const undone = await workouts();
  assert.deepEqual(undone.map(withoutBlock), shared.map(withoutBlock));
  assert.equal(new Set(undone.map((log) => log.block_id)).size, 2);
  const emptyWeek = { planKey, start: "2030-01-07", weeks: 1 };
  assert.equal((await request("/blocks", emptyWeek, owner)).status, 401);
  owner = await login("mike@example.com");
  const staleSwitch = await request(
    "/blocks",
    {
      planKey,
      start: "2027-02-01",
      weeks: 1,
      replaces: [openPage[1].id],
    },
    owner,
  );
  assert.equal(staleSwitch.status, 409);
  await run("migrations/20270101120000_personal_plans.sql");
  await assert.rejects(
    db.query(
      `update tt_private.logs set block_id=(select min(id) from tt_private.blocks where member_id=1)
       where member_id=2`,
    ),
    /logs_member_block_fkey/,
  );
  const week = (await request("/state?week=2026-12-21", undefined, owner)).data;
  assert.deepEqual(week.groupBlocks.map((b) => b.member_id).sort(), [1, 2]);
  await invite(owner, "New", "new@example.com");
  const newcomer = await login("new@example.com");
  assert.deepEqual(
    (await request("/state", undefined, newcomer)).data.blocks,
    [],
  );
  const jason = await login("jason@example.com");
  assert.equal((await request("/blocks", emptyWeek, jason)).status, 200);
  await assert.rejects(
    run("operations/undo_personal_plans.sql"),
    /block the admin does not/,
  );
  assert.deepEqual(
    (await workouts()).map(withoutBlock),
    shared.map(withoutBlock),
  );
});

test("version 5 migration preserves saved workouts and pinned blocks while new blocks require three sets", async (t) => {
  const f = await fixture(t);
  const owner = await f.login("mike@example.com");
  const current = JSON.parse(
    readFileSync(new URL("../../plans/foundation-v5.json", import.meta.url)),
  );
  const previous = JSON.parse(
    readFileSync(new URL("../../plans/foundation-v4.json", import.meta.url)),
  );
  await f.db.query("delete from tt_private.plans where key=$1", [
    `${current.id}@5`,
  ]);
  const oldMonday = addDays(previousMonday, -7);
  assert.equal(
    (
      await f.request(
        "/blocks",
        { planKey: `${previous.id}@4`, start: oldMonday, weeks: 1 },
        owner,
      )
    ).status,
    200,
  );
  const oldFriday = addDays(oldMonday, 4);
  const fridayEntries = (p) =>
    Object.fromEntries(
      p.days
        .find((day) => day.id === "friday")
        .exercises.map((exercise) => {
          const variant = exercise.substitutions[0] ?? exercise;
          return [
            exercise.id,
            {
              done: true,
              variant: variant.id,
              sets: Array.from({ length: variant.sets }, () => ({
                weight: 40,
                reps: 10,
              })),
            },
          ];
        }),
    );
  const oldEntries = fridayEntries(previous);
  assert.equal(
    (
      await f.request(
        `/logs/${oldFriday}`,
        { entries: oldEntries, completed: true, revision: 0 },
        owner,
        "PUT",
      )
    ).status,
    200,
  );
  const oldPlans = (
    await f.db.query("select * from tt_private.plans order by key")
  ).rows;
  const oldBlocks = (await f.db.query("select * from tt_private.blocks")).rows;
  const oldLogs = (await f.db.query("select * from tt_private.logs")).rows;
  await f.db.query(
    readFileSync(
      new URL(
        "../../supabase/migrations/20261026142133_foundation_v5.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  assert.deepEqual(
    (
      await f.db.query(
        "select * from tt_private.plans where key<>$1 order by key",
        [`${current.id}@5`],
      )
    ).rows,
    oldPlans,
  );
  assert.deepEqual(
    (await f.db.query("select * from tt_private.blocks")).rows,
    oldBlocks,
  );
  assert.deepEqual(
    (await f.db.query("select * from tt_private.logs")).rows,
    oldLogs,
  );
  const state = (await f.request("/state", undefined, owner)).data;
  assert.equal(state.plans.length, 5);
  for (const seeded of state.plans) {
    assert.deepEqual(
      seeded,
      JSON.parse(
        readFileSync(
          new URL(
            `../../plans/foundation-v${seeded.version}.json`,
            import.meta.url,
          ),
        ),
      ),
    );
  }
  assert.equal(
    (await f.request("/plans", { ...current, description: "Overwrite" }, owner))
      .status,
    409,
  );
  assert.equal(
    (
      await f.request(
        "/blocks",
        { planKey: `${current.id}@5`, start: oldMonday, weeks: 1 },
        owner,
      )
    ).status,
    409,
  );
  assert.equal(
    (
      await f.request(
        "/blocks",
        { planKey: `${current.id}@5`, start: previousMonday, weeks: 1 },
        owner,
      )
    ).status,
    200,
  );
  const newFriday = addDays(previousMonday, 4);
  assert.equal(
    (
      await f.request(
        `/logs/${newFriday}`,
        { entries: oldEntries, completed: true, revision: 0 },
        owner,
        "PUT",
      )
    ).status,
    400,
  );
  const newEntries = fridayEntries(current);
  assert.equal(
    (
      await f.request(
        `/logs/${newFriday}`,
        { entries: newEntries, completed: true, revision: 0 },
        owner,
        "PUT",
      )
    ).status,
    200,
  );
  const history = (
    await f.request(`/history?before=${newFriday}`, undefined, owner)
  ).data.history;
  assert.deepEqual(
    history["landmine-squat"].sets,
    oldEntries["leg-press"].sets,
  );
  assert.equal(history["leg-curl"].sets.length, 2);
  assert.deepEqual(
    (await f.request(`/state?week=${oldMonday}`, undefined, owner)).data.logs[0]
      .body,
    oldEntries,
  );
  assert.deepEqual(
    (await f.request(`/state?week=${previousMonday}`, undefined, owner)).data
      .logs[0].body,
    newEntries,
  );
});

test("the requested active-block upgrade preserves recorded sets and leaves saved workouts editable", async (t) => {
  const f = await fixture(t);
  const owner = await f.login("mike@example.com");
  const previous = JSON.parse(
    readFileSync(new URL("../../plans/foundation-v4.json", import.meta.url)),
  );
  const operation = readFileSync(
    new URL(
      "../../supabase/operations/activate_foundation_v5.sql",
      import.meta.url,
    ),
    "utf8",
  );
  for (const block of [
    { planKey: "three-day-foundation@3", start: "2026-10-19", weeks: 1 },
    { planKey: "three-day-foundation@4", start: "2026-10-26", weeks: 8 },
  ])
    assert.equal((await f.request("/blocks", block, owner)).status, 200);
  const historyBody = {
    biceps: {
      variant: "biceps",
      done: true,
      sets: [
        { weight: 20, reps: 10 },
        { weight: 25, reps: 8 },
      ],
    },
  };
  await f.db.query(
    `insert into tt_private.logs(member_id,date,block_id,day_id,body,completed,revision)
    select 1,'2026-10-21',id,'wednesday',$1,0,2 from tt_private.blocks where start='2026-10-19'`,
    [historyBody],
  );
  for (const [index, day] of previous.days.entries()) {
    const entries = Object.fromEntries(
      day.exercises.map((exercise, position) => {
        const variant = exercise.substitutions[0] ?? exercise;
        return [
          exercise.id,
          {
            variant: variant.id,
            done: index === 0,
            sets: Array.from({ length: variant.sets }, (_, set) => ({
              weight: 40 + set * 5,
              reps: 10 - set,
            })),
            ...(position % 2 === 0
              ? {
                  setLinking: {
                    enabled: true,
                    independent: Array.from(
                      { length: variant.sets },
                      (_, set) => set > 0,
                    ),
                  },
                }
              : {}),
          },
        ];
      }),
    );
    await f.db.query(
      `insert into tt_private.logs(member_id,date,block_id,day_id,body,completed,revision)
      select 1,$1,id,$2,$3,$4,7 from tt_private.blocks where start='2026-10-26'`,
      [addDays("2026-10-26", index * 2), day.id, entries, index === 0 ? 1 : 0],
    );
  }
  const before = (
    await f.db.query("select * from tt_private.logs order by date")
  ).rows;
  const oldPlans = (
    await f.db.query("select * from tt_private.plans order by key")
  ).rows;
  // Reject a different routine before touching the block or any saved sets.
  await f.db.query(
    "update tt_private.plans set body=jsonb_set(body,'{days,0,exercises,0,reps}','\"1\"') where key='three-day-foundation@5'",
  );
  await assert.rejects(
    f.db.query(operation),
    /must preserve the existing exercises/,
  );
  assert.deepEqual(
    (await f.db.query("select * from tt_private.logs order by date")).rows,
    before,
  );
  await f.db.query(
    "update tt_private.plans set body=$1 where key='three-day-foundation@5'",
    [oldPlans.find((p) => p.key.endsWith("@5")).body],
  );
  await f.db.query(operation);
  const after = (
    await f.db.query("select * from tt_private.logs order by date")
  ).rows;
  assert.deepEqual(after[0], before[0]);
  assert.deepEqual(
    (await f.db.query("select * from tt_private.plans order by key")).rows,
    oldPlans,
  );
  const blocks = (
    await f.db.query("select plan_key from tt_private.blocks order by start")
  ).rows;
  assert.deepEqual(
    blocks.map((b) => b.plan_key),
    ["three-day-foundation@3", "three-day-foundation@5"],
  );
  for (let index = 1; index < after.length; index++) {
    const oldLog = before[index],
      newLog = after[index];
    assert.equal(newLog.revision, oldLog.revision + 1);
    assert.equal(newLog.completed, 0);
    assert.deepEqual(Object.keys(newLog.body), Object.keys(oldLog.body));
    for (const [id, oldEntry] of Object.entries(oldLog.body)) {
      const updated = newLog.body[id];
      assert.equal(updated.variant, oldEntry.variant);
      assert.equal(updated.sets.length, 3);
      assert.deepEqual(
        updated.sets.slice(0, oldEntry.sets.length),
        oldEntry.sets,
      );
      if (oldEntry.sets.length < 3) {
        assert.deepEqual(updated.sets[2], { weight: null, reps: null });
        assert.equal(updated.done, false);
      } else assert.deepEqual(updated, oldEntry);
      if (oldEntry.setLinking) {
        assert.equal(updated.setLinking.enabled, oldEntry.setLinking.enabled);
        assert.deepEqual(
          updated.setLinking.independent.slice(0, oldEntry.sets.length),
          oldEntry.setLinking.independent,
        );
        assert.equal(updated.setLinking.independent.length, 3);
      }
    }
  }
  await f.db.query(operation);
  assert.deepEqual(
    (await f.db.query("select * from tt_private.logs order by date")).rows,
    after,
  );
  const monday = after[1];
  assert.equal(
    (
      await f.request(
        "/logs/2026-10-26",
        { entries: monday.body, completed: false, revision: 7 },
        owner,
        "PUT",
      )
    ).status,
    409,
  );
  assert.equal(
    (
      await f.request(
        "/logs/2026-10-26",
        { entries: monday.body, completed: false, revision: 8 },
        owner,
        "PUT",
      )
    ).status,
    200,
  );
  const saved = (
    await f.request("/state?week=2026-10-26", undefined, owner)
  ).data.logs.find((log) => log.day_id === "monday");
  assert.deepEqual(saved.body, monday.body);
  assert.equal(saved.revision, 9);
});

test("hosted authentication, one admin, invitation-only access, CORS, and single-use codes", async (t) => {
  const f = await fixture(t);
  assert.deepEqual((await f.request("/status")).data, {
    emailMode: "resend",
    setup: false,
    today: today(),
  });
  assert.equal(
    (await f.request("/setup", { email: "bad@example.com" })).status,
    404,
  );
  assert.equal((await f.request("/state")).status, 401);
  assert.equal(
    (await f.request("/bootstrap", { email: "bad@example.com" })).status,
    404,
  );
  assert.equal(
    (await f.request("/auth/send", { email: "outside@example.com" })).status,
    200,
  );
  assert.equal(f.mail.length, 0);
  const owner = await f.login("mike@example.com");
  assert.equal(owner.length, 64);
  assert.equal(
    (
      await f.request(
        "/invites",
        { name: "Jason", email: "jason@example.com" },
        owner,
        "POST",
        "https://evil.example",
      )
    ).status,
    403,
  );
  const preflight = await f.request("/state", undefined, undefined, "OPTIONS");
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
  await f.invite(owner);
  assert.match(f.mail.at(-1).text, /https:\/\/train.example.com\//);
  const code = await f.send("jason@example.com");
  const member = (
    await f.request("/auth/verify", { email: "jason@example.com", code })
  ).data.token;
  assert.equal(
    (await f.request("/auth/verify", { email: "jason@example.com", code }))
      .status,
    400,
  );
  assert.equal(
    (
      await f.request(
        "/invites",
        { name: "No", email: "no@example.com" },
        member,
      )
    ).status,
    403,
  );
  const state = (await f.request("/state", undefined, member)).data;
  assert.equal(state.me.role, "member");
  assert.ok(state.members.every((m) => !("email" in m)));
  assert.equal(state.plans.length, 5);
  assert.equal((await f.request("/members/1/revoke", {}, owner)).status, 403);
  assert.equal(
    (await f.rpc("bootstrap", { email: "jason@example.com" })).status,
    503,
  );
  await f.request("/auth/logout", {}, member);
  assert.equal((await f.request("/state", undefined, member)).status, 401);
  const saved = (await f.db.query("select token from tt_private.sessions"))
    .rows;
  assert.equal(saved[0].token, await hash(owner));
  assert.ok(saved.every((s) => s.token !== owner));
});

test("database permissions deny anonymous and authenticated direct access", async (t) => {
  const f = await fixture(t);
  const client = await f.db.connect();
  try {
    for (const role of ["anon", "authenticated"]) {
      await client.query(`set role ${role}`);
      await assert.rejects(
        client.query(
          "select public.tt_rpc('bootstrap','{\"email\":\"intruder@example.com\"}')",
        ),
        /permission denied/,
      );
      await assert.rejects(
        client.query("select * from tt_private.members"),
        /permission denied/,
      );
      await client.query("reset role");
    }
    await client.query("set role service_role");
    const r = await client.query("select public.tt_rpc('status') as result");
    assert.equal(r.rows[0].result.status, 200);
    await client.query("reset role");
    const rls = await client.query(
      "select relrowsecurity from pg_class join pg_namespace n on n.oid=relnamespace where n.nspname='tt_private' and relkind='r'",
    );
    assert.ok(rls.rows.every((r) => r.relrowsecurity));
  } finally {
    await client.query("reset role");
    client.release();
  }
});

test("failed codes commit their attempt counts and expired codes cannot sign in", async (t) => {
  const f = await fixture(t);
  const code = await f.send("mike@example.com");
  for (let i = 0; i < 5; i++)
    assert.equal(
      (
        await f.request("/auth/verify", {
          email: "mike@example.com",
          code: "000000",
        })
      ).status,
      400,
    );
  assert.equal(
    (await f.request("/auth/verify", { email: "mike@example.com", code }))
      .status,
    400,
  );
  assert.equal(
    (await f.db.query("select attempts from tt_private.challenges")).rows[0]
      .attempts,
    6,
  );
  const newCode = await f.send("mike@example.com");
  await f.db.query("update tt_private.challenges set expires=0");
  assert.equal(
    (
      await f.request("/auth/verify", {
        email: "mike@example.com",
        code: newCode,
      })
    ).status,
    400,
  );
  await f.send("mike@example.com");
  assert.equal(
    (await f.request("/auth/send", { email: "mike@example.com" })).status,
    429,
  );
});

test("revocation invalidates sessions and pending codes, including delayed email delivery", async (t) => {
  const f = await fixture(t);
  const owner = await f.login("mike@example.com");
  await f.invite(owner);
  const member = await f.login("jason@example.com");
  const code = await f.send("jason@example.com");
  await f.request("/members/2/revoke", {}, owner);
  assert.equal((await f.request("/state", undefined, member)).status, 401);
  assert.equal(
    (await f.request("/auth/verify", { email: "jason@example.com", code }))
      .status,
    400,
  );
  await f.invite(owner);
  assert.equal((await f.request("/state", undefined, member)).status, 401);
  f.onMail(async ({ email, subject }) => {
    if (email === "jason@example.com" && subject.includes("code")) {
      await f.request("/members/2/revoke", {}, owner);
      await f.invite(owner);
    }
  });
  const delayed = await f.send("jason@example.com");
  assert.equal(
    (
      await f.request("/auth/verify", {
        email: "jason@example.com",
        code: delayed,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await f.db.query(
        "select count(*)::int n from tt_private.challenges where email='jason@example.com'",
      )
    ).rows[0].n,
    0,
  );
});

test("email failures do not grant access or install a code; stale invitation delivery cannot reactivate a revoked member", async (t) => {
  const f = await fixture(t);
  const owner = await f.login("mike@example.com");
  f.onMail(() => {
    throw Object.assign(new Error("Email delivery failed."), { status: 502 });
  });
  assert.equal(
    (
      await f.request(
        "/invites",
        { name: "Jason", email: "jason@example.com" },
        owner,
      )
    ).status,
    502,
  );
  assert.equal(
    (await f.db.query("select count(*)::int n from tt_private.members")).rows[0]
      .n,
    1,
  );
  assert.equal(
    (await f.request("/auth/send", { email: "mike@example.com" })).status,
    502,
  );
  assert.equal(
    (await f.db.query("select count(*)::int n from tt_private.challenges"))
      .rows[0].n,
    0,
  );
  f.onMail(undefined);
  await f.invite(owner);
  await f.request("/members/2/revoke", {}, owner);
  f.onMail(async () => {
    await f.request("/members/2/revoke", {}, owner);
  });
  assert.equal(
    (
      await f.request(
        "/invites",
        { name: "Jason", email: "jason@example.com" },
        owner,
      )
    ).status,
    409,
  );
  assert.ok(
    (await f.db.query("select removed_at from tt_private.members where id=2"))
      .rows[0].removed_at,
  );
});

test("workouts persist across devices with privacy, atomic revisions, history, themes, and plan validation", async (t) => {
  const f = await fixture(t);
  const owner = await f.login("mike@example.com");
  await f.invite(owner);
  const member = await f.login("jason@example.com");
  const block = { planKey, start: previousMonday, weeks: 8 };
  const mobile = await f.login("jason@example.com");
  assert.notEqual(member, mobile);
  assert.equal((await f.request("/blocks", block, member)).status, 200);
  const concurrentBlocks = await Promise.all([
    f.request("/blocks", block, owner),
    f.request("/blocks", block, owner),
  ]);
  assert.deepEqual(concurrentBlocks.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await f.request("/plans", plan, owner)).status, 409);
  assert.equal(
    (await f.request("/preferences", { theme: "ocean" }, member, "PUT")).status,
    400,
  );
  assert.equal(
    (
      await f.request(
        "/preferences",
        { theme: "ember-sky", member_id: 1 },
        member,
        "PUT",
      )
    ).status,
    400,
  );
  assert.equal(
    (await f.request("/preferences", { theme: "ember-sky" }, member, "PUT"))
      .status,
    200,
  );
  const day = plan.days.find((d) => d.weekday === 1);
  const entries = Object.fromEntries(
    day.exercises.map((e) => [
      e.id,
      {
        done: true,
        variant: e.id,
        sets: Array.from({ length: e.sets }, () => ({ weight: 20, reps: 12 })),
        setLinking: { enabled: true, independent: Array(e.sets).fill(false) },
      },
    ]),
  );
  const body = { revision: 0, entries, completed: true };
  const concurrentLogs = await Promise.all([
    f.request(`/logs/${previousMonday}`, body, member, "PUT"),
    f.request(`/logs/${previousMonday}`, body, mobile, "PUT"),
  ]);
  assert.deepEqual(
    concurrentLogs.map((r) => r.status).sort(),
    [200, 409],
    JSON.stringify(concurrentLogs),
  );
  assert.equal(
    (
      await f.request(
        `/logs/${previousMonday}`,
        { ...body, revision: 1 },
        owner,
        "PUT",
      )
    ).status,
    409,
  );
  assert.equal(
    (await f.request(`/logs/${previousMonday}`, body, owner, "PUT")).status,
    200,
  );
  const memberState = (
    await f.request(`/state?week=${previousMonday}`, undefined, member)
  ).data;
  assert.equal(memberState.logs.find((l) => l.member_id === 2).revision, 1);
  assert.equal(memberState.logs.find((l) => l.member_id === 1).body, undefined);
  const mobileState = (
    await f.request(`/state?week=${previousMonday}`, undefined, mobile)
  ).data;
  assert.equal(mobileState.me.id, memberState.me.id);
  assert.deepEqual(mobileState.logs, memberState.logs);
  const history = (
    await f.request(
      `/history?before=${addDays(previousMonday, 7)}`,
      undefined,
      member,
    )
  ).data.history;
  assert.equal(history[day.exercises[0].id].sets[0].weight, 20);
  const nothingDone = structuredClone(body);
  for (const entry of Object.values(nothingDone.entries)) entry.done = false;
  const firstId = day.exercises[0].id;
  const skipped = {
    ...body,
    entries: { ...nothingDone.entries, [firstId]: entries[firstId] },
  };
  const saveOwner = (log) =>
    f.request(`/logs/${previousMonday}`, log, owner, "PUT");
  const ownerCompleted = async () =>
    (
      await f.request(`/state?week=${previousMonday}`, undefined, owner)
    ).data.logs.find((l) => l.member_id === 1).completed;
  assert.equal(
    (await saveOwner({ ...nothingDone, completed: false, revision: 1 })).status,
    200,
  );
  assert.equal(await ownerCompleted(), 0);
  assert.equal((await saveOwner({ ...skipped, revision: 2 })).status, 200);
  assert.equal(await ownerCompleted(), 1);
  for (const entries of [nothingDone.entries, {}]) {
    const result = await saveOwner({ ...skipped, entries, revision: 3 });
    assert.equal(result.status, 400);
    assert.match(result.data.error, /at least one exercise/);
  }
  const invalid = structuredClone(body);
  invalid.revision = 1;
  invalid.entries[day.exercises[0].id].sets.pop();
  assert.equal(
    (await f.request(`/logs/${previousMonday}`, invalid, member, "PUT")).status,
    400,
  );
  const links = structuredClone(body);
  links.revision = 1;
  links.entries[day.exercises[0].id].setLinking.independent[0] = true;
  assert.equal(
    (await f.request(`/logs/${previousMonday}`, links, member, "PUT")).status,
    400,
  );
  assert.equal(
    (
      await f.request(
        `/logs/${addDays(previousMonday, 1)}`,
        body,
        member,
        "PUT",
      )
    ).status,
    400,
  );
  assert.equal(
    (await f.request(`/logs/${addDays(today(), 1)}`, body, member, "PUT"))
      .status,
    400,
  );
  assert.equal((await f.request("/auth/logout", {}, mobile)).status, 200);
  assert.equal((await f.request("/state", undefined, mobile)).status, 401);
  assert.equal((await f.request("/state", undefined, member)).status, 200);
  await f.request("/members/2/revoke", {}, owner);
  await f.invite(owner);
  const rejoined = await f.login("jason@example.com");
  const reopened = (
    await f.request(`/state?week=${previousMonday}`, undefined, rejoined)
  ).data;
  assert.deepEqual(reopened.logs.find((l) => l.member_id === 2).body, entries);
});

test("switching plans keeps earlier workouts and clears what was planned after the switch", async (t) => {
  const { db, request, login, invite } = await fixture(t);
  const owner = await login("mike@example.com");
  await invite(owner);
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
  await db.query("insert into tt_private.logs values(1,$1,1,'today',$2,0,1)", [
    today(),
    { any: { done: true } },
  ]);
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
    (
      await db.query(
        `select plan_key,start::text,"end"::text,weeks from tt_private.blocks where member_id=1 order by start`,
      )
    ).rows,
    expectedBlocks,
  );
  assert.deepEqual(
    (
      await db.query(
        "select date::text from tt_private.logs where member_id=1 order by date",
      )
    ).rows.map((log) => log.date),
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

test("future plans save across devices while early completion remains blocked", async (t) => {
  const f = await fixture(t);
  const owner = await f.login("mike@example.com");
  await f.invite(owner);
  const member = await f.login("jason@example.com");
  const otherDevice = await f.login("jason@example.com");
  const nextMonday = addDays(
    today(),
    7 - ((new Date(today() + "T12:00:00Z").getUTCDay() + 6) % 7),
  );
  assert.equal(
    (
      await f.request(
        "/blocks",
        { planKey, start: nextMonday, weeks: 8 },
        member,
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
  assert.equal((await f.request(path, body, member, "PUT")).status, 200);
  const read = () =>
    f.request(`/state?week=${nextMonday}`, undefined, otherDevice);
  let saved = (await read()).data.logs[0];
  assert.deepEqual(saved.body, entries);
  assert.equal(saved.completed, 0);
  assert.equal(saved.revision, 1);
  assert.equal((await f.request(path, body, otherDevice, "PUT")).status, 409);
  for (const invalid of [
    { ...body, revision: 1, completed: true },
    {
      ...body,
      revision: 1,
      entries: { [exercise.id]: { ...entries[exercise.id], done: true } },
    },
  ]) {
    const result = await f.request(path, invalid, otherDevice, "PUT");
    assert.equal(result.status, 400);
    assert.match(result.data.error, /cannot be checked off yet/);
  }
  entries[exercise.id].sets[0].weight = 0;
  entries[exercise.id].setLinking.enabled = false;
  assert.equal(
    (await f.request(path, { ...body, revision: 1 }, otherDevice, "PUT"))
      .status,
    200,
  );
  saved = (await read()).data.logs[0];
  assert.deepEqual(saved.body, entries);
  assert.equal(saved.revision, 2);
  assert.deepEqual(
    (
      await f.request(
        `/history?before=${addDays(nextMonday, 7)}`,
        undefined,
        member,
      )
    ).data.history,
    {},
  );
  assert.equal(
    (await f.request(`/logs/${addDays(nextMonday, 1)}`, body, member, "PUT"))
      .status,
    400,
  );
  assert.equal(
    (await f.request(`/logs/${addDays(nextMonday, 56)}`, body, member, "PUT"))
      .status,
    400,
  );
  const permissions = (
    await f.db.query(
      "select prosecdef, has_function_privilege('anon',oid,'execute') as anon_access, has_function_privilege('authenticated',oid,'execute') as member_access from pg_proc where oid='public.tt_rpc(text,jsonb,text,text)'::regprocedure",
    )
  ).rows[0];
  assert.deepEqual(permissions, {
    prosecdef: false,
    anon_access: false,
    member_access: false,
  });
});
