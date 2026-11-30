// Los flujos principales de punta a punta, con usuarios y grupos nuevos para cada
// corrida. Cada prueba dice qué servicios y protocolos atraviesa.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import {
  activityTexts,
  balancesByName,
  createExpense,
  dataOf,
  errorCode,
  gql,
  login,
  newGroup,
  newUser,
  RUN,
  sameBalances,
  waitFor,
  waitForBff,
} from "./lib.mjs";

before(waitForBff);

test("sesión: el BFF firma un JWT y rechaza credenciales o tokens inválidos", async () => {
  const ana = await newUser("Ana");
  const relogin = await login(ana.email, "clave-e2e-123");
  const { me } = dataOf(await gql(`{ me { id name } }`, {}, relogin.token));
  assert.deepEqual(me, { id: ana.id, name: "Ana" });

  const wrong = await gql(`mutation { login(email: "${ana.email}", password: "mala-clave") { token } }`);
  assert.equal(errorCode(wrong), "UNAUTHENTICATED");
  assert.equal(errorCode(await gql(`{ me { id } }`)), "UNAUTHENTICATED");
  assert.equal(errorCode(await gql(`{ me { id } }`, {}, "token-falso")), "UNAUTHENTICATED");

  const repeated = await gql(
    `mutation { register(name: "Otra", email: "${ana.email}", password: "clave-e2e-123") { token } }`,
  );
  assert.equal(errorCode(repeated), "CONFLICT");
});

test("un gasto: groups lo guarda y por RabbitMQ se actualizan balances y activity", async () => {
  const pago = await newUser("Pagadora");
  const debe = await newUser("Deudor");
  const groupId = await newGroup(`Gasto ${RUN}`, pago, [debe]);

  await createExpense(pago.token, {
    groupId,
    description: `Pizza ${RUN}`,
    amount: 10000,
    paidBy: pago.id,
    shares: [
      { userId: pago.id, amount: 5000 },
      { userId: debe.id, amount: 5000 },
    ],
    source: "MANUAL",
  });

  // balances-service recibe gasto.creado por RabbitMQ y recalcula
  await waitFor("los saldos del gasto", async () =>
    sameBalances(await balancesByName(groupId, pago.token), { Pagadora: 5000, Deudor: -5000 }),
  );
  // activity-service recibe el mismo evento; el BFF lo pide por request-reply
  await waitFor("el gasto en el feed", async () =>
    (await activityTexts(groupId, debe.token)).some((t) => t.includes(`Pizza ${RUN}`)),
  );

  const { group } = dataOf(
    await gql(
      `query($id: ID!) { group(id: $id) { settlementPlan { from { name } to { name } amount } } }`,
      { id: groupId },
      pago.token,
    ),
  );
  assert.deepEqual(group.settlementPlan, [{ from: { name: "Deudor" }, to: { name: "Pagadora" }, amount: 5000 }]);
});

test("nadie ve ni modifica un grupo ajeno", async () => {
  const owner = await newUser("Dueña");
  const intruso = await newUser("Intruso");
  const groupId = await newGroup(`Privado ${RUN}`, owner);

  const read = await gql(`query($id: ID!) { group(id: $id) { name } }`, { id: groupId }, intruso.token);
  assert.equal(errorCode(read), "FORBIDDEN");

  const write = await gql(
    `mutation($g: ID!, $e: String!) { addMember(groupId: $g, email: $e) { id } }`,
    { g: groupId, e: intruso.email },
    intruso.token,
  );
  assert.equal(errorCode(write), "FORBIDDEN");
});

