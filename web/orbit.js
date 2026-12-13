"use strict";
/* Orbit Protocol — in-browser miniature simulation.
   Zero external resources. Invented constants; no real orbital mechanics.
   Same seeded message stream (seed 1) across policies for a given scenario. */

const POLICIES = ["orbit", "orbit_no_carry", "terrestrial", "fixed_relay"];
const SCENARIOS = ["dense_constellation", "sparse_passes", "polar_route",
                   "equatorial_gap", "ground_outage", "burst_traffic"];
const DOPPLER_CAP_KHZ = 42;      // stated cap, invented for legibility
const TTL_TICKS = 220;           // messages drop after this long undelivered
const SEED = 1;

const POLICY_NOTES = {
  orbit: "Orbit: upload on a pass over the source, carry on board (handing over between satellites when they meet), download on a pass over the destination.",
  orbit_no_carry: "No carry (ablation): delivery only if one satellite sees both stations in the same tick. Otherwise messages wait at the source and drop at their TTL.",
  terrestrial: "Terrestrial: fixed ground links, a few ticks of latency while the path is up — and nothing at all during an outage or where there is no infrastructure.",
  fixed_relay: "Fixed relay: an always-visible GEO-like relay. Constant high latency, narrow queue, almost no Doppler — availability bought with delay."
};

const SCENARIO_CFG = {
  dense_constellation: { sats: 6, omega: 0.050, rate: 0.16, src: 2.65, dst: 0.95, range: 1.0 },
  sparse_passes:       { sats: 2, omega: 0.036, rate: 0.16, src: 2.65, dst: 0.95, range: 1.0 },
  polar_route:         { sats: 4, omega: 0.046, rate: 0.16, src: -1.30, dst: 1.80, range: 1.0, polar: true },
  equatorial_gap:      { sats: 4, omega: 0.046, rate: 0.16, src: 2.95, dst: 0.20, range: 0.82, noTerrestrial: true },
  ground_outage:       { sats: 4, omega: 0.046, rate: 0.16, src: 2.65, dst: 0.95, range: 1.0, outage: true },
  burst_traffic:       { sats: 5, omega: 0.048, rate: 0.16, src: 2.65, dst: 0.95, range: 1.0, burst: true }
};

/* ---------- deterministic RNG (mulberry32) ---------- */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ---------- number words for queue counters ---------- */
const ONES = ["zero","one","two","three","four","five","six","seven","eight","nine","ten",
  "eleven","twelve","thirteen","fourteen","fifteen","sixteen","seventeen","eighteen","nineteen"];
const TENS = ["","","twenty","thirty","forty","fifty","sixty","seventy","eighty","ninety"];
function inWords(n) {
  n = Math.round(n);
  if (n < 20) return ONES[n];
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? "-" + ONES[n % 10] : "");
  if (n < 1000) return ONES[Math.floor(n / 100)] + " hundred" + (n % 100 ? " and " + inWords(n % 100) : "");
  return inWords(Math.floor(n / 1000)) + " thousand" + (n % 1000 ? " " + inWords(n % 1000) : "");
}
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const plural = (n, word) => inWords(n) + " " + word + (n === 1 ? "" : "s");

/* ---------- geometry ---------- */
const W = 960, H = 640;
const CX = 480, CY = 352, EARTH_R = 148;
const GEO = { x: CX, y: CY - 292 };

