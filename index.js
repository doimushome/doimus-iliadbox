"use strict";

// Doimus plugin for the IliadBox: Freebox OS local API, no cloud account.
// Pairing is approved once on the box display; the app token is cached 0600.

const { IliadboxClient, saveToken } = require("./iliadbox");
const {
  slugify,
  phoneCandidates,
  personSeen,
  PresenceTracker,
} = require("./lib/presence");

const MAX_POLL_MS = 60000;
const DEFAULT_AWAY_DELAY_S = 180;
let active = null;
let disposeCommand = null;
let disposeAction = null;
let log = null;
let pairing = null;
let tokenSaver = saveToken;

const defaultTransport = (config) => new IliadboxClient(config);

let transport = defaultTransport;

function __setTransport(factory) {
  transport = factory || defaultTransport;
}

function descriptor() {
  return {
    ui: {
      sections: [
        {
          title: "Connection",
          rows: [
            { type: "value", key: "wan_state", label: "Internet" },
            { type: "value", key: "wan_ip", label: "Public address" },
            { type: "value", key: "rate_down", label: "Download", format: "raw", unit: "B/s" },
            { type: "value", key: "rate_up", label: "Upload", format: "raw", unit: "B/s" },
            { type: "value", key: "clients", label: "Connected devices" },
          ],
        },
        {
          title: "Box",
          rows: [
            { type: "value", key: "box_model", label: "Model" },
            { type: "value", key: "box_firmware", label: "Firmware" },
            { type: "value", key: "box_uptime", label: "Uptime" },
            { type: "value", key: "box_temperature", label: "Temperature", format: "celsius" },
            { type: "toggle", key: "wifi", label: "Wi-Fi" },
            { type: "button", key: "reboot", label: "Reboot box" },
          ],
        },
      ],
    },
  };
}

function configuredPeople(config) {
  // A person is configured as soon as their phone is mapped (deviceName). The
  // display name is optional: when blank we fall back to the phone's own name,
  // so a saved person still registers a presence sensor instead of being
  // silently dropped (which made saved people invisible in the app).
  return ((config && config.people) || []).filter((p) => p && p.deviceName);
}

function personName(person) {
  const name = person && person.name ? String(person.name).trim() : "";
  if (name) return name;
  return person && person.deviceName ? String(person.deviceName).trim() : "";
}

function presenceDeviceId(name) {
  return `iliad-${slugify(name)}`;
}

// Evaluate every mapped person against one box device-list snapshot and
// publish occupancy. The tracker owns home/away hysteresis; a poll that could
// not fetch the list is skipped entirely so a box/network error never reads
// as everybody leaving.
function updatePresence(state, devices) {
  const people = state.people;
  if (!people || people.length === 0) return;
  if (!Array.isArray(devices)) return;

  for (const person of people) {
    const name = personName(person);
    if (personSeen(devices, person.deviceName)) {
      state.presence.seen(name);
    } else {
      state.presence.checkAway(name);
    }
    // While a freshly started tracker is still unknown, publishing 0 would
    // fabricate an away transition on every plugin restart (a home phone that
    // happens to doze through the first poll would look like it left).
    if (state.presence.isSettled(name)) {
      state.api.updateDeviceState(presenceDeviceId(name), {
        occupancy: state.presence.isHome(name) ? 1 : 0,
      });
    }
  }
}

async function refresh(state) {
  if (state.inflight || state.stopped) return;
  state.inflight = true;
  try {
    const data = await state.client.getState();
    const patch = {};
    for (const key of [
      "box_model", "box_firmware", "box_uptime", "box_temperature", "wan_state",
      "wan_ip", "rate_down", "rate_up", "clients", "online",
    ]) {
      if (data[key] !== undefined && data[key] !== null) patch[key] = data[key];
    }
    state.api.updateDeviceState(state.deviceId, patch);
    updatePresence(state, data.devices);
    state.backoff = state.baseMs;
  } catch (err) {
    log("warn", `Box poll failed: ${err.message}`);
    state.api.updateDeviceState(state.deviceId, { online: false });
    state.backoff = Math.min(state.backoff * 2, MAX_POLL_MS);
  } finally {
    state.inflight = false;
    schedule(state);
  }
}

function schedule(state) {
  if (state.stopped) return;
  state.timer = setTimeout(() => refresh(state), state.backoff);
  state.timer.unref();
}

function __pollOnce() {
  return active ? refresh(active) : Promise.resolve();
}

