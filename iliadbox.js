"use strict";

// Clean-room Freebox OS client for the IliadBox. Endpoint paths and pairing
// steps are protocol facts from the box's own API and public Home Assistant
// documentation; no upstream Python code is included.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { httpFetch } = require("./http");

const APP_ID = "doimus.iliadbox";
const APP_NAME = "Doimus";
const APP_VERSION = "1.0.0";
const DEVICE_NAME = "Doimus hub";
const TIMEOUT_MS = 10000;

function tokenPath() {
  const dir = process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus");
  return path.join(dir, "doimus-iliadbox-token.json");
}

function loadToken() {
  try {
    const data = JSON.parse(fs.readFileSync(tokenPath(), "utf8"));
    return typeof data.appToken === "string" && data.appToken ? data.appToken : null;
  } catch (_) {
    return null;
  }
}

function saveToken(appToken) {
  const file = tokenPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ appToken }), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

class IliadboxClient {
  constructor({ host, port, useSsl, verifySsl, appToken }) {
    const scheme = useSsl ? "https" : "http";
    this.root = `${scheme}://${host || "192.168.1.254"}:${port || (useSsl ? 443 : 80)}`;
    this.verifySsl = Boolean(verifySsl);
    this.appToken = appToken || loadToken();
    this.sessionToken = null;
  }

  async discover() {
    const response = await httpFetch(`${this.root}/api_version`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} from the box`);
    const info = await response.json();
    const major = String(info.api_version || "8.0").split(".")[0];
    const base = info.api_base_url || "/api/";
    this.base = `${this.root}${base.replace(/\/+$/, "")}/v${major}/`;
    this.info = info;
    return info;
  }

  async request(method, route, body, auth = true, retry = true) {
    if (!this.base) await this.discover();
    if (auth && !this.sessionToken) await this.openSession();
    const headers = {};
    if (auth) headers["X-Fbx-App-Auth"] = this.sessionToken;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await httpFetch(`${this.base}${route}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const data = await response.json();
    if (data.success) return data.result;
    if (auth && retry && (data.error_code === "auth_required" || data.error_code === "invalid_session")) {
      this.sessionToken = null;
      return this.request(method, route, body, auth, false);
    }
    if (data.error_code === "insufficient_rights") {
      const missing = data.missing_right || "settings";
      throw new Error(
        `The box did not allow this action: Doimus lacks "${missing}" permission. ` +
          `Open http://${this.root.split("://")[1].split(":")[0]} → Access management → Applications → Doimus, enable it and retry.`,
      );
    }
    throw new Error(`The box refused ${route}: ${data.error_code || data.msg || "unknown error"}`);
  }

  async requestAuthorization() {
    const result = await this.request(
      "POST", "login/authorize/",
      { app_id: APP_ID, app_name: APP_NAME, app_version: APP_VERSION, device_name: DEVICE_NAME },
      false,
    );
    this.appToken = result.app_token;
    return { appToken: result.app_token, trackId: result.track_id };
  }

  async authorizationStatus(trackId) {
    return this.request("GET", `login/authorize/${trackId}`, undefined, false);
  }

  async openSession() {
    if (!this.appToken) throw new Error("No app token — accept the pairing request on the box first");
    const login = await this.request("GET", "login/", undefined, false);
    const password = crypto
      .createHmac("sha1", this.appToken)
      .update(login.challenge)
      .digest("hex");
    const result = await this.request(
      "POST", "login/session/", { app_id: APP_ID, password }, false,
    );
    this.sessionToken = result.session_token;
    return result;
  }

  // Connected-device list, trimmed to the fields presence/UI need. The raw
  // payload also carries MAC/IP/ids; they are dropped so they never get
  // logged or written into device state.
  async getHosts() {
    const raw = await this.request("GET", "lan/browser/pub/");
    const list = Array.isArray(raw) ? raw : [];
    return list.map((h) => ({
      names: Array.isArray(h.names)
        ? h.names.map((n) => ({ name: n && n.name, source: n && n.source })).filter((n) => n.name)
        : [],
      primary_name: h.primary_name || null,
      default_name: h.default_name || null,
      domain_name: h.domain_name || null,
      host_type: h.host_type || null,
      active: h.active === true,
      reachable: h.reachable === true,
      last_activity: Number(h.last_activity || h.last_time_reachable || 0) || 0,
    }));
  }

  async getState() {
    const [connection, system, devices] = await Promise.all([
      this.request("GET", "connection/"),
      this.request("GET", "system/"),
      this.getHosts(),
    ]);
    const onlineHosts = devices.filter((host) => host.active !== false).length;
    return {
      box_model: this.info?.box_model_name || "IliadBox",
      box_firmware: system?.firmware_version || null,
      box_uptime: system?.uptime || null,
      box_temperature: Array.isArray(system?.sensors)
        ? (system.sensors.find((sensor) => sensor.id === "temp_t1")?.value ?? null)
        : null,
      wan_state: connection?.state || null,
      wan_ip: connection?.ipv4 || null,
      rate_down: connection?.rate_down || null,
      rate_up: connection?.rate_up || null,
      clients: onlineHosts,
      devices,
      online: true,
    };
  }

  async setWifiEnabled(enabled) {
    await this.request("PUT", "wifi/config/", { enabled: Boolean(enabled) });
  }

  async reboot() {
    await this.request("POST", "system/reboot/");
  }
}

module.exports = { IliadboxClient, loadToken, saveToken, tokenPath };
