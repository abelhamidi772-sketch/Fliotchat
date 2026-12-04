const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const { test, before, after, beforeEach } = require("node:test");
const fs = require("node:fs");

let testEnv;
const PROJECT_ID = process.env.GCP_PROJECT || "demo-no-project";
const ALICE_UID = "alice_uid_1";
const BOB_UID = "bob_uid_2";
const CHARLIE_UID = "charlie_uid_3";
const ALICE_EMAIL_HASH = "a".repeat(64);
const BOB_EMAIL_HASH = "b".repeat(64);

const [emulatorHost, emulatorPortStr] = (
  process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8085"
).split(":");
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

test("Unauthenticated users cannot read or write any collection", async () => {
  const unauthDb = testEnv.unauthenticatedContext().firestore();
  const past = new Date(Date.now() - 2000);

  await assertFails(unauthDb.collection("users").doc(ALICE_UID).get());
  await assertFails(unauthDb.collection("email_lookup").doc(ALICE_EMAIL_HASH).get());
  await assertFails(unauthDb.collection("rooms").where("memberUids", "array-contains", ALICE_UID).get());
  await assertFails(
    unauthDb.collection("users").doc(ALICE_UID).set({
      userId: ALICE_UID,
      email: "alice@example.com",
      displayName: "Alice",
      initials: "AL",
      notificationsEnabled: true,
      createdAt: past,
      updatedAt: past,
    })
  );
});

test("User profile PII is strictly isolated to owner and blocks spoofing or list", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const past = new Date(Date.now() - 5000);

  // Create valid Alice profile (with optional fcmToken omitted)
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).set({
      userId: ALICE_UID,
      email: "alice@example.com",
      displayName: "Alice Editorial",
      initials: "AE",
      notificationsEnabled: true,
      createdAt: past,
      updatedAt: past,
    })
  );

  // Update fcmToken and notificationsEnabled while preserving createdAt
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).update({
      fcmToken: "fcm_token_sample_123",
      notificationsEnabled: false,
      updatedAt: new Date(Date.now() - 1000),
    })
  );

  // Reject cross-user read or write
  await assertFails(bobDb.collection("users").doc(ALICE_UID).get());
  await assertFails(bobDb.collection("users").get());
  await assertFails(
    bobDb.collection("users").doc(ALICE_UID).update({
      displayName: "Hijacked",
      updatedAt: new Date(Date.now() - 1000),
    })
  );

  // Reject ghost field / shadow update
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).update({
      isAdmin: true,
      updatedAt: new Date(Date.now() - 1000),
    })
  );

  // Reject immutable createdAt modification
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).update({
      createdAt: new Date(Date.now() - 500),
      updatedAt: new Date(Date.now() - 500),
    })
  );
});

test("Email lookup supports get by exact hash and denies list scraping", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const past = new Date(Date.now() - 2000);

  await assertSucceeds(
    aliceDb.collection("email_lookup").doc(ALICE_EMAIL_HASH).set({
      userId: ALICE_UID,
      displayName: "Alice Editorial",
      initials: "AE",
      updatedAt: past,
    })
  );

  // Signed-in Bob can look up Alice by exact hash
  await assertSucceeds(bobDb.collection("email_lookup").doc(ALICE_EMAIL_HASH).get());

  // Listing email_lookup is strictly forbidden
  await assertFails(bobDb.collection("email_lookup").get());

  // Bob cannot overwrite Alice's email lookup entry
  await assertFails(
    bobDb.collection("email_lookup").doc(ALICE_EMAIL_HASH).update({
      displayName: "Spoofed",
      updatedAt: new Date(Date.now() - 500),
    })
  );
});

