// Ayudas para las pruebas e2e: hablan con el BFF por GraphQL, igual que el frontend.

export const BFF_URL = process.env.BFF_URL ?? "http://localhost:3000/graphql";

/** Sufijo único por corrida, para que los correos no choquen si el stack no es nuevo. */
export const RUN = Date.now().toString(36);

export async function gql(query, variables = {}, token) {
  const res = await fetch(BFF_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ query, variables }),
  });
  return res.json();
}

/** Código de error del BFF (UNAUTHENTICATED, FORBIDDEN, CONFLICT...). */
export const errorCode = (res) => res.errors?.[0]?.extensions?.code;

/** Datos de una respuesta; si vino un error, falla con su mensaje. */
export function dataOf(res) {
  if (res.errors) throw new Error(`${errorCode(res)}: ${res.errors[0].message}`);
  return res.data;
}

/**
 * Reintenta hasta que check devuelva algo verdadero. Los saldos y el feed se
 * actualizan por eventos de RabbitMQ, así que no cambian al instante.
 */
export async function waitFor(what, check, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (err) {
      last = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`No se cumplió a tiempo: ${what}${last ? ` (último error: ${last.message})` : ""}`);
}

/** Espera a que el BFF responda (al arrancar el stack puede tardar unos segundos). */
export const waitForBff = () =>
  waitFor("el BFF responde", async () => (await gql("{ __typename }")).data);

export async function login(email, password) {
  return dataOf(
    await gql(
      `mutation($email: String!, $password: String!) {
        login(email: $email, password: $password) { token user { id name } } }`,
      { email, password },
    ),
  ).login;
}

/** Registra un usuario de prueba y devuelve { id, name, email, token }. */
export async function newUser(name) {
  const email = `${name.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase()}.${RUN}.${Math.random().toString(36).slice(2, 7)}@e2e.test`;
  const { register } = dataOf(
    await gql(
      `mutation($name: String!, $email: String!) {
        register(name: $name, email: $email, password: "clave-e2e-123") { token user { id name } } }`,
      { name, email },
    ),
  );
  return { ...register.user, email, token: register.token };
}

/** Crea un grupo con owner y agrega a los demás por correo. */
export async function newGroup(name, owner, others = []) {
  const { createGroup } = dataOf(
    await gql(`mutation($name: String!) { createGroup(name: $name) { id } }`, { name }, owner.token),
  );
  for (const user of others) {
    dataOf(
      await gql(
        `mutation($g: ID!, $e: String!) { addMember(groupId: $g, email: $e) { id } }`,
        { g: createGroup.id, e: user.email },
        owner.token,
      ),
    );
  }
  return createGroup.id;
}

export const GROUP_BALANCES = `query($id: ID!) { group(id: $id) {
  balances { member { userId name } net }
  settlementPlan { from { name } to { name } amount } } }`;

/** Saldo neto por nombre, por ejemplo { "Martín": 12000, "Diego": -8000 }. */
export async function balancesByName(groupId, token) {
  const { group } = dataOf(await gql(GROUP_BALANCES, { id: groupId }, token));
  return Object.fromEntries(group.balances.map((b) => [b.member.name, b.net]));
}

export async function activityTexts(groupId, token) {
  const { group } = dataOf(
    await gql(`query($id: ID!) { group(id: $id) { activity(limit: 50) { text } } }`, { id: groupId }, token),
  );
  return group.activity.map((a) => a.text);
}

export async function createExpense(token, input) {
  return dataOf(
    await gql(
      `mutation($input: CreateExpenseInput!) { createExpense(input: $input) { id source } }`,
      { input },
      token,
    ),
  ).createExpense;
}

/** Compara saldos sin depender del orden de las claves. */
export const sameBalances = (actual, expected) =>
  Object.keys(expected).every((name) => actual[name] === expected[name]);
