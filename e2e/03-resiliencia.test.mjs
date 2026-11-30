// La prueba de resiliencia de la demo: con balances-service apagado los gastos se
// siguen guardando, el evento espera en la cola balances.events y, al volver,
// balances lo procesa y los saldos se ponen al día solos.
//
// Necesita controlar los contenedores, así que solo corre desde scripts/e2e.sh.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, before, test } from "node:test";
import {
  activityTexts,
  createExpense,
  errorCode,
  gql,
  GROUP_BALANCES,
  balancesByName,
  newGroup,
  newUser,
  RUN,
  sameBalances,
  waitFor,
  waitForBff,
} from "./lib.mjs";

const enabled = process.env.E2E_COMPOSE === "1";
const RABBITMQ_API = process.env.RABBITMQ_API ?? "http://127.0.0.1:15672";
const RABBITMQ_AUTH = `Basic ${Buffer.from(
  `${process.env.RABBITMQ_USER ?? "quadra"}:${process.env.RABBITMQ_PASSWORD ?? "quadra"}`,
).toString("base64")}`;

const compose = (...args) => execFileSync("docker", ["compose", ...args], { stdio: "ignore" });

async function messagesWaiting(queue) {
  const res = await fetch(`${RABBITMQ_API}/api/queues/%2F/${queue}`, {
    headers: { authorization: RABBITMQ_AUTH },
  });
  return (await res.json()).messages ?? 0;
}

before(async () => {
  if (enabled) await waitForBff();
});

after(() => {
  // Pase lo que pase, balances-service queda encendido
  if (enabled) compose("start", "balances-service");
});

test(
  "con balances-service apagado el gasto se guarda y los saldos se ponen al día al volver",
  { skip: !enabled && "solo con scripts/e2e.sh (necesita controlar los contenedores)" },
  async () => {
    const ana = await newUser("Ana");
    const beto = await newUser("Beto");
    const groupId = await newGroup(`Resiliencia ${RUN}`, ana, [beto]);

    compose("stop", "balances-service");

    await createExpense(ana.token, {
      groupId,
      description: `Asado ${RUN}`,
      amount: 8000,
      paidBy: ana.id,
      shares: [
        { userId: ana.id, amount: 4000 },
        { userId: beto.id, amount: 4000 },
      ],
      source: "MANUAL",
    });

    // groups-service y activity-service siguen funcionando
    await waitFor("el gasto en el feed", async () =>
      (await activityTexts(groupId, ana.token)).some((t) => t.includes(`Asado ${RUN}`)),
    );
    // Los saldos no están disponibles, y el evento espera en la cola
    const balances = await gql(GROUP_BALANCES, { id: groupId }, ana.token);
    assert.equal(errorCode(balances), "SERVICE_UNAVAILABLE");
    await waitFor("el mensaje esperando en balances.events", async () => (await messagesWaiting("balances.events")) >= 1);

    compose("start", "balances-service");

    // balances-service procesa el mensaje pendiente y el BFF se reconecta solo
    await waitFor("los saldos al día", async () =>
      sameBalances(await balancesByName(groupId, ana.token), { Ana: 4000, Beto: -4000 }),
    );
    await waitFor("la cola vacía", async () => (await messagesWaiting("balances.events")) === 0);
  },
);