function makeSatellites(cfg) {
  const planes = cfg.polar
    ? [{ rx: 215, ry: 335, rot: 0.12 }, { rx: 235, ry: 350, rot: -0.28 },
       { rx: 205, ry: 320, rot: 0.45 }, { rx: 250, ry: 360, rot: -0.55 }]
    : [{ rx: 335, ry: 212, rot: -0.32 }, { rx: 355, ry: 228, rot: 0.10 },
       { rx: 318, ry: 200, rot: 0.42 }, { rx: 368, ry: 242, rot: -0.08 },
       { rx: 330, ry: 218, rot: 0.68 }, { rx: 348, ry: 205, rot: -0.58 }];
  const sats = [];
  for (let i = 0; i < cfg.sats; i++) {
    const p = planes[i % planes.length];
    sats.push({
      id: i + 1, name: "SAT-" + (i + 1),
      rx: p.rx, ry: p.ry, rot: p.rot,
      phase: (i * 2.399963) % (Math.PI * 2),   // golden-angle spread, deterministic
      omega: cfg.omega * (1 - (i % 3) * 0.06),
      carried: []
    });
  }
  return sats;
}
function satPos(sat, t) {
  const th = sat.phase + sat.omega * t;
  const ex = sat.rx * Math.cos(th), ey = sat.ry * Math.sin(th);
  const c = Math.cos(sat.rot), s = Math.sin(sat.rot);
  return { x: CX + ex * c - ey * s, y: CY + ex * s + ey * c, theta: th };
}
function stationPos(angle) {
  return { x: CX + EARTH_R * Math.cos(angle), y: CY + EARTH_R * Math.sin(angle), angle };
}
function inContact(sat, station, t, rangeScale) {
  const p = satPos(sat, t);
  const ux = Math.cos(station.angle), uy = Math.sin(station.angle);
  const aboveHorizon = (p.x - station.x) * ux + (p.y - station.y) * uy > 6;
  const dx = p.x - station.x, dy = p.y - station.y;
  const slant = Math.hypot(dx, dy);
  const satAngle = Math.atan2(p.y - CY, p.x - CX);
  let sep = Math.abs(satAngle - station.angle) % (Math.PI * 2);
  if (sep > Math.PI) sep = Math.PI * 2 - sep;
  return aboveHorizon && sep < 1.12 && slant < 305 * rangeScale;
}
/* Doppler from radial velocity: approaching = positive, receding = negative. */
function dopplerKhz(sat, station, t) {
  const d0 = Math.hypot(satPos(sat, t).x - station.x, satPos(sat, t).y - station.y);
  const p1 = satPos(sat, t + 1);
  const d1 = Math.hypot(p1.x - station.x, p1.y - station.y);
  const radial = d0 - d1;                    // > 0 while closing on the station
  return Math.max(-DOPPLER_CAP_KHZ, Math.min(DOPPLER_CAP_KHZ, radial * 2.9));
}

/* ---------- simulation state ---------- */
const sim = {
  policy: "orbit", scenario: "dense_constellation",
  tick: 0, frac: 0, playing: true, speed: 3,
  sats: [], src: null, dst: null, cfg: null,
  waiting: [], relayQueue: [], transit: [],
  delivered: 0, dropped: 0, handovers: 0, latencySum: 0,
  arrivals: [], nextMsgId: 1, flashes: [], contacts: []
};

function buildArrivals(cfg) {
  /* Identical seeded stream across policies for this scenario. */
  const rng = mulberry32(SEED * 7919);   /* same stream every scenario; burst only reshapes its timing */
  const arrivals = [];
  for (let t = 0; t < 4000; t++) {
    let rate = cfg.rate;
    if (cfg.burst) rate = (t % 150) < 22 ? 0.85 : 0.03;   // bursts, then quiet
    if (rng() < rate) arrivals.push(t);
  }
  return arrivals;
}

function reset() {
  sim.cfg = SCENARIO_CFG[sim.scenario];
  sim.sats = makeSatellites(sim.cfg);
  sim.src = stationPos(sim.cfg.src);
  sim.dst = stationPos(sim.cfg.dst);
  sim.tick = 0; sim.frac = 0;
  sim.waiting = []; sim.relayQueue = []; sim.transit = [];
  sim.delivered = 0; sim.dropped = 0; sim.handovers = 0; sim.latencySum = 0;
  sim.nextMsgId = 1; sim.flashes = []; sim.contacts = [];
  sim.arrivals = buildArrivals(sim.cfg);
  updateReadouts();
}

function outageActive() {
  return !!(sim.cfg.outage && (sim.tick % 170) >= 55 && (sim.tick % 170) < 125);
}
function terrestrialUp() {
  if (sim.cfg.noTerrestrial) return false;
  return !outageActive();
}

function deliver(msg) {
  sim.delivered++;
  sim.latencySum += sim.tick - msg.born;
}
function flash(from, to, color) {
  sim.flashes.push({ from: { x: from.x, y: from.y }, to: { x: to.x, y: to.y }, age: 0, color });
  if (sim.flashes.length > 40) sim.flashes.shift();
}

