import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { server } from "./server.mjs";

let base;

before(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

async function post(body) {
  const response = await fetch(`${base}/api/triage`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
  return { status: response.status, body: await response.json() };
}

test("invalid input returns HTTP 400", async () => {
  const inputs = ["", "{", "null", "[]", "{}", '{"text":null}', '{"text":42}', '{"text":false}', '{"text":""}', '{"text":"  \\n "}'];

  for (const body of inputs) {
    assert.deepEqual(await post(body), { status: 400, body: { status: "invalid_input" } });
  }
});

test("valid model response returns topic and draft", async () => {
  for (const [text, topic] of [["Доставка", "delivery"], ["Стоимость", "pricing"], ["Здравствуйте", "other"]]) {
    const response = await post(JSON.stringify({ text }));

    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { status: "ready", topic, draft: "Спасибо за обращение. Уточним детали заявки." });
  }
});

test("model failures return manual review without a draft", async () => {
  for (const text of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]", "[timeout]"]) {
    const started = performance.now();
    const response = await post(JSON.stringify({ text }));

    assert.deepEqual(response, { status: 200, body: { status: "manual_review", topic: null, draft: null } });

    if (text === "[timeout]") {
      assert.ok(performance.now() - started < 900, "API must not wait for the full 1200 ms mock delay");
    }
  }

  assert.equal((await post('{"text":"Доставка"}')).body.status, "ready");
});

test("page removes previous draft and offers manual review", async () => {
  const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  const result = { textContent: "" };
  const button = { disabled: false };
  const message = {
    value: "Доставка",
    focus() {}
  };

  let submit;
  let respond;

  const form = {
    querySelector: () => button,
    addEventListener: (_, handler) => {
      submit = handler;
    }
  };

  const context = {
    document: { querySelector: (selector) => ({ form, "#result": result, "#message": message })[selector] },
    AbortSignal,
    fetch: (...args) => respond(...args),
  };

  runInNewContext(script, context);

  const send = () => submit({ preventDefault() {} });

  respond = async () => ({ ok: true, status: 200, json: async () => ({ status: "ready", topic: "delivery", draft: "Предыдущий черновик" }) });
  await send();

  assert.match(result.textContent, /Доставка/);
  assert.match(result.textContent, /Предыдущий черновик/);

  let release;
  respond = () => new Promise((resolve) => {
    release = resolve;
  });

  const pending = send();

  assert.equal(button.disabled, true);
  assert.ok(!result.textContent.includes("Предыдущий черновик"));

  release({ ok: true, status: 200, json: async () => ({ status: "manual_review", topic: null, draft: null }) });
  await pending;

  assert.match(result.textContent, /вручную/);
  assert.ok(!result.textContent.includes("Предыдущий черновик"));
  assert.equal(button.disabled, false);

  result.textContent = "Предыдущий черновик";
  respond = async () => {
    throw new Error("Network failure");
  };

  await send();

  assert.match(result.textContent, /вручную/);
  assert.ok(!result.textContent.includes("Предыдущий черновик"));
  assert.equal(button.disabled, false);
});