const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const { test, before, after, beforeEach } = require("node:test");
const fs = require("node:fs");

let testEnv;
const PROJECT_ID = process.env.GCP_PROJECT || "demo-no-project";
const ALICE_UID = "alice_trader_01";
const BOB_UID = "bob_trader_02";
const EMAIL_KEY = "singhkutta835_gmail_com";

const [emulatorHost, emulatorPortStr] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8085").split(":");
const emulatorPort = parseInt(emulatorPortStr, 10);

before(async () => {
  const rules = fs.readFileSync("./firestore.rules", "utf8");
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules,
      host: emulatorHost,
      port: emulatorPort,
    },
  });
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

beforeEach(async () => {
  if (testEnv) {
    await testEnv.clearFirestore();
  }
});

test("Unauthenticated users cannot read or write profiles, workspaces, or datasets", async () => {
  const unauthDb = testEnv.unauthenticatedContext().firestore();
  const past = new Date(Date.now() - 1000);

  await assertFails(unauthDb.collection("users").doc(ALICE_UID).get());
  await assertFails(
    unauthDb.collection("users").doc(ALICE_UID).set({
      userId: ALICE_UID,
      email: "trader@example.com",
      name: "Trader",
      age: 25,
      createdAt: past,
      updatedAt: past,
    })
  );
  await assertFails(
    unauthDb.collection("users").doc(ALICE_UID).collection("workspaces").doc(EMAIL_KEY).get()
  );
  await assertFails(
    unauthDb.collection("users").doc(ALICE_UID).collection("datasets").doc(EMAIL_KEY).get()
  );
});

test("Authenticated owner: valid UserProfile and TraderProfile create & update succeed", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const created = new Date(Date.now() - 5000);

  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).set({
      userId: ALICE_UID,
      email: "singhkutta835@gmail.com",
      name: "Arjun Singh",
      age: 27,
      createdAt: created,
      updatedAt: created,
    })
  );

  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).collection("profiles").doc(EMAIL_KEY).set({
      userId: ALICE_UID,
      email: "singhkutta835@gmail.com",
      name: "Arjun Singh",
      age: 27,
      createdAt: created,
      updatedAt: created,
    })
  );

  // List own linked profiles (returning user account chooser)
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).collection("profiles").get()
  );

  // Partial update on age & name preserving createdAt
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).collection("profiles").doc(EMAIL_KEY).update({
      name: "Arjun S.",
      age: 28,
      updatedAt: new Date(Date.now() - 1000),
    })
  );

  // Reject age outside 13..99
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).collection("profiles").doc("young_key").set({
      userId: ALICE_UID,
      email: "young@example.com",
      name: "Too Young",
      age: 11,
      createdAt: created,
      updatedAt: created,
    })
  );

  // Reject immutable createdAt mutation
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).collection("profiles").doc(EMAIL_KEY).update({
      createdAt: new Date(Date.now() - 500),
      updatedAt: new Date(Date.now() - 500),
    })
  );

  // Reject tampered future timestamp
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).collection("profiles").doc("future_key").set({
      userId: ALICE_UID,
      email: "future@example.com",
      name: "Future",
      age: 30,
      createdAt: new Date(Date.now() + 60000),
      updatedAt: new Date(Date.now() + 60000),
    })
  );
});