function stepTick() {
  const t = sim.tick;
  /* arrivals from the seeded stream */
  while (sim.arrivals.length && sim.arrivals[0] <= t) {
    sim.arrivals.shift();
    sim.waiting.push({ id: sim.nextMsgId++, born: t, lastHandover: -999 });
  }
  /* contacts this tick (destination station is dark during a ground outage) */
  const dstDark = outageActive();
  sim.contacts = [];
  for (const sat of sim.sats) {
    const cs = inContact(sat, sim.src, t, sim.cfg.range);
    const cd = !dstDark && inContact(sat, sim.dst, t, sim.cfg.range);
    if (cs) sim.contacts.push({ sat, station: "source" });
    if (cd) sim.contacts.push({ sat, station: "destination" });
    sat.contactSrc = cs; sat.contactDst = cd;
  }

  if (sim.policy === "orbit") {
    for (const sat of sim.sats) {
      if (sat.contactDst) {                       // download first, freeing the hold
        let n = 2;
        while (n-- > 0 && sat.carried.length) {
          deliver(sat.carried.shift());
          flash(satPos(sat, t), sim.dst, "#2f9e8f");
        }
      }
      if (sat.contactSrc) {                       // upload
        let n = 2;
        while (n-- > 0 && sim.waiting.length) {
          sat.carried.push(sim.waiting.shift());
          flash(sim.src, satPos(sat, t), "#e8a33d");
        }
      }
    }
    /* inter-satellite handover: pass a carried message to a meeting satellite
       that is angularly closer to the destination */
    for (const a of sim.sats) {
      if (!a.carried.length) continue;
      for (const b of sim.sats) {
        if (a === b) continue;
        const pa = satPos(a, t), pb = satPos(b, t);
        if (Math.hypot(pa.x - pb.x, pa.y - pb.y) > 95) continue;
        const sepA = angularSep(pa, sim.dst), sepB = angularSep(pb, sim.dst);
        const msg = a.carried[0];
        if (sepB < sepA - 0.25 && t - msg.lastHandover > 25) {
          msg.lastHandover = t;
          b.carried.push(a.carried.shift());
          sim.handovers++;
          flash(pa, pb, "#5aa7c7");
          break;
        }
      }
    }
  } else if (sim.policy === "orbit_no_carry") {
    for (const sat of sim.sats) {
      if (sat.contactSrc && sat.contactDst) {     // simultaneous visibility only
        let n = 2;
        while (n-- > 0 && sim.waiting.length) {
          deliver(sim.waiting.shift());
          flash(sim.src, satPos(sat, t), "#e8a33d");
          flash(satPos(sat, t), sim.dst, "#2f9e8f");
        }
      }
    }
  } else if (sim.policy === "terrestrial") {
    if (terrestrialUp()) {
      let n = 3;
      while (n-- > 0 && sim.waiting.length) {
        const msg = sim.waiting.shift();
        sim.transit.push({ msg, eta: t + 3 });
      }
    }
    for (let i = sim.transit.length - 1; i >= 0; i--) {
      if (sim.transit[i].eta <= t) { deliver(sim.transit[i].msg); sim.transit.splice(i, 1); }
    }
  } else if (sim.policy === "fixed_relay") {
    if (t % 2 === 0 && sim.waiting.length) {      // narrow uplink queue
      const msg = sim.waiting.shift();
      sim.relayQueue.push({ msg, eta: t + 24 });  // constant high latency
      flash(sim.src, GEO, "#e8a33d");
    }
    if (t % 2 === 1) {
      const i = sim.relayQueue.findIndex(r => r.eta <= t);
      if (i >= 0) {
        deliver(sim.relayQueue[i].msg);
        sim.relayQueue.splice(i, 1);
        flash(GEO, sim.dst, "#2f9e8f");
      }
    }
  }

  /* TTL drops */
  const expire = list => {
    for (let i = list.length - 1; i >= 0; i--) {
      const born = list[i].born !== undefined ? list[i].born : list[i].msg.born;
      if (t - born > TTL_TICKS) { list.splice(i, 1); sim.dropped++; }
    }
  };
  expire(sim.waiting);
  for (const sat of sim.sats) expire(sat.carried);
  expire(sim.relayQueue);

  sim.tick++;
}
function angularSep(p, station) {
  let sep = Math.abs(Math.atan2(p.y - CY, p.x - CX) - station.angle) % (Math.PI * 2);
  return sep > Math.PI ? Math.PI * 2 - sep : sep;
}
function carriedCount() { return sim.sats.reduce((s, sat) => s + sat.carried.length, 0); }

