# doimus-iliadbox

IliadBox through its own Freebox OS API, over the LAN only. No Iliad cloud account and
no external Python libraries.

## Setup

1. Install the plugin from the Doimus app's **Add plugin** catalog (or paste this repo's
   git URL under **Manual**).
2. Save the box address (default `192.168.1.254`). Keep HTTP on port 80 unless you have
   configured HTTPS on the box; with HTTPS by IP, leave certificate verification off.
3. Run **Pair with the box** from the plugin's actions, approve **Doimus** on the box
   display, then wait — the plugin polls the approval status and finishes on its own.
4. The router card appears once pairing completes. If Wi-Fi and reboot fail, open
   `http://<box-address>` → **Access management** → **Applications** → **Doimus**, enable
   **Modify settings**, and retry. Reads work with the default permissions.

The app token is stored in `doimus-iliadbox-token.json` under the hub data directory,
mode `0600`. Revoking the app on the box requires pairing again.

## Config

| Field | Required | Description |
|---|---|---|
| Box address | yes | LAN IP or hostname, default `192.168.1.254`. |
| Port | no | 80 (HTTP) or 443 (HTTPS). |
| Use HTTPS | no | Encrypt LAN traffic; certificate verification is off by default for IP addresses. |
| Poll interval | no | Status refresh in seconds (default 60). |

## Devices

| Device | Type | Capabilities |
|---|---|---|
| Box | `bridge` | `online`, `wifi`, `reboot` |
| Presence sensor (per person) | `presence_sensor` | `occupancy`, `presence_feeder` |

The router card shows connection state, public address, live up/down rates, connected
devices, model, firmware, uptime and temperature. Guest Wi-Fi management is not included.

## Presence (optional)

The box's connected-device list can feed home/away presence alongside BLE and generic
LAN presence. Under **People**, add one row per person, use the same **Name** as your
other presence sources, and pick their phone from **Phone in the box → Scan**. The plugin
publishes a `presence_sensor` per person; the hub's **People at home** aggregate merges it
with BLE/LAN by `person_id` and counts each person once.

Matching is by the phone's broadcast/mDNS name — phones rotate private Wi-Fi addresses,
so MAC/IP are not a stable key — and a phone is marked away only after it stays
unreachable for a few polls, so Wi-Fi doze does not cause flapping. `doimus-lan-presence`
remains the router-agnostic fallback for boxes without this API.

## Tests

```bash
npm test
```

## License

MIT — see [LICENSE.md](./LICENSE.md). No code from `Bassysta/ha-iliadbox` is included;
the API paths are protocol facts and this implementation was written independently.