function wireActions(api) {
  return api.onAction(async (action, params = {}) => {
    const config = api.getConfig() || {};
    if (action === "testConfig") {
      try {
        const client = transport(config);
        await client.discover();
        const state = await client.getState();
        return { ok: true, message: `Connected to ${state.box_model} — ${state.wan_state || "status unknown"}.` };
      } catch (err) {
        return { ok: false, message: `Could not reach the box: ${err.message}` };
      }
    }
    if (action === "scanBoxDevices") {
      try {
        const client = transport(config);
        const hosts = await client.getHosts();
        return { candidates: phoneCandidates(hosts) };
      } catch (err) {
        return { candidates: [], message: `Could not read the box device list: ${err.message}` };
      }
    }
    if (action === "pairStart") {
      try {
        const client = transport(config);
        const result = await client.requestAuthorization();
        pairing = { trackId: result.trackId, appToken: result.appToken };
        return {
          ok: true,
          message: "Approve Doimus on the box display now, then wait — this continues automatically.",
          track_id: result.trackId,
        };
      } catch (err) {
        return { ok: false, message: `Pairing request failed: ${err.message}` };
      }
    }
    if (action === "pairStatus") {
      if (!pairing) return { ok: false, message: "Start pairing first." };
      try {
        const client = transport(config);
        const result = await client.authorizationStatus(pairing.trackId);
        const status = result && typeof result === "object" ? result.status : result;
        if (status !== "granted") {
          return { ok: false, message: `Waiting for approval on the box (${status || "pending"}).` };
        }
        tokenSaver(pairing.appToken);
        pairing = null;
        return { ok: true, message: "Paired. Doimus can now read the box." };
      } catch (err) {
        return { ok: false, message: `Pairing check failed: ${err.message}` };
      }
    }
    throw new Error(`unknown action: ${action}`);
  });
}

function start(config, api) {
  log = (level, msg) => api.log(level, `[IliadBox] ${msg}`);
  disposeAction = wireActions(api);

  const people = configuredPeople(config);
  const awaySeconds = Number(config.awayDelay);
  const awayDelayMs = (Number.isFinite(awaySeconds) ? awaySeconds : DEFAULT_AWAY_DELAY_S) * 1000;
  const presence = new PresenceTracker({
    awayDelay: awayDelayMs,
    onStateChange: (name, home) => log("info", `${name}: ${home ? "home" : "away"}`),
  });

  active = {
    api, client: null, deviceId: "iliadbox-local", timer: null,
    baseMs: Math.max(10, Number(config.pollInterval) || 60) * 1000,
    backoff: 0, inflight: false, stopped: true,
    people, presence,
  };
  active.backoff = active.baseMs;

  const client = transport(config);
  if (!client.appToken) {
    log("warn", "Not paired yet — run pairing from the plugin config");
    return;
  }

  api.registerDevice({
    id: "iliadbox-local",
    name: config.name || "IliadBox",
    type: "bridge",
    capabilities: ["online", "wifi", "reboot"],
    state: { online: false },
    metadata: descriptor(),
  });

  for (const person of people) {
    const name = personName(person);
    const personId = slugify(name);
    api.registerDevice({
      id: presenceDeviceId(name),
      name: name,
      type: "presence_sensor",
      capabilities: ["occupancy", "presence_feeder"],
      // Omit occupancy at registration: the hub preserves the persisted state
      // for keys a re-registering plugin does not provide, and publishing a
      // default 0 here would drop people-at-home to 0 on every plugin/hub
      // restart (firing spurious "someone arrived" automations once the first
      // poll sees the phone again). The first settled poll publishes the value.
      state: {},
      metadata: {
        person_id: personId,
        source: "iliadbox",
        activity: {
          occupancy: { label: "Occupancy" },
        },
        ui: {
          sections: [
            {
              title: "Presence",
              rows: [{ type: "value", key: "occupancy", label: "Present" }],
            },
          ],
        },
      },
    });
    log("info", `Registered presence sensor: ${name} (${presenceDeviceId(name)})`);
  }

  disposeCommand = api.onCommand(async (id, key, value) => {
    if (id !== "iliadbox-local") return;
    try {
      if (key === "wifi") await client.setWifiEnabled(Boolean(value));
      else if (key === "reboot" && value) await client.reboot();
      else return;
      api.updateDeviceState(id, { [key]: key === "reboot" ? true : Boolean(value) });
    } catch (err) {
      log("error", `Command ${key} failed: ${err.message}`);
    }
  });

  active.client = client;
  active.stopped = false;
  schedule(active);
}

function setConfig(config) {
  const api = active && active.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (active) {
    active.stopped = true;
    if (active.timer) clearTimeout(active.timer);
    if (active.presence) active.presence.resetAll();
    active = null;
  }
  if (disposeCommand) { disposeCommand(); disposeCommand = null; }
  if (disposeAction) { disposeAction(); disposeAction = null; }
  log = null;
}

module.exports = {
  start, setConfig, stop, __setTransport, __setTokenSaver: (fn) => { tokenSaver = fn || saveToken; },
  __pollOnce, descriptor,
};
