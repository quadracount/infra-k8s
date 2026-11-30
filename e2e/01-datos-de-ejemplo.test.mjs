// Los datos de ejemplo del plan (sección 1) en un stack recién levantado. Cruzan
// los tres microservicios: groups-service los crea, los gastos llegan a balances
// y a activity por RabbitMQ, y el pago se registra en balances por gRPC.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { activityTexts, balancesByName, dataOf, gql, login, sameBalances, waitFor, waitForBff } from "./lib.mjs";

let martin;

before(async () => {
  await waitForBff();
  // groups-service carga los datos de ejemplo en segundo plano al arrancar
  martin = await waitFor("los datos de ejemplo", () => login("martin@quadracount.dev", "quadra123"));
});

test("los saldos del depto son los del plan", async () => {
  const expected = { Martín: 12000, Camila: 1000, Sofía: -5000, Diego: -8000 };
  const balances = await waitFor("los saldos del depto", async () => {
    const actual = await balancesByName("g-depto", martin.token);
    return sameBalances(actual, expected) && actual;
  });
  assert.equal(
    Object.values(balances).reduce((sum, net) => sum + net, 0),
    0,
    "la suma de los saldos de un grupo es 0",
  );
});

test("el plan para saldar es el esperado", async () => {
  const { group } = dataOf(
    await gql(
      `{ group(id: "g-depto") { settlementPlan { from { name } to { name } amount } } }`,
      {},
      martin.token,
    ),
  );
  assert.deepEqual(
    group.settlementPlan.map((t) => `${t.from.name} → ${t.to.name} ${t.amount}`),
    ["Diego → Martín 8000", "Sofía → Martín 4000", "Sofía → Camila 1000"],
  );
});

test("Martín ve sus tres grupos, los gastos y la actividad", async () => {
  const { myGroups, group } = dataOf(
    await gql(
      `{ myGroups { name myBalance }
         group(id: "g-depto") { expenses { description source } } }`,
      {},
      martin.token,
    ),
  );
  // Los tres grupos tienen la misma fecha de creación: se comparan sin orden
  assert.deepEqual(Object.fromEntries(myGroups.map((g) => [g.name, g.myBalance])), {
    "Depto Los Carrera 1450": 12000,
    "Proyecto Ingeniería de Software": -3500,
    "Paseo fin de semestre": 0,
  });
  assert.deepEqual(
    group.expenses.map((e) => [e.description, e.source]),
    [
      ["Gas", "MANUAL"],
      ["Internet noviembre", "MANUAL"],
      ["Mercadería y útiles de aseo", "ASSISTANT"],
    ],
  );

  const texts = await waitFor("la actividad del depto", async () => {
    const all = await activityTexts("g-depto", martin.token);
    return all.some((t) => t.includes("$10.000")) && all;
  });
  assert.ok(texts.some((t) => t.includes("Gas")), "el feed anota los gastos");
});