test("Direct & group rooms + atomic messages enforce membership and sender integrity", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const charlieDb = testEnv.authenticatedContext(CHARLIE_UID).firestore();
  const past = new Date(Date.now() - 5000);
  const dmId = `dm_${ALICE_UID}_${BOB_UID}`;

  // Non-existent deterministic DM check returns cleanly (exists == false) without PERMISSION_DENIED
  await assertSucceeds(aliceDb.collection("rooms").doc(dmId).get());

  // Atomic batch: create DM room + initial system/welcome message
  const batchCreate = aliceDb.batch();
  const dmRef = aliceDb.collection("rooms").doc(dmId);
  const msg1Ref = dmRef.collection("messages").doc("msg_1");

  batchCreate.set(dmRef, {
    type: "direct",
    name: "",
    createdBy: ALICE_UID,
    memberUids: [ALICE_UID, BOB_UID],
    memberNames: {
      [ALICE_UID]: "Alice",
      [BOB_UID]: "Bob",
    },
    lastMessageText: "Hola Bob!",
    lastMessageSenderId: ALICE_UID,
    lastMessageSenderName: "Alice",
    lastMessageAt: past,
    createdAt: past,
    updatedAt: past,
  });

  batchCreate.set(msg1Ref, {
    roomId: dmId,
    senderId: ALICE_UID,
    senderName: "Alice",
    text: "Hola Bob!",
    messageType: "text",
    memberUids: [ALICE_UID, BOB_UID],
    createdAt: past,
  });

  await assertSucceeds(batchCreate.commit());

  // Seed an unrelated room owned by Charlie so unfiltered rooms.get() crosses non-member data
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await context.firestore().collection("rooms").doc("charlie_private_room").set({
      type: "group",
      name: "Charlie Solo",
      createdBy: CHARLIE_UID,
      memberUids: [CHARLIE_UID],
      memberNames: { [CHARLIE_UID]: "Charlie" },
      lastMessageText: "Privado",
      lastMessageSenderId: CHARLIE_UID,
      lastMessageSenderName: "Charlie",
      lastMessageAt: past,
      createdAt: past,
      updatedAt: past,
    });
  });

  // Scoped Kotlin queries succeed for members
  await assertSucceeds(
    bobDb.collection("rooms").where("memberUids", "array-contains", BOB_UID).get()
  );
  await assertSucceeds(
    bobDb
      .collection("rooms")
      .doc(dmId)
      .collection("messages")
      .where("memberUids", "array-contains", BOB_UID)
      .get()
  );

  // Unfiltered list queries fail when non-member documents exist or caller is not a member
  await assertFails(bobDb.collection("rooms").get());
  await assertFails(charlieDb.collection("rooms").doc(dmId).collection("messages").get());

  // Non-member Charlie cannot read DM room, read msg_1, query Alice's messages, or send a message
  await assertFails(charlieDb.collection("rooms").doc(dmId).get());
  await assertFails(charlieDb.collection("rooms").doc(dmId).collection("messages").doc("msg_1").get());
  await assertFails(
    charlieDb
      .collection("rooms")
      .doc(dmId)
      .collection("messages")
      .where("memberUids", "array-contains", ALICE_UID)
      .get()
  );
  await assertFails(
    charlieDb.collection("rooms").doc(dmId).collection("messages").doc("msg_charlie").set({
      roomId: dmId,
      senderId: CHARLIE_UID,
      senderName: "Charlie",
      text: "Intruder!",
      messageType: "text",
      memberUids: [ALICE_UID, BOB_UID, CHARLIE_UID],
      createdAt: new Date(Date.now() - 1000),
    })
  );

  // Bob sends a reply atomically
  const nowMinus1s = new Date(Date.now() - 1000);
  const bobDmRef = bobDb.collection("rooms").doc(dmId);
  const replyBatch = bobDb.batch();
  replyBatch.set(bobDmRef.collection("messages").doc("msg_2"), {
    roomId: dmId,
    senderId: BOB_UID,
    senderName: "Bob",
    text: "Hola Alice, todo listo.",
    messageType: "text",
    memberUids: [ALICE_UID, BOB_UID],
    createdAt: nowMinus1s,
  });
  replyBatch.update(bobDmRef, {
    lastMessageText: "Hola Alice, todo listo.",
    lastMessageSenderId: BOB_UID,
    lastMessageSenderName: "Bob",
    lastMessageAt: nowMinus1s,
    updatedAt: nowMinus1s,
  });
  await assertSucceeds(replyBatch.commit());

  // Reject sender spoofing in message
  await assertFails(
    bobDb.collection("rooms").doc(dmId).collection("messages").doc("msg_spoof").set({
      roomId: dmId,
      senderId: ALICE_UID,
      senderName: "Alice",
      text: "Spoofed!",
      messageType: "text",
      memberUids: [ALICE_UID, BOB_UID],
      createdAt: nowMinus1s,
    })
  );

  // Reject future tampered timestamp
  await assertFails(
    bobDb.collection("rooms").doc(dmId).collection("messages").doc("msg_future").set({
      roomId: dmId,
      senderId: BOB_UID,
      senderName: "Bob",
      text: "Future!",
      messageType: "text",
      memberUids: [ALICE_UID, BOB_UID],
      createdAt: new Date(Date.now() + 60000),
    })
  );

  // Group room creation and adding a new member
  const groupRef = aliceDb.collection("rooms").doc("grp_editorial_1");
  const groupBatch = aliceDb.batch();
  groupBatch.set(groupRef, {
    type: "group",
    name: "Mesa Editorial",
    description: "Coordinación diaria",
    createdBy: ALICE_UID,
    memberUids: [ALICE_UID, BOB_UID],
    memberNames: {
      [ALICE_UID]: "Alice",
      [BOB_UID]: "Bob",
    },
    lastMessageText: "Sala creada",
    lastMessageSenderId: ALICE_UID,
    lastMessageSenderName: "Alice",
    lastMessageAt: past,
    createdAt: past,
    updatedAt: past,
  });
  groupBatch.set(groupRef.collection("messages").doc("sys_1"), {
    roomId: "grp_editorial_1",
    senderId: ALICE_UID,
    senderName: "Alice",
    text: "Sala creada",
    messageType: "system",
    memberUids: [ALICE_UID, BOB_UID],
    createdAt: past,
  });
  await assertSucceeds(groupBatch.commit());

  // Alice adds Charlie to group atomically with welcome system message
  const addBatch = aliceDb.batch();
  addBatch.update(groupRef, {
    memberUids: [ALICE_UID, BOB_UID, CHARLIE_UID],
    memberNames: {
      [ALICE_UID]: "Alice",
      [BOB_UID]: "Bob",
      [CHARLIE_UID]: "Charlie",
    },
    lastMessageText: "Charlie se unió al grupo",
    lastMessageSenderId: ALICE_UID,
    lastMessageSenderName: "Alice",
    lastMessageAt: nowMinus1s,
    updatedAt: nowMinus1s,
  });
  addBatch.set(groupRef.collection("messages").doc("sys_2"), {
    roomId: "grp_editorial_1",
    senderId: ALICE_UID,
    senderName: "Alice",
    text: "Charlie se unió al grupo",
    messageType: "system",
    memberUids: [ALICE_UID, BOB_UID, CHARLIE_UID],
    createdAt: nowMinus1s,
  });
  await assertSucceeds(addBatch.commit());
});