/* ---------- readouts ---------- */
const $ = id => document.getElementById(id);
let lastSummaryTick = -999;

function nearestToSource(t) {
  let best = null, bestD = Infinity;
  for (const sat of sim.sats) {
    const p = satPos(sat, t);
    const d = Math.hypot(p.x - sim.src.x, p.y - sim.src.y);
    if (d < bestD) { bestD = d; best = sat; }
  }
  return { sat: best, dist: bestD };
}

function updateReadouts() {
  const t = sim.tick + sim.frac;
  $("clock").textContent = "Tick " + sim.tick + " · 1 tick = 1 minute (modelling choice)";

  const contactText =
    sim.policy === "fixed_relay" ? "Fixed relay in view of both stations"
    : sim.policy === "terrestrial" ? (terrestrialUp() ? "Ground path up" : "Ground path down")
    : sim.contacts.length
      ? "In contact: " + sim.contacts.map(c => c.sat.name + " with " + c.station).join("; ")
      : "No station contact — messages wait, or ride on board";
  $("contact-line").textContent = contactText;

  /* Doppler */
  const { sat, dist } = nearestToSource(t);
  const inRange = sat && inContact(sat, sim.src, t, sim.cfg.range);
  const khz = sat ? dopplerKhz(sat, sim.src, t) : 0;
  $("doppler-num").textContent = (khz >= 0 ? "+" : "−") + Math.abs(khz).toFixed(1);
  $("doppler-marker").style.left = (50 + (khz / DOPPLER_CAP_KHZ) * 48) + "%";
  let words;
  if (!sat || dist > 430) {
    words = "No satellite anywhere near the source station.";
  } else if (Math.abs(khz) < 1.5) {
    words = sat.name + " is near overhead the source station — the shift crosses zero here, mid-pass.";
  } else if (khz > 0) {
    words = sat.name + " is approaching the source station" + (inRange ? " (in contact)" : "") +
      "; the carrier is shifted up by " + khz.toFixed(1) + " kHz and sliding toward zero.";
  } else {
    words = sat.name + " is receding from the source station" + (inRange ? " (in contact)" : "") +
      "; the carrier is shifted down by " + Math.abs(khz).toFixed(1) + " kHz. The sign has flipped across the pass.";
  }
  if (sim.policy === "terrestrial") words += " The wired path itself has no Doppler; this tracks the nearest LEO pass.";
  if (sim.policy === "fixed_relay") words += " The fixed relay itself sits still, so its own shift is near zero.";
  $("doppler-words").textContent = words;

  /* queues in words */
  const waiting = sim.waiting.length, carried = carriedCount();
  const relay = sim.relayQueue.length, transit = sim.transit.length;
  const parts = [
    cap(plural(waiting, "message")) + (waiting === 1 ? " is" : " are") + " waiting at the source",
    plural(carried, "message") + (carried === 1 ? " is" : " are") + " carried on board satellites"
  ];
  if (relay) parts.push(plural(relay, "message") + (relay === 1 ? " is" : " are") + " in the fixed-relay queue");
  if (transit) parts.push(plural(transit, "message") + (transit === 1 ? " is" : " are") + " crossing the ground links");
  parts.push(plural(sim.delivered, "message") + (sim.delivered === 1 ? " has" : " have") + " been delivered");
  parts.push(sim.dropped === 0 ? "none dropped" : plural(sim.dropped, "message") + " dropped at the TTL");
  $("queue-words").textContent = parts.join(", ") + ".";

  $("m-delivered").textContent = sim.delivered;
  $("m-latency").textContent = sim.delivered
    ? (sim.latencySum / sim.delivered).toFixed(1) + " ticks" : "—";
  $("m-handovers").textContent = sim.handovers;
  $("m-dropped").textContent = sim.dropped;
  $("policy-note").textContent = POLICY_NOTES[sim.policy];

  if (sim.tick - lastSummaryTick >= 30) {
    lastSummaryTick = sim.tick;
    $("stage-summary").textContent =
      "Tick " + sim.tick + ". " + contactText + ". " + $("queue-words").textContent;
  }
}