test("Authenticated owner: exact WorkspaceSnapshot and WorkspaceDataset create & partial update succeed", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const created = new Date(Date.now() - 5000);

  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).collection("workspaces").doc(EMAIL_KEY).set({
      userId: ALICE_UID,
      email: "singhkutta835@gmail.com",
      schemaVersion: 2,
      symbol: "XAUUSD",
      fileName: "XAUUSD_15m.csv",
      activeTf: "15m",
      pricePrecision: 2,
      sourceIntervalSec: 900,
      viewport: {
        rightBarIndex: 240,
        viewRightTime: 1736000000,
        barSpacing: 9,
        barWidth: 9,
        scrollOffset: 0,
        autoScale: true,
        manualScrollActive: false,
        lockToLatest: true,
        priceMin: 2620.1,
        priceMax: 2665.4,
      },
      drawings: [
        {
          id: "drw_1",
          type: "trendline",
          anchorTimestamp: 1735900000,
          anchorPrice: 2634.25,
          t1: 1735900000,
          p1: 2634.25,
          t2: 1735960000,
          p2: 2651.8,
          color: "#2962FF",
          width: 2,
          lineWidth: 2,
          lineStyle: "solid",
          style: "solid",
          isLocked: true,
          locked: true,
        },
        {
          id: "drw_2",
          type: "long",
          anchorTimestamp: 1735950000,
          anchorPrice: 2640.5,
          t1: 1735950000,
          t2: 1735990000,
          entryPrice: 2640.5,
          tpPrice: 2660.5,
          slPrice: 2630.5,
          isLocked: true,
          locked: true,
        },
      ],
      nextDrawingSeq: 3,
      toolDefaults: { trendline: { color: "#2962FF", width: 2, lineStyle: "solid" } },
      settings: { themeMode: "dark", canvasBg: "#000000" },
      replay: { active: false, awaitingCut: false, cutoffTime: null, speed: 1 },
      trading: {
        initialBalance: 10000,
        balance: 10245.5,
        leverage: 20,
        openPositions: [],
        history: [],
        nextPosSeq: 2,
      },
      datasetMeta: { barCount: 500 },
      createdAt: created,
      updatedAt: created,
    })
  );

  // Update drawings & viewport while preserving createdAt
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).collection("workspaces").doc(EMAIL_KEY).update({
      activeTf: "1H",
      drawings: [
        {
          id: "drw_1",
          type: "trendline",
          anchorTimestamp: 1735900000,
          anchorPrice: 2634.25,
          t1: 1735900000,
          p1: 2634.25,
          t2: 1735960000,
          p2: 2651.8,
          color: "#089981",
          width: 2,
          lineWidth: 2,
          lineStyle: "dashed",
          style: "dashed",
          isLocked: false,
          locked: false,
        },
      ],
      updatedAt: new Date(Date.now() - 1000),
    })
  );

  // Valid compact dataset doc
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).collection("datasets").doc(EMAIL_KEY).set({
      userId: ALICE_UID,
      email: "singhkutta835@gmail.com",
      fileName: "XAUUSD_15m.csv",
      symbol: "XAUUSD",
      pricePrecision: 2,
      sourceIntervalSec: 900,
      rawCandles: [
        { time: 1735900000, open: 2630.0, high: 2636.0, low: 2628.5, close: 2634.25, volume: 1200 },
      ],
      createdAt: created,
      updatedAt: created,
    })
  );

  // Reject ghost field / shadow update
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).collection("workspaces").doc(EMAIL_KEY).update({
      isAdmin: true,
      updatedAt: new Date(Date.now() - 500),
    })
  );
});

test("Cross-user isolation: Bob cannot read or write Alice's profile, workspace, or dataset", async () => {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const past = new Date(Date.now() - 10000);
    await ctx.firestore().collection("users").doc(ALICE_UID).set({
      userId: ALICE_UID,
      email: "singhkutta835@gmail.com",
      name: "Alice",
      age: 26,
      createdAt: past,
      updatedAt: past,
    });
    await ctx.firestore().collection("users").doc(ALICE_UID).collection("workspaces").doc(EMAIL_KEY).set({
      userId: ALICE_UID,
      email: "singhkutta835@gmail.com",
      schemaVersion: 2,
      symbol: "XAUUSD",
      activeTf: "15m",
      viewport: { barSpacing: 9 },
      drawings: [],
      trading: { initialBalance: 10000, balance: 10000, openPositions: [], history: [] },
      createdAt: past,
      updatedAt: past,
    });
  });

  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  await assertFails(bobDb.collection("users").doc(ALICE_UID).get());
  await assertFails(bobDb.collection("users").doc(ALICE_UID).collection("profiles").get());
  await assertFails(bobDb.collection("users").doc(ALICE_UID).collection("workspaces").doc(EMAIL_KEY).get());
  await assertFails(
    bobDb.collection("users").doc(ALICE_UID).collection("workspaces").doc(EMAIL_KEY).update({
      symbol: "HIJACK",
      updatedAt: new Date(Date.now() - 1000),
    })
  );
});
