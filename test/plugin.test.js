"use strict";

const test = require("node:test");
const assert = require("node:assert");
const plugin = require("../index");

function makeFakeApi() {
  const registered = [];
  const updates = [];
  const logs = [];
  return {
    registered, updates, logs, config: {},
    log(level, msg) { logs.push({ level, msg }); },
    registerDevice(device) { registered.push(device); },
    updateDeviceState(deviceId, state) { updates.push({ deviceId, state }); },
    getConfig() { return this.config; },
    onCommand(handler) { this.commandHandler = handler; return () => { this.commandHandler = null; }; },
    onAction(handler) { this.actionHandler = handler; return () => { this.actionHandler = null; }; },
  };
}

function fakeClient(overrides = {}) {
  const calls = [];
  return {
    calls,
    appToken: "cached-token",
    async discover() { calls.push(["discover"]); },
    async requestAuthorization() {
      calls.push(["requestAuthorization"]);
      return { trackId: 7, appToken: "new-token" };
    },
    async authorizationStatus() { return "pending"; },
    async getState() {
      calls.push(["getState"]);
      return {
        box_model: "IliadBox", box_firmware: "4.12.4", box_uptime: 12345,
        wan_state: "up", wan_ip: "1.2.3.4", rate_down: 1000, rate_up: 200,
        clients: 9, online: true, ...overrides,
      };
    },
    async getHosts() {
      calls.push(["getHosts"]);
      return [];
    },
    async setWifiEnabled(value) { calls.push(["setWifiEnabled", value]); },
    async reboot() { calls.push(["reboot"]); },
  };
}

function setup(config, client = fakeClient()) {
  const api = makeFakeApi();
  api.config = config;
  plugin.__setTransport(() => client);
  plugin.start(config, api);
  return api;
}

test.afterEach(() => {
  plugin.stop();
  plugin.__setTokenSaver(null);
});

test("registers one bridge with Wi-Fi and reboot controls", () => {
  const api = setup({ host: "192.168.1.254" });
  assert.strictEqual(api.registered.length, 1);
  assert.strictEqual(api.registered[0].type, "bridge");
  assert.strictEqual(api.registered[0].id, "iliadbox-local");
  assert.deepStrictEqual(api.registered[0].capabilities, ["online", "wifi", "reboot"]);
  const rows = api.registered[0].metadata.ui.sections.flatMap((s) => s.rows);
  assert.ok(rows.some((row) => row.type === "toggle" && row.key === "wifi"));
});

test("publishes polled box state", async () => {
  const api = setup({ host: "192.168.1.254" });
  await plugin.__pollOnce();
  assert.strictEqual(api.updates.at(-1).state.clients, 9);
  assert.strictEqual(api.updates.at(-1).state.wan_state, "up");
});

test("reports offline when the box stops answering", async () => {
  const client = fakeClient();
  client.getState = async () => { throw new Error("ECONNREFUSED"); };
  const api = setup({ host: "192.168.1.254" }, client);
  await plugin.__pollOnce();
  assert.strictEqual(api.updates.at(-1).state.online, false);
  assert.ok(api.logs.some((e) => e.level === "warn"));
});

test("Wi-Fi and reboot commands reach the transport", async () => {
  const client = fakeClient();
  const api = setup({ host: "192.168.1.254" }, client);
  await api.commandHandler("iliadbox-local", "wifi", false);
  await api.commandHandler("iliadbox-local", "reboot", true);
  assert.deepStrictEqual(client.calls.slice(-2), [["setWifiEnabled", false], ["reboot"]]);
});

test("pairing starts with a plain-language instruction", async () => {
  const api = setup({ host: "192.168.1.254" });
  const result = await api.actionHandler("pairStart");
  assert.strictEqual(result.ok, true);
  assert.match(result.message, /Approve Doimus on the box display/);
});

test("pairing only saves the token once the box grants it", async () => {
  const client = fakeClient();
  const saved = [];
  plugin.__setTokenSaver((token) => saved.push(token));
  const api = setup({ host: "192.168.1.254" }, client);
  await api.actionHandler("pairStart");
  const pending = await api.actionHandler("pairStatus");
  assert.strictEqual(pending.ok, false);
  client.authorizationStatus = async () => "granted";
  const granted = await api.actionHandler("pairStatus");
  assert.strictEqual(granted.ok, true);
  assert.deepStrictEqual(saved, ["new-token"]);
});

test("pairing reads the status from the box's object response", async () => {
  const client = fakeClient();
  plugin.__setTokenSaver(() => {});
  const api = setup({ host: "192.168.1.254" }, client);
  await api.actionHandler("pairStart");
  client.authorizationStatus = async () => ({ status: "granted" });
  assert.strictEqual((await api.actionHandler("pairStatus")).ok, true);
});

test("testConfig reports the model and rejects unknown actions", async () => {
  const api = setup({ host: "192.168.1.254" });
  assert.match((await api.actionHandler("testConfig")).message, /IliadBox/);
  await assert.rejects(() => api.actionHandler("nope"), /unknown action/);
});

test("a box without a token does not poll but can still pair", () => {
  const client = fakeClient();
  client.appToken = null;
  const api = setup({ host: "192.168.1.254" }, client);
  assert.strictEqual(api.registered.length, 0);
  assert.ok(api.logs.some((e) => /Not paired/.test(e.msg)));
});