test("quitar a alguien con deuda se bloquea (groups pregunta a balances por gRPC) hasta que paga", async () => {
  const martina = await newUser("Martina");
  const diego = await newUser("Diego");
  const groupId = await newGroup(`Deuda ${RUN}`, martina, [diego]);
  await createExpense(martina.token, {
    groupId,
    description: "Supermercado",
    amount: 16000,
    paidBy: martina.id,
    shares: [
      { userId: martina.id, amount: 8000 },
      { userId: diego.id, amount: 8000 },
    ],
    source: "MANUAL",
  });
  await waitFor("la deuda de Diego", async () => (await balancesByName(groupId, martina.token)).Diego === -8000);

  const remove = `mutation($g: ID!, $u: ID!) { removeMember(groupId: $g, userId: $u) { members { name } } }`;
  const blocked = await gql(remove, { g: groupId, u: diego.id }, martina.token);
  assert.equal(errorCode(blocked), "CONFLICT");
  assert.match(blocked.errors[0].message, /8\.000/);

  // Un pago que no te incluye no se puede registrar
  const ajeno = await newUser("Ajena");
  const notMine = await gql(
    `mutation($g: ID!, $f: ID!, $t: ID!) { registerPayment(groupId: $g, fromUserId: $f, toUserId: $t, amount: 8000) { amount } }`,
    { g: groupId, f: diego.id, t: martina.id },
    ajeno.token,
  );
  assert.equal(errorCode(notMine), "FORBIDDEN");

  dataOf(
    await gql(
      `mutation($g: ID!, $f: ID!, $t: ID!) { registerPayment(groupId: $g, fromUserId: $f, toUserId: $t, amount: 8000) { amount } }`,
      { g: groupId, f: diego.id, t: martina.id },
      diego.token,
    ),
  );
  await waitFor("Diego al día", async () => (await balancesByName(groupId, martina.token)).Diego === 0);

  const { removeMember } = dataOf(await gql(remove, { g: groupId, u: diego.id }, martina.token));
  assert.deepEqual(removeMember.members, [{ name: "Martina" }]);
  // pago.registrado y miembro.eliminado también llegan al feed
  await waitFor("el pago en el feed", async () =>
    (await activityTexts(groupId, martina.token)).some((t) => t.includes("$8.000")),
  );
});

test("texto libre: el mcp-server arma el borrador y al confirmarlo entra como un gasto más", async () => {
  // Nombres de la demo, para que el texto los nombre
  const martin = await newUser("Martín");
  const camila = await newUser("Camila");
  const sofia = await newUser("Sofía");
  const diego = await newUser("Diego");
  const groupId = await newGroup(`Depto ${RUN}`, martin, [camila, sofia, diego]);

  const text =
    "Compré mercadería y útiles de aseo por 45 lucas, Diego pone 5 lucas menos porque no come carne y el resto en partes iguales";
  const { parseExpenseText: draft } = dataOf(
    await gql(
      `mutation($g: ID!, $t: String!, $p: ID!) { parseExpenseText(groupId: $g, text: $t, paidBy: $p) {
        description amount paidBy { userId } shares { userId name amount } interpretations { phrase } sumMatches } }`,
      { g: groupId, t: text, p: martin.id },
      martin.token,
    ),
  );
  assert.equal(draft.amount, 45000);
  assert.equal(draft.sumMatches, true);
  assert.deepEqual(
    draft.shares.map((s) => [s.name, s.amount]),
    [
      ["Martín", 12500],
      ["Camila", 12500],
      ["Sofía", 12500],
      ["Diego", 7500],
    ],
  );
  assert.ok(draft.interpretations.some((i) => i.phrase === "45 lucas"));

  // Nada se guardó todavía: se confirma con createExpense y source ASSISTANT
  const saved = await createExpense(martin.token, {
    groupId,
    description: draft.description,
    amount: draft.amount,
    paidBy: draft.paidBy.userId,
    shares: draft.shares.map(({ userId, amount }) => ({ userId, amount })),
    source: "ASSISTANT",
  });
  assert.equal(saved.source, "ASSISTANT");

  await waitFor("los saldos del borrador", async () =>
    sameBalances(await balancesByName(groupId, martin.token), {
      Martín: 32500,
      Camila: -12500,
      Sofía: -12500,
      Diego: -7500,
    }),
  );

  const sinMonto = await gql(
    `mutation($g: ID!, $p: ID!) { parseExpenseText(groupId: $g, text: "compré pan", paidBy: $p) { amount } }`,
    { g: groupId, p: martin.id },
    martin.token,
  );
  assert.equal(errorCode(sinMonto), "BAD_USER_INPUT");
});