/* ---------- drawing ---------- */
const canvas = $("stage");
const ctx = canvas.getContext("2d");
const stars = (() => {
  const rng = mulberry32(42), out = [];
  for (let i = 0; i < 170; i++) out.push({ x: rng() * W, y: rng() * H, r: rng() * 1.4 + 0.3, a: 0.25 + rng() * 0.65 });
  return out;
})();
const landBlobs = (() => {
  const rng = mulberry32(7), out = [];
  for (let i = 0; i < 26; i++) {
    const a = rng() * Math.PI * 2, d = rng() * EARTH_R * 0.78;
    out.push({ x: CX + d * Math.cos(a), y: CY + d * Math.sin(a), r: 12 + rng() * 34 });
  }
  return out;
})();

function drawSatellite(x, y, angle, scale, dim, label, badge) {
  ctx.save();
  ctx.translate(x, y); ctx.rotate(angle); ctx.scale(scale, scale);
  ctx.globalAlpha = dim ? 0.45 : 1;
  ctx.fillStyle = "#31597a";                       // solar panels
  ctx.fillRect(-26, -5, 18, 10); ctx.fillRect(8, -5, 18, 10);
  ctx.strokeStyle = "#7fb2cf"; ctx.lineWidth = 1;
  ctx.strokeRect(-26, -5, 18, 10); ctx.strokeRect(8, -5, 18, 10);
  ctx.beginPath(); ctx.moveTo(-17, -5); ctx.lineTo(-17, 5);
  ctx.moveTo(17, -5); ctx.lineTo(17, 5); ctx.stroke();
  ctx.fillStyle = "#e9eef2";                       // bus
  ctx.fillRect(-7, -7, 14, 14);
  ctx.strokeStyle = "#94a9b8"; ctx.strokeRect(-7, -7, 14, 14);
  ctx.fillStyle = "#e8a33d";
  ctx.beginPath(); ctx.arc(0, 0, 3, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
  if (label) {
    ctx.save();
    ctx.globalAlpha = dim ? 0.55 : 0.95;
    ctx.fillStyle = "#d7e6f0"; ctx.font = "600 11px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(label, x, y - 18 * scale);
    ctx.restore();
  }
  if (badge > 0) {                                 // carried-message badge
    ctx.save();
    ctx.fillStyle = "#e8a33d";
    ctx.beginPath(); ctx.arc(x + 16, y + 13, 9, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "#0b1622"; ctx.font = "700 11px system-ui, sans-serif";
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText(String(badge), x + 16, y + 13.5);
    ctx.restore();
  }
}

function drawStation(station, label, active, queueDots) {
  const ux = Math.cos(station.angle), uy = Math.sin(station.angle);
  /* contact footprint arc on the surface */
  ctx.save();
  ctx.strokeStyle = active ? "rgba(232,163,61,0.85)" : "rgba(127,178,207,0.30)";
  ctx.lineWidth = active ? 3.5 : 2;
  ctx.beginPath();
  ctx.arc(CX, CY, EARTH_R + 7, station.angle - 0.95, station.angle + 0.95);
  ctx.stroke();
  ctx.restore();

  const tipX = station.x + ux * 16, tipY = station.y + uy * 16;
  ctx.save();
  ctx.strokeStyle = "#f0e9d8"; ctx.lineWidth = 2.5;
  ctx.beginPath(); ctx.moveTo(station.x, station.y); ctx.lineTo(tipX, tipY); ctx.stroke();
  ctx.fillStyle = active ? "#e8a33d" : "#f0e9d8";  // dish
  ctx.beginPath(); ctx.arc(tipX, tipY, active ? 6 : 5, 0, Math.PI * 2); ctx.fill();
  if (active) {
    ctx.strokeStyle = "rgba(232,163,61,0.55)"; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(tipX, tipY, 12, 0, Math.PI * 2); ctx.stroke();
  }
  ctx.fillStyle = "#ffffff"; ctx.font = "700 13px system-ui, sans-serif";
  ctx.textAlign = "center";
  const lx = station.x + ux * 34, ly = station.y + uy * 34;
  ctx.shadowColor = "rgba(0,0,0,0.6)"; ctx.shadowBlur = 4;
  ctx.fillText(label, lx, ly);
  ctx.restore();

  /* waiting-queue dots beside the source */
  if (queueDots > 0) {
    ctx.save();
    ctx.fillStyle = "#e8a33d";
    const n = Math.min(queueDots, 14);
    for (let i = 0; i < n; i++) {
      const px = station.x + ux * 30 + (i % 7) * 11 - 33;
      const py = station.y + uy * 30 + 16 + Math.floor(i / 7) * 11;
      ctx.beginPath(); ctx.arc(px, py, 4, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
  }
}

function beam(from, to, color, t) {
  ctx.save();
  const grad = ctx.createLinearGradient(from.x, from.y, to.x, to.y);
  grad.addColorStop(0, color + "cc"); grad.addColorStop(1, color + "44");
  ctx.strokeStyle = grad; ctx.lineWidth = 2.5;
  ctx.setLineDash([7, 6]); ctx.lineDashOffset = -t * 22;
  ctx.beginPath(); ctx.moveTo(from.x, from.y); ctx.lineTo(to.x, to.y); ctx.stroke();
  ctx.setLineDash([]);
  for (let i = 0; i < 3; i++) {                    // packets riding the beam
    const f = ((t * 0.55 + i / 3) % 1);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(from.x + (to.x - from.x) * f, from.y + (to.y - from.y) * f, 3.4, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function draw() {
  const t = sim.tick + sim.frac;
  ctx.clearRect(0, 0, W, H);

  for (const s of stars) {
    ctx.fillStyle = "rgba(220,235,245," + s.a + ")";
    ctx.beginPath(); ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2); ctx.fill();
  }

  const dimLeo = sim.policy === "terrestrial" || sim.policy === "fixed_relay";

  /* orbit arcs */
  for (const sat of sim.sats) {
    ctx.save();
    ctx.translate(CX, CY); ctx.rotate(sat.rot);
    ctx.strokeStyle = dimLeo ? "rgba(127,178,207,0.13)" : "rgba(127,178,207,0.30)";
    ctx.lineWidth = 1.4; ctx.setLineDash([5, 7]);
    ctx.beginPath(); ctx.ellipse(0, 0, sat.rx, sat.ry, 0, 0, Math.PI * 2); ctx.stroke();
    ctx.restore();
  }

  /* terrestrial ground arc */
  if (sim.policy === "terrestrial") {
    const up = terrestrialUp();
    ctx.save();
    ctx.strokeStyle = up ? "#2f9e8f" : "rgba(209,96,77,0.8)";
    ctx.lineWidth = 3.5;
    if (!up) ctx.setLineDash([4, 8]);
    ctx.beginPath();
    /* short way round the surface, lifted slightly off it */
    let a0 = sim.cfg.src, a1 = sim.cfg.dst;
    let diff = ((a1 - a0) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
    if (diff > Math.PI) diff -= Math.PI * 2;
    for (let i = 0; i <= 60; i++) {
      const a = a0 + diff * (i / 60);
      const r = EARTH_R + 14 + Math.sin((i / 60) * Math.PI) * 16;
      const x = CX + r * Math.cos(a), y = CY + r * Math.sin(a);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke(); ctx.setLineDash([]);
    if (up) {
      for (let i = 0; i < 4; i++) {
        const f = (t * 0.22 + i / 4) % 1;
        const a = a0 + diff * f;
        const r = EARTH_R + 14 + Math.sin(f * Math.PI) * 16;
        ctx.fillStyle = "#7fe0cd";
        ctx.beginPath(); ctx.arc(CX + r * Math.cos(a), CY + r * Math.sin(a), 4, 0, Math.PI * 2); ctx.fill();
      }
    } else {
      ctx.fillStyle = "#f0a08f"; ctx.font = "700 14px system-ui, sans-serif"; ctx.textAlign = "center";
      ctx.fillText(sim.cfg.noTerrestrial ? "no ground infrastructure here" : "ground path down — outage",
                   CX, CY + EARTH_R + 52);
    }
    ctx.restore();
  }

  /* Earth */
  ctx.save();
  const earthGrad = ctx.createRadialGradient(CX - 55, CY - 65, 30, CX, CY, EARTH_R + 6);
  earthGrad.addColorStop(0, "#7fc4dd"); earthGrad.addColorStop(0.55, "#2f7f9f");
  earthGrad.addColorStop(1, "#17455e");
  ctx.fillStyle = earthGrad;
  ctx.beginPath(); ctx.arc(CX, CY, EARTH_R, 0, Math.PI * 2); ctx.fill();
  ctx.clip();
  ctx.fillStyle = "rgba(74,140,96,0.85)";
  for (const b of landBlobs) { ctx.beginPath(); ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2); ctx.fill(); }
  ctx.fillStyle = "rgba(232,220,180,0.35)";
  for (const b of landBlobs.slice(0, 9)) { ctx.beginPath(); ctx.arc(b.x + 8, b.y - 6, b.r * 0.45, 0, Math.PI * 2); ctx.fill(); }
  ctx.strokeStyle = "rgba(255,255,255,0.16)"; ctx.lineWidth = 1;
  for (const f of [-0.66, -0.33, 0, 0.33, 0.66]) {           // latitude lines
    ctx.beginPath();
    ctx.ellipse(CX, CY + f * EARTH_R, EARTH_R * Math.sqrt(1 - f * f), 13, 0, 0, Math.PI * 2);
    ctx.stroke();
  }
  const shade = ctx.createLinearGradient(CX - EARTH_R, CY, CX + EARTH_R, CY);
  shade.addColorStop(0, "rgba(0,0,0,0)"); shade.addColorStop(1, "rgba(4,16,28,0.45)");
  ctx.fillStyle = shade;
  ctx.fillRect(CX - EARTH_R, CY - EARTH_R, EARTH_R * 2, EARTH_R * 2);
  ctx.restore();
  ctx.save();                                                  // atmosphere rim
  ctx.strokeStyle = "rgba(127,196,221,0.55)"; ctx.lineWidth = 5;
  ctx.beginPath(); ctx.arc(CX, CY, EARTH_R + 3, 0, Math.PI * 2); ctx.stroke();
  ctx.restore();

  /* fixed relay + its beams */
  if (sim.policy === "fixed_relay") {
    beam(sim.src, GEO, "#e8a33d", t);
    beam(GEO, sim.dst, "#2f9e8f", t + 0.4);
    drawSatellite(GEO.x, GEO.y, 0, 1.55, false, "FIXED RELAY", sim.relayQueue.length);
  }

  /* contact beams (orbit policies) */
  if (!dimLeo) {
    for (const c of sim.contacts) {
      const station = c.station === "source" ? sim.src : sim.dst;
      beam(station, satPos(c.sat, t), c.station === "source" ? "#e8a33d" : "#2f9e8f", t);
    }
  }

  /* transfer flashes */
  for (const f of sim.flashes) {
    const k = Math.min(1, f.age / 14);
    ctx.save();
    ctx.globalAlpha = 1 - k;
    ctx.fillStyle = f.color;
    ctx.beginPath();
    ctx.arc(f.from.x + (f.to.x - f.from.x) * k, f.from.y + (f.to.y - f.from.y) * k, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  /* satellites */
  for (const sat of sim.sats) {
    const p = satPos(sat, t);
    const ahead = satPos(sat, t + 0.6);
    const angle = Math.atan2(ahead.y - p.y, ahead.x - p.x);
    drawSatellite(p.x, p.y, angle, 1, dimLeo, sat.name, sat.carried.length);
  }

  /* stations */
  const srcActive = sim.contacts.some(c => c.station === "source") || sim.policy === "fixed_relay";
  const dstActive = sim.contacts.some(c => c.station === "destination") || sim.policy === "fixed_relay";
  drawStation(sim.src, "Source", srcActive, sim.waiting.length);
  drawStation(sim.dst, "Destination", dstActive, 0);
  if (outageActive() && sim.policy !== "terrestrial") {
    ctx.save();
    ctx.fillStyle = "#f0a08f"; ctx.font = "700 13px system-ui, sans-serif"; ctx.textAlign = "center";
    ctx.fillText("destination station dark — ground outage", CX, CY + EARTH_R + 52);
    ctx.restore();
  }

  /* legend */
  ctx.save();
  ctx.font = "12px system-ui, sans-serif"; ctx.textAlign = "left";
  const items = [
    ["#e8a33d", "upload contact / waiting"],
    ["#2f9e8f", "download contact"],
    ["#5aa7c7", "orbit arc / handover"]
  ];
  items.forEach(([color, text], i) => {
    const y = H - 58 + i * 18;
    ctx.fillStyle = color;
    ctx.beginPath(); ctx.arc(24, y - 4, 5, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "rgba(215,230,240,0.9)";
    ctx.fillText(text, 38, y);
  });
  ctx.restore();
}

/* ---------- main loop ---------- */
let lastFrame = null;
function frame(now) {
  if (lastFrame === null) lastFrame = now;
  const dt = Math.min(0.1, (now - lastFrame) / 1000);
  lastFrame = now;
  if (sim.playing) {
    sim.frac += dt * sim.speed * 2;                 // ticks per second = speed × 2
    while (sim.frac >= 1) { sim.frac -= 1; stepTick(); }
  }
  for (const f of sim.flashes) f.age++;
  sim.flashes = sim.flashes.filter(f => f.age < 16);
  draw();
  updateReadouts();
  requestAnimationFrame(frame);
}

/* ---------- controls ---------- */
function setPressed(rowId, attr, value) {
  document.querySelectorAll("#" + rowId + " button").forEach(b => {
    b.setAttribute("aria-pressed", String(b.dataset[attr] === value));
  });
}
function setPolicy(policy) {
  if (!POLICIES.includes(policy)) return;
  sim.policy = policy;
  setPressed("policy-row", "policy", policy);
  reset();
}
function setScenario(scenario) {
  if (!SCENARIOS.includes(scenario)) return;
  sim.scenario = scenario;
  setPressed("scenario-row", "scenario", scenario);
  reset();
}
function setPlaying(playing) {
  sim.playing = playing;
  const btn = $("play-btn");
  btn.textContent = playing ? "Pause" : "Play";
  btn.setAttribute("aria-pressed", String(playing));
}

document.querySelectorAll("#policy-row button").forEach(b =>
  b.addEventListener("click", () => setPolicy(b.dataset.policy)));
document.querySelectorAll("#scenario-row button").forEach(b =>
  b.addEventListener("click", () => setScenario(b.dataset.scenario)));
$("play-btn").addEventListener("click", () => setPlaying(!sim.playing));
$("step-btn").addEventListener("click", () => { setPlaying(false); sim.frac = 0; stepTick(); draw(); updateReadouts(); });
$("reset-btn").addEventListener("click", () => { reset(); draw(); });
$("speed").addEventListener("input", e => { sim.speed = Number(e.target.value); });

document.addEventListener("keydown", e => {
  const tag = (e.target.tagName || "").toLowerCase();
  if (tag === "input" || tag === "select" || tag === "textarea") return;
  if (e.key === " " && tag !== "button") { e.preventDefault(); setPlaying(!sim.playing); }
  else if (e.key === "ArrowRight") { e.preventDefault(); setPlaying(false); sim.frac = 0; stepTick(); draw(); updateReadouts(); }
  else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
    e.preventDefault();
    sim.speed = Math.max(1, Math.min(10, sim.speed + (e.key === "ArrowUp" ? 1 : -1)));
    $("speed").value = sim.speed;
  }
  else if (["1", "2", "3", "4"].includes(e.key)) setPolicy(POLICIES[Number(e.key) - 1]);
  else if (e.key === "r" || e.key === "R") { reset(); draw(); }
});

/* ---------- boot ---------- */
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
reset();
draw();
updateReadouts();
if (reducedMotion) setPlaying(false);   // honour reduced-motion: start paused, Step advances
const loading = $("loading");
loading.classList.add("done");
setTimeout(() => loading.remove(), 450);
requestAnimationFrame(frame);

/* exposed for local verification */
window.__orbit = {
  sim, step(n) { for (let i = 0; i < n; i++) stepTick(); draw(); updateReadouts(); },
  setPolicy, setScenario, setPlaying, dopplerKhz, inWords,
  state() {
    return {
      policy: sim.policy, scenario: sim.scenario, tick: sim.tick,
      waiting: sim.waiting.length, carried: carriedCount(),
      relay: sim.relayQueue.length, transit: sim.transit.length,
      delivered: sim.delivered, dropped: sim.dropped, handovers: sim.handovers,
      meanLatency: sim.delivered ? sim.latencySum / sim.delivered : null,
      contacts: sim.contacts.map(c => c.sat.name + ":" + c.station)
    };
  }
};