function phoneHost(overrides = {}) {
  return {
    names: [{ name: "Matteos-iPhone", source: "mdns" }],
    primary_name: "iPhone",
    default_name: "iPhone",
    domain_name: "matteos-iphone2.home",
    host_type: "smartphone",
    active: true,
    reachable: true,
    last_activity: 1797502323,
    ...overrides,
  };
}

test("registers a presence sensor per person tagged with person_id and source", () => {
  const api = setup({
    host: "192.168.1.254",
    people: [{ name: "Matteo", deviceName: "Matteos-iPhone" }],
  });
  const sensors = api.registered.filter((d) => d.type === "presence_sensor");
  assert.strictEqual(sensors.length, 1);
  assert.strictEqual(sensors[0].id, "iliad-matteo");
  assert.strictEqual(sensors[0].name, "Matteo");
  assert.deepStrictEqual(sensors[0].capabilities, ["occupancy", "presence_feeder"]);
  assert.strictEqual(sensors[0].metadata.person_id, "matteo");
  assert.strictEqual(sensors[0].metadata.source, "iliadbox");
});

test("publishes occupancy home when a mapped phone is reachable", async () => {
  const client = fakeClient();
  client.getState = async () => ({
    clients: 9,
    online: true,
    devices: [
      phoneHost(),
      phoneHost({ active: false, reachable: false, domain_name: "matteos-iphone.home", last_activity: 1769853959 }),
    ],
  });
  const api = setup({ host: "x", people: [{ name: "Matteo", deviceName: "Matteos-iPhone" }] }, client);
  await plugin.__pollOnce();
  const updates = api.updates.filter((u) => u.deviceId === "iliad-matteo");
  assert.ok(updates.length > 0);
  assert.strictEqual(updates.at(-1).state.occupancy, 1);
});

test("holds home through a missed poll then marks away after the delay", async () => {
  const client = fakeClient();
  let reachable = true;
  client.getState = async () => ({
    clients: 1,
    online: true,
    devices: reachable
      ? [phoneHost()]
      : [phoneHost({ active: false, reachable: false })],
  });
  const api = setup(
    { host: "x", awayDelay: 0, people: [{ name: "Matteo", deviceName: "Matteos-iPhone" }] },
    client,
  );
  await plugin.__pollOnce();
  assert.strictEqual(
    api.updates.filter((u) => u.deviceId === "iliad-matteo").at(-1).state.occupancy,
    1,
  );
  reachable = false;
  await plugin.__pollOnce();
  assert.strictEqual(
    api.updates.filter((u) => u.deviceId === "iliad-matteo").at(-1).state.occupancy,
    0,
  );
});

test("registration lets the hub preserve the persisted occupancy across a restart", () => {
  const api = setup({
    host: "x",
    people: [{ name: "Matteo", deviceName: "Matteos-iPhone" }],
  });
  const sensor = api.registered.find((d) => d.id === "iliad-matteo");
  assert.deepStrictEqual(sensor.state, {});
});

test("does not publish away until an unknown person passes the away delay", async () => {
  const client = fakeClient();
  client.getState = async () => ({ clients: 1, online: true, devices: [] });
  const api = setup(
    { host: "x", awayDelay: 0, people: [{ name: "Matteo", deviceName: "Matteos-iPhone" }] },
    client,
  );
  await plugin.__pollOnce();
  assert.strictEqual(api.updates.filter((u) => u.deviceId === "iliad-matteo").length, 0);
  await plugin.__pollOnce();
  assert.strictEqual(
    api.updates.filter((u) => u.deviceId === "iliad-matteo").at(-1).state.occupancy,
    0,
  );
});

test("scanBoxDevices returns deduped named candidates, reachable first", async () => {
  const client = fakeClient();
  client.getHosts = async () => [
    phoneHost({ active: true, reachable: true, last_activity: 100 }),
    phoneHost({ active: false, reachable: false, domain_name: "matteos-iphone.home", last_activity: 50 }),
    phoneHost({
      names: [{ name: "Ilonas-iPhone", source: "mdns" }],
      primary_name: "iPhone",
      default_name: "iPhone",
      domain_name: "ilonas-iphone.home",
      active: false,
      reachable: false,
      last_activity: 90,
    }),
    {
      names: [{ name: "iPhone", source: "dhcp" }],
      primary_name: "iPhone",
      default_name: "iPhone",
      domain_name: "iphone.home",
      host_type: "smartphone",
      active: false,
      reachable: false,
    },
  ];
  const api = setup({ host: "x" }, client);
  const result = await api.actionHandler("scanBoxDevices");
  assert.ok(Array.isArray(result.candidates));
  const names = result.candidates.map((c) => c.name);
  assert.ok(names.includes("Matteos-iPhone"));
  assert.ok(names.includes("Ilonas-iPhone"));
  assert.strictEqual(names.filter((n) => n === "Matteos-iPhone").length, 1);
  assert.ok(!names.includes("iPhone"));
  assert.strictEqual(result.candidates[0].name, "Matteos-iPhone");
  assert.match(result.candidates[0].label, /connected/);
});
