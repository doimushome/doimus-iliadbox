"use strict";

// Presence helpers for the IliadBox connected-device list.
//
// The box keeps one host record per (private) Wi-Fi identity, and phones
// rotate their private address / re-join over time, so the same iPhone shows
// up as many historical rows (matteos-iphone.home, matteos-iphone1.home, ...).
// MAC/IP are therefore not a stable key: the phone's broadcast name is. The
// mDNS/domain name is also what disambiguates two phones whose DHCP host name
// is both the generic "iPhone".

const GENERIC_SLUGS = new Set([
  "", "iphone", "ipad", "ipod", "android", "phone", "smartphone", "mobile", "tablet",
]);

function slugify(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// "matteos-iphone2.home" -> "matteos-iphone": drop the box's duplicate suffix.
function domainCore(domainName) {
  const first = String(domainName || "").split(".")[0];
  return first.replace(/-?\d+$/, "");
}

function addSlug(set, value) {
  const slug = slugify(value);
  if (slug) set.add(slug);
}

// Every identity name one host record is known by, as normalized slugs.
function hostSlugs(host) {
  const slugs = new Set();
  if (Array.isArray(host.names)) {
    for (const n of host.names) {
      if (n && n.name) addSlug(slugs, n.name);
    }
  }
  addSlug(slugs, host.primary_name);
  addSlug(slugs, host.default_name);
  addSlug(slugs, domainCore(host.domain_name));
  return slugs;
}

function isGenericSlug(slug) {
  return GENERIC_SLUGS.has(slug);
}

// Best human-facing name for a host: prefer a specific mDNS/UPnP name over
// the generic DHCP/primary "iPhone"/"Android".
function bestHostName(host) {
  const names = Array.isArray(host.names) ? host.names : [];
  const specific = (value) => value && !isGenericSlug(slugify(value));
  const bySource = (source) =>
    names.find((n) => n && n.source === source && specific(n.name));

  const mdns = bySource("mdns");
  if (mdns) return mdns.name;
  const upnp = bySource("upnp");
  if (upnp) return upnp.name;

  for (const value of [host.primary_name, host.default_name]) {
    if (specific(value)) return value;
  }
  const anyName = names.find((n) => n && specific(n.name));
  if (anyName) return anyName.name;

  const core = domainCore(host.domain_name);
  if (specific(core)) return core;

  return (
    host.primary_name ||
    host.default_name ||
    (names[0] && names[0].name) ||
    "Unknown device"
  );
}

// The box's own online state. active/reachable are both true for a phone on
// the Wi-Fi; historical rows are false/false.
function hostIsPresent(host) {
  return !!host && (host.active === true || host.reachable === true);
}

function hostLastActivity(host) {
  return Number(host && (host.last_activity || host.last_time_reachable)) || 0;
}

// Dedupe phone/tablet-like hosts into the config Scan picker candidates.
// Generic ambiguous rows (a bare "iPhone" shared by several devices) are
// skipped when no more specific identity exists.
function phoneCandidates(hosts) {
  const list = Array.isArray(hosts) ? hosts : [];
  const phones = list.filter((h) => {
    const type = String(h.host_type || "").toLowerCase();
    if (type === "smartphone" || type === "tablet") return true;
    for (const slug of hostSlugs(h)) {
      if (/iphone|ipad|android|galaxy|pixel|phone|mobile/.test(slug)) return true;
    }
    return false;
  });

  const bySlug = new Map();
  for (const host of phones) {
    const name = bestHostName(host);
    const slug = slugify(name);
    if (!slug || isGenericSlug(slug)) continue;

    const reachable = hostIsPresent(host);
    const last = hostLastActivity(host);
    const existing = bySlug.get(slug);
    if (!existing) {
      bySlug.set(slug, { name, reachable, last });
      continue;
    }
    if (reachable && !existing.reachable) {
      existing.reachable = true;
      existing.name = name;
    }
    if (last > existing.last) existing.last = last;
  }

  return [...bySlug.values()]
    .sort((a, b) => Number(b.reachable) - Number(a.reachable) || b.last - a.last)
    .map((c) => ({
      name: c.name,
      label: `${c.name}${c.reachable ? " · connected" : ""}`,
    }));
}

// True when any currently-present host record carries the mapped phone name.
function personSeen(hosts, deviceName) {
  const target = slugify(deviceName);
  if (!target) return false;
  for (const host of Array.isArray(hosts) ? hosts : []) {
    if (!hostIsPresent(host)) continue;
    if (hostSlugs(host).has(target)) return true;
  }
  return false;
}

// Last-seen hysteresis, mirroring doimus-lan-presence: a phone dozes and drops
// Wi-Fi briefly while still home, so one missed poll never reads as away.
//   unknown -> home (first sighting) ; home -> away (awayDelay unseen).
class PresenceTracker {
  constructor({ awayDelay = 180000, onStateChange = () => {} } = {}) {
    this.awayDelay = awayDelay;
    this.onStateChange = onStateChange;
    this._people = new Map();
  }

  _person(id) {
    let person = this._people.get(id);
    if (!person) {
      person = { home: false, lastSeenAt: 0, settled: false };
      this._people.set(id, person);
    }
    return person;
  }

  seen(id) {
    const person = this._person(id);
    person.lastSeenAt = Date.now();
    person.settled = true;
    if (!person.home) {
      person.home = true;
      this.onStateChange(id, true);
    }
  }

  checkAway(id) {
    const person = this._person(id);
    // A fresh tracker starts unknown: give the phone the same awayDelay grace
    // from the first failed poll instead of declaring it gone immediately.
    if (person.lastSeenAt === 0) {
      person.lastSeenAt = Date.now();
      return;
    }
    if (Date.now() - person.lastSeenAt >= this.awayDelay) {
      person.settled = true;
      if (person.home) {
        person.home = false;
        this.onStateChange(id, false);
      }
    }
  }

  isHome(id) {
    const person = this._people.get(id);
    return !!person && person.home;
  }

  isSettled(id) {
    const person = this._people.get(id);
    return !!person && person.settled;
  }

  resetAll() {
    this._people.clear();
  }
}

module.exports = {
  slugify,
  phoneCandidates,
  personSeen,
  PresenceTracker,
};
