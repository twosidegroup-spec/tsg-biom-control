/* TSG Biom Control — dashboard logic.
 *
 * Reads scan records and palm-bank SUMMARIES from the owner's own
 * TSG Biom API (GET /api/scans, GET /api/profiles?summary=1,
 * header x-read-key) and renders them. Since v62 the dashboard
 * never downloads full template banks just to show counts: the
 * summary endpoint returns counts, bank versions, encryption
 * state, owner device and tombstone flags only — no template
 * strings cross the wire. No sample or placeholder data
 * anywhere: every number on the page comes from the API
 * response.
 *
 * Login (v63): password-only. The endpoint + read key are kept
 * in this browser SEALED — AES-GCM under a key derived from the
 * dashboard password with PBKDF2-SHA-256 (600,000 iterations) —
 * never in plain text at rest, and the password itself is never
 * stored anywhere: a correct password is simply one whose
 * derived key opens the seal (the GCM tag is the check). First
 * run asks for the read key once and seals it under the
 * password; every later visit asks only for the password, and
 * no API call is made before it unlocks. A browser that still
 * holds the pre-v63 plaintext key is migrated: set the password
 * once, the key is sealed, the plaintext is deleted.
 *
 * v78: the connection setup no longer fronts the dashboard. It
 * lives in a Settings page (Connection section: endpoint, read
 * key, and the new ADMIN key — all sealed under the same
 * password) reached from a quiet first-run notice when no seal
 * exists, and from the sidebar once unlocked. The front door is
 * the password-only lock whenever a seal exists. The person
 * view gains the server-stamped network capture, the palm as a
 * sealed-bank fingerprint (code, never an image — none exists),
 * the wallet ledger mirror, and Block/Unblock control backed
 * by the API's admin endpoints.
 *
 * v83 (Phase 2 rebuild): job-named navigation (Overview, People,
 * Research Frames, Admin Log, Settings) with one global search;
 * per-section independent loading (a failing endpoint degrades
 * only its own section, with its own retry); the Research Frames
 * section NEVER vanishes silently — it always renders an
 * explanatory state (no admin key / load failed / loaded);
 * auto-refresh is ON by default, its preference persists across
 * lock/unlock in its own storage key, and a visible freshness
 * line states Live/Stale; seal format, crypto and storage keys
 * are UNCHANGED from v82 (byte-compatible unlock).
 *
 * The pure core (fetch, stats, filtering, HTML rendering, and
 * the seal/unseal crypto) is kept free of DOM access and
 * exported as window.TsgBiomCore (and as a Node module when
 * loaded outside a browser) so the exact data path shipped to
 * the page can be exercised headlessly. */
(function () {
  'use strict';

  /* v87 (P5b, 2026-12-01): this console's own build stamp. The
     console has no service worker, but index.html loads its
     assets through versioned URLs carrying this stamp, so an
     HTTP-cached copy of app.js cannot silently outlive a deploy
     (the app's v103 stale-shell trap, lighter form). The test
     suite pins the HTML URLs to this value — bump both together. */
  var BUILD_STAMP = 'v89';

  var DEFAULT_ENDPOINT = 'https://tsg-biom-api.vercel.app';
  var LS_ENDPOINT = 'tsgBiomControl.endpoint';
  var LS_READ_KEY = 'tsgBiomControl.readKey';
  var LS_SEALED = 'tsgBiomControl.sealed';
  /* v83: the auto-refresh preference lives in its OWN key — it is
     a display preference, not a credential, so it survives
     lock/unlock (and even disconnect) without touching the seal. */
  var LS_AUTO_REFRESH = 'tsgBiomControl.autoRefresh';

  /* v84 (Chairman, 2026-11-28): plain words everywhere a person
     reads — the dashboard's homepage above all. The kind CODES in
     the records never change; only their labels do. */
  var KIND_LABELS = {
    'enrol': 'Registered',
    'verify': 'Palm check',
    'identify': 'Identified at a shop',
    'wallet-open': 'Opened wallet',
    'money-auth': 'Biom Pay',
    'topup': 'Strengthened palm',
    're-register': 'Registered again',
    'delete-all': 'Deleted account',
    'field-test': 'Field test',
    'owner-unlock': 'Owner unlock'
  };

  /* ---------------- helpers ---------------- */

  function esc(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtScore(v) {
    return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(3) : '—';
  }

  var dhakaFmt = null;
  function fmtDhaka(ts) {
    if (typeof ts !== 'number' || !Number.isFinite(ts)) return '—';
    try {
      if (!dhakaFmt) {
        dhakaFmt = new Intl.DateTimeFormat('en-GB', {
          timeZone: 'Asia/Dhaka',
          day: '2-digit', month: 'short', year: 'numeric',
          hour: '2-digit', minute: '2-digit', second: '2-digit',
          hour12: false
        });
      }
      return dhakaFmt.format(new Date(ts));
    } catch (e) {
      return new Date(ts).toISOString();
    }
  }

  /* v78: compact timestamp for narrow surfaces (the dossier's
     tables) — day + time to the minute, no year/seconds. */
  var dhakaShortFmt = null;
  function fmtDhakaShort(ts) {
    if (typeof ts !== 'number' || !Number.isFinite(ts)) return '—';
    try {
      if (!dhakaShortFmt) {
        dhakaShortFmt = new Intl.DateTimeFormat('en-GB', {
          timeZone: 'Asia/Dhaka',
          day: '2-digit', month: 'short',
          hour: '2-digit', minute: '2-digit', hour12: false
        });
      }
      return dhakaShortFmt.format(new Date(ts));
    } catch (e) {
      return fmtDhaka(ts);
    }
  }

  function kindLabel(kind) {
    return KIND_LABELS[kind] || (kind ? String(kind) : '—');
  }

  function handLabel(hand) {
    if (hand === 'left') return 'Left';
    if (hand === 'right') return 'Right';
    return '—';
  }

  /* 'verified' | 'denied' | 'other' from the free-text result the device recorded. */
  function classifyResult(result) {
    var r = String(result || '').toLowerCase();
    if (r.indexOf('verif') !== -1 || r === 'ok' || r.indexOf('accept') !== -1) return 'verified';
    if (r.indexOf('den') !== -1 || r.indexOf('reject') !== -1 || r.indexOf('fail') !== -1) return 'denied';
    return 'other';
  }

  function sortNewestFirst(scans) {
    return scans.slice().sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
  }

  /* ---------------- stats ---------------- */

  function computeStats(scans, profiles, research, adminLog) {
    var verified = 0, denied = 0, last = null;
    scans.forEach(function (s) {
      var c = classifyResult(s.result);
      if (c === 'verified') verified++;
      else if (c === 'denied') denied++;
      if (typeof s.ts === 'number' && (last === null || s.ts > last)) last = s.ts;
    });
    return {
      totalScans: scans.length,
      verified: verified,
      denied: denied,
      /* v62: tombstoned banks still arrive in the summary list
         (they render as Removed cards) but they are not enrolled
         profiles — the stat counts live banks only. */
      profiles: profiles.filter(function (p) { return !(p && p.deleted === true); }).length,
      /* v84 (Chairman, 2026-11-28): every Biom ID ever issued on
         this server, removed ones included — his homepage order
         is enrollments, blocked, IDs. */
      idsTotal: profiles.length,
      /* v83: comparison context for the KPI cards (Phase 1 D1) */
      blocked: profiles.filter(function (p) { return p && p.blocked === true && p.deleted !== true; }).length,
      /* v116: ACTIVE accounts — live profiles whose last
         activity (their own last landed write, or their owner
         device's last contact, the presence heartbeat
         included — the API's lastActiveTs) falls within the
         last 24 hours. The card labels the window exactly:
         "device contact in the last 24 hours". */
      activeUsers: profiles.filter(function (p) {
        return p && p.deleted !== true && typeof p.lastActiveTs === 'number' && p.lastActiveTs >= Date.now() - 86400000;
      }).length,
      scansLast24h: last === null ? 0 : scans.filter(function (x) { return typeof x.ts === 'number' && x.ts > last - 86400000 && x.ts <= last; }).length,
      lastScanTs: last,
      /* v81: the research-frame count (simulation mode), when
         the API reported it; null keeps the card hidden. */
      research: research || null,
      /* v118: duress alerts, counted from the admin-log entries
         already loaded (the log loads with the admin key from
         Settings; until then — or when there are none — the
         count is an honest 0). */
      duressAlerts: (Array.isArray(adminLog) ? adminLog : []).filter(function (e) { return e && e.action === 'duress-alert'; }).length
    };
  }

  /* ---------------- filtering ---------------- */

  function filterScans(scans, f) {
    f = f || {};
    var kind = f.kind || '';
    var result = f.result || '';
    var q = String(f.query || '').trim().toLowerCase();
    return sortNewestFirst(scans).filter(function (s) {
      if (kind && s.kind !== kind) return false;
      if (result && classifyResult(s.result) !== result) return false;
      if (q) {
        var hay = (String(s.profileName || '') + ' ' + String(s.biomId || '')).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
  }

  function kindsPresent(scans) {
    var seen = {}, out = [];
    scans.forEach(function (s) { if (s.kind && !seen[s.kind]) { seen[s.kind] = true; out.push(s.kind); } });
    return out.sort();
  }

  /* ---------------- rendering (HTML strings) ---------------- */

  function renderStatsHtml(stats) {
    function card(label, value, sub, small, tone) {
      return '<div class="stat' + (tone ? ' tone-' + tone : '') + '"><div class="stat-label">' + esc(label) + '</div>' +
        '<div class="stat-value' + (small ? ' small' : '') + '">' + esc(value) + '</div>' +
        (sub ? '<div class="stat-sub">' + esc(sub) + '</div>' : '') + '</div>';
    }
    var pct = function (n) { return stats.totalScans ? Math.round(100 * n / stats.totalScans) + '% of all scans' : 'no scans yet'; };
    /* v84 (Chairman, 2026-11-28): the homepage leads with HIS
       numbers, in his order — enrollments, blocked, Biom IDs —
       then the scan totals. */
    return card('Enrollments', stats.profiles, 'people with a palm registered') +
      /* v116: the live user counter the Chairman asked for —
         how many accounts are active, with the window stated
         on the card so the number is honest. */
      card('Active users', stats.activeUsers || 0, 'device contact in the last 24 hours') +
      card('Blocked', stats.blocked || 0, stats.blocked ? 'accounts stopped right now' : 'no accounts blocked', false, (stats.blocked || 0) > 0 ? 'bad' : '') +
      card('Biom IDs', stats.idsTotal != null ? stats.idsTotal : stats.profiles, 'IDs issued in total, removed included') +
      card('Total scans', stats.totalScans, 'records synced · ' + (stats.scansLast24h || 0) + ' in the last 24h') +
      card('Verified', stats.verified, 'accepted scans · ' + pct(stats.verified), false, 'ok') +
      card('Last scan', stats.lastScanTs === null ? '—' : fmtDhaka(stats.lastScanTs), 'Asia/Dhaka', true) +
      /* v118: duress alerts — a verified money-auth scan made
         with the person's safety (duress) palm. The count comes
         from the admin log already loaded; the card is always
         present so a real alert is never a surprise addition. */
      card('Duress alerts', stats.duressAlerts || 0, (stats.duressAlerts || 0) ? 'safety-palm payments held — see Admin Log' : 'no duress alerts recorded', false, (stats.duressAlerts || 0) > 0 ? 'bad' : '') +
      /* v81: simulation/research mode — frames received for the
         detector research store, counted by the API's read-key
         research route. Shown only when the API reported it. */
      (stats.research ? card('Research frames', stats.research.frames, stats.research.bundles + ' bundles received · simulation mode') : '');
  }

  function renderProfilesHtml(profiles) {
    return profiles.map(function (p) {
      /* v62: profiles arrive as SUMMARIES (counts, not template
         arrays). The array-length fallbacks keep an older API
         response renderable, but the summary fields win. */
      var edccCount = typeof p.edccCount === 'number' ? p.edccCount
        : (Array.isArray(p.edccCodes) ? p.edccCodes.length : 0);
      var embCount = typeof p.neuralCount === 'number' ? p.neuralCount
        : (Array.isArray(p.neuralEmbeddings) ? p.neuralEmbeddings.length : 0);
      if (p.deleted === true) {
        return '<article class="profile-card profile-removed">' +
          '<h3>Removed</h3>' +
          '<div class="biom-id">' + esc(p.biomId || '') + '</div>' +
          '<dl class="profile-meta">' +
          '<div><dt>Status</dt><dd>Deleted (tombstone)</dd></div>' +
          '<div><dt>Removed</dt><dd>' + esc(fmtDhaka(p.deletedTs)) + '</dd></div>' +
          '<div><dt>Version</dt><dd>' + esc(typeof p.version === 'number' ? p.version : '—') + '</dd></div>' +
          '</dl></article>';
      }
      return '<article class="profile-card">' +
        '<h3>' + esc(p.name || 'Unnamed profile') + '</h3>' +
        '<div class="biom-id">' + esc(p.biomId || '') + '</div>' +
        '<dl class="profile-meta">' +
        '<div><dt>Hand</dt><dd>' + esc(handLabel(p.hand)) + '</dd></div>' +
        '<div><dt>Model</dt><dd>' + esc(p.neuralModel || '—') + '</dd></div>' +
        '<div><dt>EDCC templates</dt><dd>' + edccCount + '</dd></div>' +
        '<div><dt>PalmNet embeddings</dt><dd>' + embCount + '</dd></div>' +
        '<div><dt>Version</dt><dd>' + esc(typeof p.version === 'number' ? p.version : '—') + '</dd></div>' +
        '<div><dt>Encryption</dt><dd>' + esc(p.enc === 'v1' ? 'Sealed (enc v1)' : 'Encoded') + '</dd></div>' +
        '<div><dt>Owner device</dt><dd>' + esc(p.ownerDeviceId || '—') + '</dd></div>' +
        '<div><dt>Last updated</dt><dd>' + esc(fmtDhaka(p.updatedTs)) + '</dd></div>' +
        '</dl></article>';
    }).join('');
  }

  function resultBadgeHtml(result) {
    var c = classifyResult(result);
    var text = result ? String(result) : '—';
    return '<span class="badge badge-' + c + '">' + esc(text) + '</span>';
  }

  function renderScansRowsHtml(scans) {
    return scans.map(function (s) {
      var profileCell = '<span class="profile-name">' + esc(s.profileName || '—') + '</span>' +
        (s.biomId ? '<span class="profile-id">' + esc(s.biomId) + '</span>' : '');
      return '<tr>' +
        '<td data-label="Time" class="time">' + esc(fmtDhaka(s.ts)) + '</td>' +
        '<td data-label="Kind">' + esc(kindLabel(s.kind)) + '</td>' +
        '<td data-label="Profile">' + profileCell + '</td>' +
        '<td data-label="Hand">' + esc(handLabel(s.hand)) + '</td>' +
        '<td data-label="EDCC" class="num">' + esc(fmtScore(s.edccScore)) + '</td>' +
        '<td data-label="PalmNet" class="num">' + esc(fmtScore(s.palmnetScore)) + '</td>' +
        '<td data-label="Result">' + resultBadgeHtml(s.result) + '</td>' +
        '<td data-label="Duration">' + durationHtml(s) + '</td>' +
        '<td data-label="Device">' + esc(s.deviceLabel || '—') + '</td>' +
        '</tr>';
    }).join('');
  }

  function renderKindOptionsHtml(scans, selected) {
    var opts = ['<option value="">All kinds</option>'];
    kindsPresent(scans).forEach(function (k) {
      opts.push('<option value="' + esc(k) + '"' + (k === selected ? ' selected' : '') + '>' +
        esc(kindLabel(k)) + '</option>');
    });
    return opts.join('');
  }


  /* ---------------- v66: banks table, drawer, overview panels ---------------- */

  function profileCounts(p) {
    return {
      edcc: typeof p.edccCount === 'number' ? p.edccCount
        : (Array.isArray(p.edccCodes) ? p.edccCodes.length : 0),
      emb: typeof p.neuralCount === 'number' ? p.neuralCount
        : (Array.isArray(p.neuralEmbeddings) ? p.neuralEmbeddings.length : 0)
    };
  }

  function sortProfiles(profiles, key, dir) {
    var d = dir === -1 ? -1 : 1;
    return profiles.slice().sort(function (a, b) {
      var av, bv;
      if (key === 'edccCount') { av = profileCounts(a).edcc; bv = profileCounts(b).edcc; }
      else if (key === 'neuralCount') { av = profileCounts(a).emb; bv = profileCounts(b).emb; }
      else if (key === 'status') { av = a.deleted === true ? 1 : 0; bv = b.deleted === true ? 1 : 0; }
      else if (key === 'version') { av = typeof a.version === 'number' ? a.version : -1; bv = typeof b.version === 'number' ? b.version : -1; }
      else { av = String(a[key] || '').toLowerCase(); bv = String(b[key] || '').toLowerCase(); }
      if (av < bv) return -1 * d;
      if (av > bv) return 1 * d;
      return 0;
    });
  }

  function renderBanksRowsHtml(profiles) {
    return profiles.map(function (p) {
      var c = profileCounts(p);
      var status = p.deleted === true
        ? '<span class="badge badge-denied">Removed</span>'
        : '<span class="badge badge-verified">Live</span>' +
          /* v78: a blocked person is flagged wherever their bank is listed */
          (p.blocked === true ? ' <span class="badge badge-denied">Blocked</span>' : '');
      /* v84 (Chairman, 2026-11-28): the palm CODE rides the Palm
         Bank table — short form here, the full code and every
         palm detail in the person's dossier. */
      var palmCode = typeof p.bankFingerprint === 'string' && p.bankFingerprint
        ? '<span class="mono">' + esc(p.bankFingerprint.slice(0, 12)) + '…</span>' : '—';
      return '<tr data-biom-id="' + esc(p.biomId || '') + '">' +
        '<td data-label="Biom ID">' + esc(p.biomId || '') + '</td>' +
        '<td data-label="Name"><span class="profile-name">' + esc(p.deleted === true ? 'Removed' : (p.name || 'Unnamed profile')) + '</span></td>' +
        '<td data-label="Palm code">' + palmCode + '</td>' +
        '<td data-label="Hand">' + esc(handLabel(p.hand)) + '</td>' +
        '<td data-label="Pattern templates" class="num">' + c.edcc + '</td>' +
        '<td data-label="AI templates" class="num">' + c.emb + '</td>' +
        '<td data-label="Version" class="num">' + esc(typeof p.version === 'number' ? p.version : '—') + '</td>' +
        '<td data-label="Status">' + status + '</td>' +
        /* v116: presence, the device's last-seen IP and the
           last-active time ride the row — the per-user detail
           the Chairman asked the dashboard to show. The IP
           prefers the owner device's last-seen address (the
           freshest sighting) and falls back to the profile's
           own last write. */
        '<td data-label="Presence">' + presenceHtml(p) + '</td>' +
        '<td data-label="IP address">' + esc(p.deviceLastIp || p.lastIp || '—') + '</td>' +
        '<td data-label="Last active">' + esc(typeof p.lastActiveTs === 'number' ? fmtDhaka(p.lastActiveTs) : '—') + '</td>' +
        '</tr>';
    }).join('');
  }

  /* The drawer shows the full SUMMARY record for one bank — the
     same fields the profile card renders. Summary data only. */
  /* v74: scan durations (Chairman's bar: a scan must complete
     in under two seconds). fmtDuration renders the real measured
     duration the device stamped on the record; a record without
     one (older app versions, or a scan whose timing could not be
     measured) shows Unmeasured — never an estimate. The flag is
     decided on the raw milliseconds, not the rounded display,
     so a 2,049 ms scan shows "2.0s" AND its Over 2s flag. */
  function fmtDuration(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return 'Unmeasured';
    return (ms / 1000).toFixed(1) + 's';
  }
  function isSlowScan(s) {
    return !!s && typeof s.durationMs === 'number' && isFinite(s.durationMs) && s.durationMs > 2000;
  }
  function durationHtml(s) {
    var slow = isSlowScan(s);
    return '<span class="duration' + (slow ? ' duration-slow' : '') + '">' + esc(fmtDuration(s ? s.durationMs : null)) + '</span>' +
      (slow ? ' <span class="badge badge-denied">Over 2s</span>' : '');
  }

  function renderBankDetailHtml(p, scans) {
    if (!p) return '';
    var html = renderProfilesHtml([p]);
    /* v74: the registration record — name, phone, palm
       registered — followed by this person's scan history with
       durations (registration, strengthening and payment/send
       scans included: every synced scan carrying their Biom ID). */
    var counts = profileCounts(p);
    var palmLine;
    if (p.deleted === true) palmLine = 'Palm bank removed';
    else if (counts.edcc + counts.emb > 0) palmLine = handLabel(p.hand) + ' palm registered — ' + counts.edcc + ' EDCC template' + (counts.edcc === 1 ? '' : 's') + ', ' + counts.emb + ' PalmNet embedding' + (counts.emb === 1 ? '' : 's');
    else palmLine = 'No palm registered';
    html += '<article class="profile-card detail-card">' +
      '<h3>Registration record</h3>' +
      '<dl class="profile-meta">' +
      '<div><dt>Name</dt><dd>' + esc(p.name || '—') + '</dd></div>' +
      '<div><dt>Phone</dt><dd>' + esc(p.phone || '—') + '</dd></div>' +
      '<div><dt>Palm</dt><dd>' + esc(palmLine) + '</dd></div>' +
      (latestAppVersion(p, scans) ? '<div><dt>App build (latest scan)</dt><dd>' + esc(latestAppVersion(p, scans)) + '</dd></div>' : '') +
      '</dl></article>';
    var mine = sortNewestFirst((scans || []).filter(function (s) { return !!s && !!s.biomId && s.biomId === p.biomId; }));
    html += '<article class="profile-card detail-card">' +
      '<h3>Scan history</h3>' +
      (mine.length
        ? '<div class="table-wrap table-wrap-plain drawer-scroll"><table class="scans-table mini-table"><thead><tr>' +
          '<th scope="col">Time (Dhaka)</th><th scope="col">Kind</th><th scope="col">Result</th><th scope="col">Duration</th>' +
          '</tr></thead><tbody>' +
          mine.slice(0, 50).map(function (s) {
            return '<tr>' +
              '<td class="time">' + esc(fmtDhakaShort(s.ts)) + '</td>' +
              '<td>' + esc(kindLabel(s.kind)) + '</td>' +
              '<td>' + resultBadgeHtml(s.result) + '</td>' +
              '<td>' + durationHtml(s) + '</td>' +
              '</tr>';
          }).join('') +
          '</tbody></table></div>'
        : '<p class="empty-note">No scans recorded for this person yet.</p>') +
      '</article>';
    return html;
  }

  function renderRecentScansRowsHtml(scans) {
    var latest = sortNewestFirst(scans).slice(0, 8);
    return latest.map(function (s) {
      var profileCell = '<span class="profile-name">' + esc(s.profileName || '—') + '</span>' +
        (s.biomId ? '<span class="profile-id">' + esc(s.biomId) + '</span>' : '');
      /* v84: the homepage feed answers his question — WHO did
         WHAT (registered, strengthened, paid) — in plain words. */
      return '<tr>' +
        '<td data-label="Time" class="time">' + esc(fmtDhaka(s.ts)) + '</td>' +
        '<td data-label="Profile">' + profileCell + '</td>' +
        '<td data-label="Activity">' + esc(kindLabel(s.kind)) + '</td>' +
        '<td data-label="Result">' + resultBadgeHtml(s.result) + '</td>' +
        '</tr>';
    }).join('');
  }

  function renderVaultHealthHtml(profiles) {
    var removed = 0, sealed = 0, last = null;
    profiles.forEach(function (p) {
      if (p && p.deleted === true) removed++;
      if (p && p.enc === 'v1') sealed++;
      if (p && typeof p.updatedTs === 'number' && (last === null || p.updatedTs > last)) last = p.updatedTs;
    });
    return '<dl class="vault-list">' +
      '<div><dt>Palm banks</dt><dd>' + profiles.length + '</dd></div>' +
      '<div><dt>Removed (tombstones)</dt><dd>' + removed + '</dd></div>' +
      '<div><dt>Encryption</dt><dd>' + sealed + ' of ' + profiles.length + ' sealed (enc v1)</dd></div>' +
      '<div><dt>Sync status</dt><dd>' + (profiles.length ? 'Summaries synced from your API' : 'Nothing synced yet') + '</dd></div>' +
      '<div><dt>Last bank update</dt><dd>' + esc(last === null ? '—' : fmtDhaka(last)) + '</dd></div>' +
      '</dl>';
  }

  /* v80 (Gap 1): the cross-match line of a scan card — the top
     OTHER identity a denied scan's palm scored close to, per
     scoring system. Present only on records the app sent with
     cross-match evidence (an in-band near-match); ordinary
     records render exactly as before. */
  function crossMatchLine(s) {
    var parts = [];
    if (s.crossEdccId) parts.push(esc(s.crossEdccId) + ' · EDCC ' + esc(fmtScore(s.crossEdccScore)));
    if (s.crossNeuralId && s.crossNeuralId !== s.crossEdccId) parts.push(esc(s.crossNeuralId) + ' · PalmNet ' + esc(fmtScore(s.crossNeuralScore)));
    else if (s.crossNeuralId) parts.push('PalmNet ' + esc(fmtScore(s.crossNeuralScore)));
    return parts.join(' · ');
  }

  function renderScanCardsHtml(scans) {
    var sorted = sortNewestFirst(scans);
    var out = '', day = null;
    sorted.forEach(function (s) {
      var full = fmtDhaka(s.ts);
      var d = full.indexOf(',') !== -1 ? full.slice(0, full.indexOf(',')) : full;
      if (d !== day) { day = d; out += '<h3 class="scan-day">' + esc(d) + '</h3>'; }
      out += '<article class="scan-card">' +
        '<div>' + resultBadgeHtml(s.result) + '</div>' +
        '<div class="scan-card-row"><span class="k">Profile</span><span><span class="profile-name">' + esc(s.profileName || '—') + '</span>' +
        (s.biomId ? '<span class="profile-id">' + esc(s.biomId) + '</span>' : '') + '</span></div>' +
        '<div class="scan-card-row"><span class="k">Kind</span><span>' + esc(kindLabel(s.kind)) + '</span></div>' +
        '<div class="scan-card-row"><span class="k">Hand</span><span>' + esc(handLabel(s.hand)) + '</span></div>' +
        '<div class="scan-card-row"><span class="k">EDCC</span><span class="num">' + esc(fmtScore(s.edccScore)) + '</span></div>' +
        '<div class="scan-card-row"><span class="k">PalmNet</span><span class="num">' + esc(fmtScore(s.palmnetScore)) + '</span></div>' +
        ((s.crossEdccId || s.crossNeuralId)
          ? '<div class="scan-card-row"><span class="k">Closest other palm</span><span>' + crossMatchLine(s) + '</span></div>'
          : '') +
        '<div class="scan-card-row"><span class="k">Duration</span><span>' + durationHtml(s) + '</span></div>' +
        '<div class="scan-card-row"><span class="k">Time</span><span class="time">' + esc(full) + '</span></div>' +
        '<div class="scan-card-row"><span class="k">Device</span><span>' + esc(s.deviceLabel || '—') + '</span></div>' +
        (s.appVersion ? '<div class="scan-card-row"><span class="k">App build</span><span>' + esc(s.appVersion) + '</span></div>' : '') +
        '</article>';
    });
    return out;
  }

  /* ---------------- v78: person control view ----------------
     Network capture, the palm as an encrypted CODE, and the
     wallet ledger. Everything renders from the FULL summary the
     API serves only to the read key (v78): regIp/lastIp + geo,
     bankFingerprint + template sizes, the wallet mirror and the
     Biom Pay records. A summary from an older API (or a person
     whose phone has not synced on the v78 build yet) simply
     lacks those fields — the cards then say so plainly instead
     of inventing values. There is no palm image anywhere in
     this system; nothing image-like is ever rendered. */

  function fmtMoney(v) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
    return 'BDT ' + v.toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }

  /* '203.0.113.7 · Dhaka, BD' — any missing part drops out;
     nothing captured at all reads 'Not captured'. */
  function netLine(ip, country, city) {
    var place = [city, country].filter(function (x) { return !!x; }).join(', ');
    var parts = [];
    if (ip) parts.push(String(ip));
    if (place) parts.push(place);
    return parts.length ? parts.join(' · ') : 'Not captured';
  }

  /* The latest network sighting for a person: the profile's own
     last-write stamp vs the newest scan record carrying an IP —
     whichever is newer wins. */
  /* v116 (presence): a user is ONLINE while their owner
     device's last contact — any authenticated contact or the
     app's ~30 s presence heartbeat — is within 90 seconds.
     The window is stated on the card and in RESULTS: with a
     30 s heartbeat and a 5 s dashboard poll, "online" lags
     reality by at most about two minutes, and going offline
     is detected when the window lapses. Offline users show
     WHEN they were last seen instead. The device clock is
     the API's deviceLastSeenTs; a profile whose device has
     never been seen has no presence to show. */
  var ONLINE_WINDOW_MS = 90000;
  function presenceOf(p, now) {
    var ts = p && typeof p.deviceLastSeenTs === 'number' ? p.deviceLastSeenTs : null;
    if (ts === null) return { online: false, ts: null, label: 'No contact recorded' };
    var t = typeof now === 'number' ? now : Date.now();
    if (t - ts <= ONLINE_WINDOW_MS) return { online: true, ts: ts, label: 'Online' };
    return { online: false, ts: ts, label: 'Last seen ' + fmtDhaka(ts) };
  }
  function presenceHtml(p, now) {
    var pr = presenceOf(p, now);
    return '<span class="presence ' + (pr.online ? 'presence-on' : 'presence-off') + '" data-presence-for="' + esc(p && p.biomId || '') + '">' +
      '<span class="presence-dot" aria-hidden="true"></span>' + esc(pr.label) + '</span>';
  }

  function latestNet(p, scans) {
    var best = null;
    if (p && p.lastIp) best = { ip: p.lastIp, country: p.lastGeoCountry || '', city: p.lastGeoCity || '', ts: typeof p.updatedTs === 'number' ? p.updatedTs : 0 };
    (scans || []).forEach(function (s) {
      if (!s || s.biomId !== (p && p.biomId) || !s.ip) return;
      if (!best || (s.ts || 0) >= best.ts) {
        best = { ip: s.ip, country: s.geoCountry || '', city: s.geoCity || '', ts: s.ts || 0 };
      }
    });
    return best;
  }

  function walletTotals(p) {
    var w = (p && p.wallet) || null;
    var t = { balance: w && typeof w.balance === 'number' ? w.balance : null, added: 0, sent: 0, received: 0, paid: 0 };
    if (w && Array.isArray(w.statement)) {
      w.statement.forEach(function (e) {
        if (!e || typeof e.amount !== 'number') return;
        if (e.kind === 'add') t.added += e.amount;
        else if (e.kind === 'send') t.sent += e.amount;
        else if (e.kind === 'receive') t.received += e.amount;
      });
    }
    if (p && Array.isArray(p.pays)) {
      p.pays.forEach(function (x) {
        if (x && typeof x.amount === 'number' && (!x.status || x.status === 'Completed')) t.paid += x.amount;
      });
    }
    return t;
  }

  function renderPersonControlHtml(p, scans) {
    if (!p || p.deleted === true) return '';
    var html = '';

    /* --- network: registration + latest seen --- */
    var latest = latestNet(p, scans);
    /* v116: the owner device's last-seen IP is the freshest
       sighting of all — when it is newer than the profile's
       own stamps it becomes the Latest seen line. */
    if (p.deviceLastIp && typeof p.deviceLastSeenTs === 'number' && (!latest || typeof latest.ts !== 'number' || p.deviceLastSeenTs > latest.ts)) {
      latest = { ip: p.deviceLastIp, country: null, city: null, ts: p.deviceLastSeenTs };
    }
    html += '<article class="profile-card detail-card">' +
      '<h3>Network</h3>' +
      '<dl class="profile-meta">' +
      '<div><dt>Registered from</dt><dd>' + esc(netLine(p.regIp, p.regGeoCountry, p.regGeoCity)) + '</dd></div>' +
      '<div><dt>Latest seen</dt><dd>' + esc(latest ? netLine(latest.ip, latest.country, latest.city) : 'Not captured') + '</dd></div>' +
      (latest && latest.ts ? '<div><dt>Latest seen at</dt><dd>' + esc(fmtDhaka(latest.ts)) + '</dd></div>' : '') +
      '<div><dt>Presence</dt><dd>' + presenceHtml(p) + '</dd></div>' +
      (typeof p.lastActiveTs === 'number' ? '<div><dt>Last active</dt><dd>' + esc(fmtDhaka(p.lastActiveTs)) + '</dd></div>' : '') +
      '</dl>' +
      ((p.regIp || latest) ? '' : '<p class="fineprint">IP and coarse location are stamped by the server when records arrive. They appear here after this person\'s phone next syncs on the v78 build.</p>') +
      '</article>';

    /* --- palm as CODE: the sealed-bank fingerprint --- */
    var counts = profileCounts(p);
    html += '<article class="profile-card detail-card">' +
      '<h3>Palm — encrypted code</h3>';
    if (p.bankFingerprint) {
      html += '<dl class="profile-meta">' +
        '<div><dt>Envelope</dt><dd>' + esc(p.enc === 'v1' ? 'enc.v1 (sealed)' : 'encoded') + '</dd></div>' +
        '<div><dt>Templates</dt><dd>' + counts.edcc + ' EDCC · ' + counts.emb + ' PalmNet</dd></div>' +
        (typeof p.edccBytes === 'number' ? '<div><dt>EDCC template size</dt><dd>' + p.edccBytes + ' bytes (sealed)</dd></div>' : '') +
        (typeof p.neuralDims === 'number' ? '<div><dt>PalmNet vector</dt><dd>' + p.neuralDims + ' dimensions (sealed)</dd></div>' : '') +
        '<div><dt>Image</dt><dd>No consented image is linked to this person — research frames are anonymous by design (they carry only an anonymous research code, never a name or Biom ID), so no image can be shown here.</dd></div>' +
        '</dl>' +
        '<p class="field-note">Bank fingerprint (SHA-256 of the sealed bank)</p>' +
        '<p class="mono">' + esc(p.bankFingerprint) + '</p>' +
        '<p class="fineprint">This fingerprint identifies the sealed template bank and changes whenever the bank changes. It cannot be turned back into a palm — no palm image exists anywhere in this system.</p>';
    } else {
      html += '<p class="fineprint">The bank fingerprint appears here once the API runs the v78 build. The palm itself is never shown — it exists only as sealed template code.</p>' +
        '<p class="fineprint">Image: no consented image is linked to this person — research frames are anonymous by design (anonymous research code only, never a name or Biom ID), so no image can be shown here.</p>';
    }
    html += '</article>';

    /* --- wallet: balance + full ledger --- */
    var totals = walletTotals(p);
    /* v82 (Phase 6, field audit): the linked-wallet rows. The
       API stores a walletLink on the profile record (provider +
       MASKED wallet number, bKash agreement links) but its full
       summary does not serve that field yet — so when a summary
       ever carries it, it renders here; until then the rows say
       so plainly instead of guessing. The rail can also be read
       honestly from the ledger mirror itself: every Add entry
       carries the account type it came through. The full wallet
       number is never stored server-side — only the masked
       label on top-up entries — and is never invented here. */
    var linkProvider = p.walletLink && p.walletLink.provider ? String(p.walletLink.provider) : '';
    var linkMasked = p.walletLink && p.walletLink.maskedWallet ? String(p.walletLink.maskedWallet) : '';
    var railSet = [];
    if (linkProvider) railSet.push(linkProvider);
    if (p.wallet && Array.isArray(p.wallet.statement)) {
      p.wallet.statement.forEach(function (e) {
        if (e && e.kind === 'add' && e.accountType && railSet.indexOf(e.accountType) === -1) railSet.push(e.accountType);
      });
    }
    var railLabel = railSet.length
      ? railSet.map(function (r) { return r === 'bkash' ? 'bKash' : (r === 'nagad' ? 'Nagad' : r); }).join(' · ')
      : 'Not captured';
    html += '<article class="profile-card detail-card">' +
      '<h3>Wallet</h3>' +
      '<dl class="profile-meta">' +
      '<div><dt>Linked wallet</dt><dd>' + esc(linkMasked || 'Not served by the API summary yet') + '</dd></div>' +
      '<div><dt>Rail</dt><dd>' + esc(railLabel) + '</dd></div>' +
      '</dl>' +
      '<p class="fineprint">The full wallet number is never stored on the server — a linked wallet is kept masked, and top-up entries below carry their masked account label.</p>';
    if (p.wallet && typeof p.wallet.balance === 'number') {
      var rows = [];
      (p.wallet.statement || []).forEach(function (e) {
        if (!e) return;
        var detail = '', sign = '';
        if (e.kind === 'add') { detail = 'Add money' + (e.accountLabel ? ' · ' + e.accountLabel : ''); sign = '+'; }
        else if (e.kind === 'send') { detail = 'Send money → ' + (e.counterpartyName || '—') + (e.counterpartyId ? ' (' + e.counterpartyId + ')' : ''); sign = '−'; }
        else if (e.kind === 'receive') { detail = 'Received ← ' + (e.counterpartyName || '—') + (e.counterpartyId ? ' (' + e.counterpartyId + ')' : ''); sign = '+'; }
        else return;
        rows.push({ ts: e.ts || 0, detail: detail, amount: sign + fmtMoney(e.amount), after: typeof e.balanceAfter === 'number' ? fmtMoney(e.balanceAfter) : '—' });
      });
      (p.pays || []).forEach(function (x) {
        if (!x) return;
        rows.push({
          ts: x.ts || 0,
          detail: 'Biom Pay · ' + (x.store || '—') + (x.provider ? ' · ' + x.provider : '') + (x.status && x.status !== 'Completed' ? ' · ' + x.status : ''),
          amount: '−' + fmtMoney(x.amount), after: '—'
        });
      });
      rows.sort(function (a, b) { return b.ts - a.ts; });
      html += '<p class="wallet-balance">' + esc(fmtMoney(totals.balance)) + '</p>' +
        '<dl class="profile-meta">' +
        '<div><dt>Total added</dt><dd>' + esc(fmtMoney(totals.added)) + '</dd></div>' +
        '<div><dt>Total sent</dt><dd>' + esc(fmtMoney(totals.sent)) + '</dd></div>' +
        '<div><dt>Total received</dt><dd>' + esc(fmtMoney(totals.received)) + '</dd></div>' +
        '<div><dt>Total paid (Biom Pay)</dt><dd>' + esc(fmtMoney(totals.paid)) + '</dd></div>' +
        '</dl>' +
        (rows.length
          ? '<p class="field-note">' + rows.length + (rows.length === 1 ? ' entry' : ' entries') + ', newest first</p>' +
            '<div class="ledger-list">' +
            rows.map(function (r) {
              return '<div class="ledger-row">' +
                '<div class="ledger-main"><span class="ledger-detail">' + esc(r.detail) + '</span>' +
                '<span class="ledger-amount num">' + esc(r.amount) + '</span></div>' +
                '<div class="ledger-sub"><span>' + esc(fmtDhaka(r.ts)) + '</span>' +
                (r.after !== '—' ? '<span>Balance after ' + esc(r.after) + '</span>' : '') +
                '</div></div>';
            }).join('') +
            '</div>'
          : '<p class="empty-note">No wallet activity recorded yet.</p>') +
        '<p class="fineprint">The ledger mirrors the wallet statement the app keeps on the phone (same running balance), plus the Biom Pay records. It appears here after the phone syncs on the v78 build.</p>';
    } else {
      html += '<p class="fineprint">Wallet records appear here after this person\'s phone next syncs on the v78 build — the wallet statement has always lived on the device and now mirrors to your API with each sync.</p>';
    }
    html += '</article>';
    return html;
  }

  /* The Block / Unblock control inside the person drawer.
     ui = { adminKeyPresent, armed, busy, message, tone }.
     Buttons carry data-action attributes; the wiring owns the
     clicks and re-renders this block on every state change. */
  function renderBlockActionHtml(p, ui, scans) {
    if (!p || p.deleted === true) return '';
    ui = ui || {};
    var msg = ui.message
      ? (ui.tone === 'err'
        ? '<p class="form-error" role="alert">' + esc(ui.message) + '</p>'
        : '<p class="ok-note" role="status">' + esc(ui.message) + '</p>')
      : '';
    var open = '<article class="profile-card detail-card"><h3>Access control</h3>';
    /* v79 (category e): a rollback-guard tamper flag is shown
       here for the Chairman's judgement — the server refused to
       roll this wallet's ledger back; it is a flag, never an
       automatic block, because a stale second device is a
       legitimate cause. */
    var tamperHtml = (p.tamperFlags && typeof p.tamperFlags.rollbackAttempts === 'number' && p.tamperFlags.rollbackAttempts > 0)
      ? '<p class="form-error" role="alert">Ledger rollback attempts refused: ' + p.tamperFlags.rollbackAttempts +
        (typeof p.tamperFlags.lastRollbackTs === 'number' ? ' (most recently ' + esc(fmtDhaka(p.tamperFlags.lastRollbackTs)) + ')' : '') +
        '. A stale second device can cause this — if it was not theirs, consider blocking.</p>'
      : '';
    /* v80 (Gaps 1 + 2): two evidence flags computed from the
       scan records, in the same flag-not-verdict language as
       the tamper flag above.
       IMPERSONATION: denied scans whose presented palm scored
       close to THIS person's palm (the record's cross-match
       fields name them). This person is the TARGET — the flag
       exists so the Chairman sees they are being targeted;
       the server never blocks a target for it (attributed
       events block the attacker's account instead).
       DUPLICATE ENROLMENT: enrolment refusals naming this
       person — a device already holding their palm refused to
       enrol it again under a new identity, and stored nothing.
       Field-test records are exercises, never evidence, and
       are excluded from both flags. */
    var crossCount = 0, crossLatest = 0, crossTopEdcc = null, crossTopNeural = null, dupCount = 0, dupLatest = 0;
    (scans || []).forEach(function (s) {
      if (!s || s.fieldTest === true) return;
      /* v80 Seat 1 fixes: the flag counts DENIED records only
         (correct by this code, not only by the app's
         construction), and the strongest score is tracked PER
         SYSTEM — EDCC and PalmNet scores live on different
         scales (bars 0.32 vs 0.5895), so one raw maximum
         across both would systematically mislead. */
      if (/denied/i.test(s.result || '') && (s.crossEdccId === p.biomId || s.crossNeuralId === p.biomId)) {
        crossCount++;
        if ((s.ts || 0) > crossLatest) crossLatest = s.ts || 0;
        if (s.crossEdccId === p.biomId && typeof s.crossEdccScore === 'number' && (crossTopEdcc === null || s.crossEdccScore > crossTopEdcc)) crossTopEdcc = s.crossEdccScore;
        if (s.crossNeuralId === p.biomId && typeof s.crossNeuralScore === 'number' && (crossTopNeural === null || s.crossNeuralScore > crossTopNeural)) crossTopNeural = s.crossNeuralScore;
      }
      if (s.kind === 'enrol' && s.biomId === p.biomId && /duplicate/i.test(s.result || '')) {
        dupCount++;
        if ((s.ts || 0) > dupLatest) dupLatest = s.ts || 0;
      }
    });
    var flagsHtml = '';
    if (crossCount > 0) {
      var crossTopParts = [];
      if (crossTopEdcc !== null) crossTopParts.push('EDCC ' + crossTopEdcc.toFixed(3));
      if (crossTopNeural !== null) crossTopParts.push('PalmNet ' + crossTopNeural.toFixed(3));
      flagsHtml += '<p class="form-error" role="alert">Impersonation attempts targeting this person: ' + crossCount + ' recorded' +
        (crossLatest ? ' (most recently ' + esc(fmtDhaka(crossLatest)) + ')' : '') +
        (crossTopParts.length ? '; strongest: ' + crossTopParts.join(' · ') : '') +
        '. These are denied scans where a presented palm scored close to this person\'s palm. Attempts from an enrolled attacker\'s own device count toward an auto-block of the attacker — this person is never blocked for being targeted.</p>';
    }
    if (dupCount > 0) {
      flagsHtml += '<p class="form-error" role="alert">Duplicate enrolment refused: ' + dupCount + ' attempt' + (dupCount === 1 ? '' : 's') +
        ' to enrol this palm again under a new identity on a device already holding it' +
        (dupLatest ? ' (most recently ' + esc(fmtDhaka(dupLatest)) + ')' : '') +
        '. Each enrolment was refused and nothing was created.</p>';
    }
    tamperHtml += flagsHtml;
    if (!ui.adminKeyPresent) {
      return open + tamperHtml +
        '<p class="fineprint">Blocking is not set up on this browser yet. Add the <strong>admin key</strong> in Settings → Connection to enable Block / Unblock here.</p>' +
        '<button type="button" class="btn btn-light" data-action="open-settings">Open Settings</button>' +
        msg + '</article>';
    }
    if (p.blocked === true) {
      return open + tamperHtml +
        '<p><span class="badge badge-denied">Blocked</span></p>' +
        '<dl class="profile-meta">' +
        '<div><dt>Blocked by</dt><dd>' + (p.blockedBy === 'system' ? 'System (auto-block)' : 'Chairman') + '</dd></div>' +
        (p.blockedTs ? '<div><dt>Blocked at</dt><dd>' + esc(fmtDhaka(p.blockedTs)) + '</dd></div>' : '') +
        (p.blockedReason ? '<div><dt>Reason</dt><dd>' + esc(p.blockedReason) + '</dd></div>' : '') +
        (Array.isArray(p.blockedIps) && p.blockedIps.length ? '<div><dt>Blocked IPs</dt><dd>' + esc(p.blockedIps.join(', ')) + '</dd></div>' : '') +
        '</dl>' +
        '<p class="fineprint">While blocked, this person\'s sync writes and payments are refused, and the IP addresses their account has been seen on are blocked too — a new wallet cannot be registered from the same network. Unblocking restores sync and payments and lifts the IP block — but their devices stay revoked. Restore a device from the Devices card in this drawer, or from its entry in the admin log (Settings → Admin activity) — restoring a device never unblocks the person.</p>' +
        (ui.armed
          ? '<button type="button" class="btn btn-primary" data-action="unblock-confirm"' + (ui.busy ? ' disabled' : '') + '>' + (ui.busy ? 'Working…' : 'Confirm unblock') + '</button> ' +
            '<button type="button" class="btn btn-light" data-action="block-cancel"' + (ui.busy ? ' disabled' : '') + '>Cancel</button>'
          : '<button type="button" class="btn btn-light" data-action="unblock-arm"' + (ui.busy ? ' disabled' : '') + '>Unblock this person</button>') +
        msg + '</article>';
    }
    return open + tamperHtml +
      '<p class="fineprint">Blocking flags this Biom ID and revokes the person\'s devices at once. The API then refuses their sync writes and payments with a clear blocked error, and the app shows “This account has been blocked”. Blocking also blocks the IP addresses this account has been seen on, so a new wallet cannot be registered from the same network; unblocking lifts the IP block. The action is recorded in the admin log (Settings → Admin activity).</p>' +
      (ui.armed
        ? '<label class="field"><span>Reason (optional)</span>' +
          '<input type="text" class="block-reason-input" placeholder="Why is this person blocked?" maxlength="280" spellcheck="false"></label>' +
          '<button type="button" class="btn btn-danger" data-action="block-confirm"' + (ui.busy ? ' disabled' : '') + '>' + (ui.busy ? 'Working…' : 'Confirm block') + '</button> ' +
          '<button type="button" class="btn btn-light" data-action="block-cancel"' + (ui.busy ? ' disabled' : '') + '>Cancel</button>'
        : '<button type="button" class="btn btn-danger" data-action="block-arm"' + (ui.busy ? ' disabled' : '') + '>Block this person</button>') +
      msg + '</article>';
  }

  function renderAdminLogHtml(entries, ui) {
    ui = ui || {};
    if (!Array.isArray(entries) || !entries.length) {
      return '<p class="empty-note">No block or unblock has been recorded yet.</p>';
    }
    /* v79: the log also carries WHO acted — the Chairman, or
       the system itself (auto-block / auto-revocation) — and
       device-revocation entries from the tamper rules. Entries
       written before v79 carry no actor: they were all the
       Chairman's manual actions and render as such. */
    function actionBadge(e) {
      /* v116: the master reset is its own action — it must
         never fall through to the default badge and read as
         an unblock. */
      if (e.action === 'master-reset') return '<span class="badge badge-denied">Master reset</span>';
      /* v118: the security round's actions each get their own
         badge — above all the duress alert, which must stand
         out in the log at a glance and never fall through to
         the default Unblock badge. */
      if (e.action === 'duress-alert') return '<span class="badge badge-denied">Duress alert</span>';
      if (e.action === 'device-claim') return '<span class="badge badge-other">Device claim</span>';
      if (e.action === 'recovery-grant') return '<span class="badge badge-verified">Recovery grant</span>';
      if (e.action === 'recovery-revoke') return '<span class="badge badge-denied">Recovery revoke</span>';
      if (e.action === 'recovery-reenrol') return '<span class="badge badge-verified">Recovery re-enrol</span>';
      if (e.action === 'payment-cancel') return '<span class="badge badge-other">Payment cancel</span>';
      if (e.action === 'revoke-device') return '<span class="badge badge-denied">Device revoked</span>';
      if (e.action === 'block') return e.actor === 'system'
        ? '<span class="badge badge-denied">Auto-block</span>'
        : '<span class="badge badge-denied">Block</span>';
      return '<span class="badge badge-verified">Unblock</span>';
    }
    function actorLabel(e) {
      if (e.actor === 'system') return 'System (auto)';
      /* v118: device-actor entries (a device claim, a recovery
         re-enrolment) name the device as the actor. */
      if (e.actor === 'device') return 'Device';
      return 'Chairman';
    }
    function ipLine(e) {
      var parts = [];
      if (Array.isArray(e.blockedIps) && e.blockedIps.length) parts.push('IPs blocked: ' + e.blockedIps.join(', '));
      if (Array.isArray(e.liftedIps) && e.liftedIps.length) parts.push('IPs lifted: ' + e.liftedIps.join(', '));
      return parts.length ? '<div class="sub">' + esc(parts.join(' · ')) + '</div>' : '';
    }
    /* v79 render-gate fix: the six-column log (with the long
       auto-block reasons) is wider than a phone card — it sits
       in a horizontal scroll wrap so the page itself never
       overflows; on desktop the table fits and nothing scrolls. */
    return '<div class="table-scroll"><table class="scans-table mini-table"><thead><tr>' +
      '<th scope="col">When (Dhaka)</th><th scope="col">Action</th><th scope="col">By</th><th scope="col">Biom ID</th><th scope="col">Reason</th><th scope="col">Devices revoked</th>' +
      '</tr></thead><tbody>' +
      entries.map(function (e) {
        /* v87: a device-revocation entry NAMES its devices and —
           when the viewer can act — carries the Un-revoke control
           for each one. Before v87 the row showed only a COUNT,
           so the Chairman could not even see which device the
           system had revoked, let alone restore it. The control
           is device only: it never unblocks a person, and a
           person-block row never carries it. */
        var deviceCell = '';
        if (e.action === 'revoke-device' && Array.isArray(e.revokedDeviceIds)) {
          deviceCell = e.revokedDeviceIds.map(function (id) {
            var restored = !!(ui.unrevokedIds && ui.unrevokedIds[id]);
            return '<div class="sub admin-device-line">Device: <span class="mono">' + esc(id) + '</span>' +
              (restored
                ? ' · <span class="badge badge-verified">Restored in this session</span>'
                : (ui.canControl
                  ? ' <button type="button" class="btn btn-light" data-action="device-unrevoke" data-device-id="' + esc(id) + '"' +
                    (ui.busyDeviceId === id ? ' disabled' : '') + '>' + (ui.busyDeviceId === id ? 'Working…' : 'Un-revoke this device') + '</button>'
                  : '')) +
              '</div>';
          }).join('') +
          '<div class="sub">This entry is about a device only — the person was not blocked by it, and un-revoking never unblocks a person.</div>';
        }
        return '<tr>' +
          '<td class="time">' + esc(fmtDhaka(e.ts)) + '</td>' +
          '<td>' + actionBadge(e) + '</td>' +
          '<td>' + esc(actorLabel(e)) + '</td>' +
          '<td>' + esc(e.biomId || '—') + '</td>' +
          '<td>' + esc(e.reason || '—') + ipLine(e) + deviceCell + '</td>' +
          '<td class="num">' + esc(Array.isArray(e.revokedDeviceIds) ? e.revokedDeviceIds.length : 0) + '</td>' +
          '</tr>';
      }).join('') +
      '</tbody></table></div>';
  }

  /* v79: the blocked-IP registry (Settings → Admin activity).
     An IP stays blocked while any blocked person's entry names
     it; unblocking that person lifts their entries. */
  function renderBlockedIpsHtml(entries) {
    if (!Array.isArray(entries) || !entries.length) {
      return '<p class="empty-note">No IP addresses are blocked right now. When a person is blocked, the networks their account has been seen on are blocked here too, so they cannot register a new wallet from the same network.</p>';
    }
    return '<div class="table-scroll"><table class="scans-table mini-table"><thead><tr>' +
      '<th scope="col">IP address</th><th scope="col">Linked Biom ID</th><th scope="col">Blocked at (Dhaka)</th><th scope="col">By</th>' +
      '</tr></thead><tbody>' +
      entries.map(function (e) {
        return '<tr>' +
          '<td>' + esc(e.ip || '') + '</td>' +
          '<td>' + esc(e.biomId || '') + '</td>' +
          '<td class="time">' + esc(fmtDhaka(e.ts)) + '</td>' +
          '<td>' + esc(e.actor === 'system' ? 'System (auto)' : 'Chairman') + '</td>' +
          '</tr>';
      }).join('') +
      '</tbody></table></div>';
  }

  /* ---------------- v118: held payments + device recovery ---------------- */

  /* A short human age for a timestamp ("just now", "12 min ago",
     "3 h ago", "2 d ago") — display only; the exact received
     time rides beside it, so nothing is estimated or hidden. */
  function fmtAge(ts, now) {
    if (typeof ts !== 'number' || !Number.isFinite(ts)) return '';
    var t = typeof now === 'number' ? now : Date.now();
    var d = t - ts;
    if (d < 0) return '';
    if (d < 60000) return 'just now';
    if (d < 3600000) return Math.floor(d / 60000) + ' min ago';
    if (d < 86400000) return Math.floor(d / 3600000) + ' h ago';
    return Math.floor(d / 86400000) + ' d ago';
  }

  /* v118: the Held payments section. Reads the demoPayments
     array the full summary response carries (payment views —
     the API has already resolved the EFFECTIVE state, so an
     amount-held payment past its release time arrives here as
     'settled' and is shown as such). This is the owner console:
     a duress-held payment is labelled duress plainly — this is
     the one surface where the word appears. A Cancel button
     rides ONLY on effectively-held rows; cancelling goes
     through POST /api/admin/payments-cancel (admin key) and
     the wiring reloads the sections afterwards. ui =
     { adminKeyPresent, busyId, message, tone, now }. */
  function paymentStateBadge(pay) {
    if (pay.state === 'held') {
      return pay.heldReason === 'duress'
        ? '<span class="badge badge-denied">Held — duress</span>'
        : '<span class="badge badge-other">Held — amount</span>';
    }
    if (pay.state === 'cancelled') return '<span class="badge badge-other">Cancelled</span>';
    return '<span class="badge badge-verified">Settled</span>';
  }

  function renderHeldPaymentsHtml(payments, profiles, ui) {
    ui = ui || {};
    var msg = ui.message
      ? (ui.tone === 'err'
        ? '<p class="form-error" role="alert">' + esc(ui.message) + '</p>'
        : '<p class="ok-note" role="status">' + esc(ui.message) + '</p>')
      : '';
    if (!Array.isArray(payments) || !payments.length) {
      return '<p class="empty-note">No payments yet — when someone pays with Biom Pay, the payment shows here as soon as their device syncs it.</p>' + msg;
    }
    var names = {};
    (profiles || []).forEach(function (p) { if (p && p.biomId) names[p.biomId] = p.name || ''; });
    var noKeyNote = ui.adminKeyPresent
      ? ''
      : '<p class="fineprint">Cancelling a held payment needs the <strong>admin key</strong> — add it in Settings → Connection to enable the Cancel buttons.</p>';
    return '<div class="table-scroll"><table class="scans-table"><thead><tr>' +
      '<th scope="col">Person</th><th scope="col">Amount</th><th scope="col">Store</th><th scope="col">State</th><th scope="col">Release</th><th scope="col">Received (Dhaka)</th><th scope="col"></th>' +
      '</tr></thead><tbody>' +
      payments.map(function (pay) {
        var personCell = '<span class="profile-name">' + esc(names[pay.biomId] || '—') + '</span>' +
          (pay.biomId ? '<span class="profile-id">' + esc(pay.biomId) + '</span>' : '');
        var releaseCell = pay.state === 'held' && pay.heldReason === 'amount' && typeof pay.releaseAt === 'number'
          ? esc(fmtDhaka(pay.releaseAt))
          : pay.state === 'held' && pay.heldReason === 'duress'
            ? 'Held until cancelled'
            : '—';
        var receivedTs = typeof pay.receivedTs === 'number' ? pay.receivedTs : pay.ts;
        var age = fmtAge(receivedTs, ui.now);
        var receivedCell = esc(fmtDhaka(receivedTs)) + (age ? '<div class="sub">' + esc(age) + '</div>' : '');
        var cancelCell = pay.state === 'held' && ui.adminKeyPresent
          ? '<button type="button" class="btn btn-light" data-action="payment-cancel" data-payment-id="' + esc(pay.id || '') + '"' +
            (ui.busyId === pay.id ? ' disabled' : '') + '>' + (ui.busyId === pay.id ? 'Working…' : 'Cancel payment') + '</button>'
          : '';
        return '<tr>' +
          '<td>' + personCell + '</td>' +
          '<td class="num">' + esc(fmtMoney(pay.amount)) + '</td>' +
          '<td>' + esc(pay.store || '—') + '</td>' +
          '<td>' + paymentStateBadge(pay) + '</td>' +
          '<td class="time">' + releaseCell + '</td>' +
          '<td class="time">' + receivedCell + '</td>' +
          '<td>' + cancelCell + '</td>' +
          '</tr>';
      }).join('') +
      '</tbody></table></div>' + noKeyNote + msg;
  }

  /* v118: the person drawer's Device recovery card. Shows the
     owner device, the authorised devices (deviceIds — devices
     that claimed this account with a verified palm scan), and
     the recovery grant state, with the Grant / Revoke controls
     (POST /api/admin/recovery, admin key). The copy states the
     contract plainly. ui = { adminKeyPresent, busy, message,
     tone, now }. A tombstone renders nothing, like the other
     drawer cards. */
  function renderRecoveryControlHtml(p, ui) {
    if (!p || p.deleted === true) return '';
    ui = ui || {};
    var msg = ui.message
      ? (ui.tone === 'err'
        ? '<p class="form-error" role="alert">' + esc(ui.message) + '</p>'
        : '<p class="ok-note" role="status">' + esc(ui.message) + '</p>')
      : '';
    var now = typeof ui.now === 'number' ? ui.now : Date.now();
    var grant = p.recoveryGrant && typeof p.recoveryGrant.expiresTs === 'number' ? p.recoveryGrant : null;
    var grantActive = !!grant && grant.expiresTs > now;
    var grantLine = grantActive
      ? 'Active until ' + fmtDhaka(grant.expiresTs)
      : grant
        ? 'None (the last grant expired ' + fmtDhaka(grant.expiresTs) + ')'
        : 'None';
    var devices = Array.isArray(p.deviceIds) ? p.deviceIds : [];
    var devicesLine = devices.length
      ? devices.map(function (id) { return '<span class="mono">' + esc(id) + '</span>'; }).join('<br>')
      : 'None';
    var open = '<article class="profile-card detail-card"><h3>Device recovery</h3>' +
      '<dl class="profile-meta">' +
      '<div><dt>Owner device</dt><dd>' + (p.ownerDeviceId ? '<span class="mono">' + esc(p.ownerDeviceId) + '</span>' : '—') + '</dd></div>' +
      '<div><dt>Authorised devices</dt><dd>' + devicesLine + '</dd></div>' +
      '<div><dt>Recovery grant</dt><dd>' + esc(grantLine) + '</dd></div>' +
      '</dl>' +
      '<p class="fineprint">A recovery grant lets this account be re-enrolled on a new device within 24 hours. The palm bank is re-captured on the new device; the account number and the money mirrors stay. A grant is used up (consumed) the moment a re-enrolment lands, and granting again replaces the current grant.</p>';
    if (!ui.adminKeyPresent) {
      return open +
        '<p class="fineprint">Recovery grants are not set up on this browser yet. Add the <strong>admin key</strong> in Settings → Connection to enable them — grants are protected by the admin key, not the read key.</p>' +
        '<button type="button" class="btn btn-light" data-action="open-settings">Open Settings</button>' + msg + '</article>';
    }
    return open +
      '<button type="button" class="btn btn-primary" data-action="recovery-grant"' + (ui.busy ? ' disabled' : '') + '>' + (ui.busy ? 'Working…' : (grantActive ? 'Grant recovery again' : 'Grant recovery')) + '</button>' +
      (grantActive
        ? ' <button type="button" class="btn btn-light" data-action="recovery-revoke"' + (ui.busy ? ' disabled' : '') + '>Revoke grant</button>'
        : '') +
      msg + '</article>';
  }

  /* ---------------- API ---------------- */

  function apiError(status, message) {
    var e = new Error(message || ('HTTP ' + status));
    e.status = status;
    return e;
  }

  function fetchJson(endpoint, readKey, path, fetchFn) {
    var f = fetchFn || (typeof fetch !== 'undefined' ? fetch : null);
    if (!f) return Promise.reject(apiError(0, 'fetch is not available'));
    var base = String(endpoint || '').replace(/\/+$/, '');
    return f(base + path, {
      method: 'GET',
      headers: { 'x-read-key': readKey, 'Accept': 'application/json' }
    }).then(function (res) {
      if (res.status === 401) throw apiError(401, 'unauthorised');
      if (!res.ok) throw apiError(res.status, 'HTTP ' + res.status);
      return res.json();
    });
  }

  /* v81: the research-frame count for the stats strip. The
     count route is ADMIN-key gated on the API (it sits with
     the other admin routes), so this goes through adminFetch
     with the sealed admin key; without one it resolves null.
     Any failure (older API, route absent, network) resolves
     null — the card simply stays hidden; research counting
     must never break the dashboard's main load. */
  function loadResearchCount(endpoint, adminKey, fetchFn) {
    if (!adminKey) return Promise.resolve(null);
    return adminFetch(endpoint, adminKey, '/api/admin/research', null, fetchFn)
      .then(function (j) {
        if (!j || typeof j.frames !== 'number') return null;
        return { bundles: typeof j.bundles === 'number' ? j.bundles : 0, frames: j.frames, byDay: j.byDay || {} };
      })
      .catch(function () { return null; });
  }

  /* v83: per-section loading. Each endpoint settles on its own:
     one failing endpoint degrades only its own section (the UI
     keeps the other section's data and gives the failed section
     its own retry) instead of the old all-or-nothing loadAll. */
  function loadSections(endpoint, readKey, fetchFn) {
    function settle(promise, key) {
      return promise.then(function (items) {
        var out = { ok: true }; out[key] = items; return out;
      }).catch(function (err) {
        var out = { ok: false, error: err }; out[key] = null; return out;
      });
    }
    var epochSeen = null;
    var paymentsSeen = null;
    return Promise.all([
      settle(fetchJson(endpoint, readKey, '/api/scans', fetchFn).then(function (j) { return Array.isArray(j.scans) ? j.scans : []; }), 'scans'),
      settle(fetchJson(endpoint, readKey, '/api/profiles?summary=1', fetchFn).then(function (j) {
        /* v116: the summary body's reset epoch rides along
           (the Settings reset card shows the current epoch). */
        if (typeof j.resetEpoch === 'number') epochSeen = j.resetEpoch;
        /* v118: the full summary body also carries the demo
           payments (payment views) for the Held payments
           section; an older API without the field leaves
           paymentsSeen null and the section keeps its data. */
        if (Array.isArray(j.demoPayments)) paymentsSeen = j.demoPayments;
        return Array.isArray(j.profiles) ? j.profiles : [];
      }), 'profiles')
    ]).then(function (r) {
      var out = { scans: r[0], profiles: r[1] };
      if (epochSeen !== null && out.profiles.ok) out.profiles.resetEpoch = epochSeen;
      if (paymentsSeen !== null && out.profiles.ok) out.profiles.demoPayments = paymentsSeen;
      return out;
    });
  }

  /* v83: the research count WITH its reason. loadResearchCount
     (v81) swallows every failure into null — which is why the
     card used to vanish silently. This state version says WHY:
     'no-admin-key' (nothing was attempted), 'error' (attempted,
     failed, here is the error), or 'ok' with the counts. */
  function loadResearchState(endpoint, adminKey, fetchFn) {
    if (!adminKey) return Promise.resolve({ status: 'no-admin-key' });
    return adminFetch(endpoint, adminKey, '/api/admin/research', null, fetchFn)
      .then(function (j) {
        if (!j || typeof j.frames !== 'number') return { status: 'error', error: apiError(0, 'The API answered without a frame count.') };
        return { status: 'ok', bundles: typeof j.bundles === 'number' ? j.bundles : 0, frames: j.frames, byDay: j.byDay || {} };
      })
      .catch(function (err) { return { status: 'error', error: err }; });
  }

  /* v83: the Research Frames section ALWAYS renders — never an
     absent card. Every state is What + Why + Next (Phase 1 G4). */
  function renderResearchCardHtml(rs) {
    rs = rs || { status: 'loading' };
    var head = '<div class="panel-head"><h3>Research Frames</h3></div>';
    if (rs.status === 'ok') {
      return head + '<p class="stat-value num">' + esc(rs.frames) + '</p>' +
        '<p class="muted">' + esc(rs.bundles) + ' stored bundles received (simulation / research mode). These frames are anonymous by design — each bundle carries only an anonymous research code, never a name or Biom ID — so frames are counted and deleted by code, never linked to a person.</p>' +
        '<p class="fineprint">Withdrawal: a person quotes the research code shown on their device; delete it in Settings → Admin Log → Research frames.</p>';
    }
    if (rs.status === 'no-admin-key') {
      return head + '<p class="empty-note">Research frames are not shown on this browser yet — because no <strong>admin key</strong> is saved here, and the research count is protected by the admin key, not the read key. Nothing is broken and no frames are hidden from the server. Next: add the admin key in Settings → Connection, then this section loads.</p>';
    }
    if (rs.status === 'error') {
      var why = rs.error && rs.error.status === 401 ? 'the admin key was refused by the API'
        : rs.error && rs.error.status === 503 ? 'admin controls are not configured on the server (BIOM_ADMIN_KEY is not set)'
        : rs.error && rs.error.status ? 'the API answered with an error (HTTP ' + rs.error.status + ')'
        : 'the API could not be reached';
      return head + '<p class="empty-note">The research frame count could not be loaded — ' + esc(why) + '. The rest of the dashboard is unaffected. Next: check the admin key in Settings → Connection, or retry.</p>' +
        '<button type="button" class="btn btn-light" data-action="research-retry">Retry research frames</button>';
    }
    return head + '<div class="skelcard" aria-hidden="true"><div class="skelbar w40"></div><div class="skelbar w65"></div></div><p class="fineprint">Loading research frames…</p>';
  }

  /* v83: a section-level error (What + Why + Next) with the
     section's own retry. section is a stable key the wiring maps
     back to a loader ('scans' | 'profiles'). */
  function renderSectionErrorHtml(section, err) {
    var label = section === 'profiles' ? 'People' : 'Scan Log';
    var why = err && err.status === 401 ? 'the read key was refused by the API (unauthorised) — the key sealed in this browser does not match the READ_KEY on the server'
      : err && err.status ? 'the API answered with an error (HTTP ' + err.status + ')'
      : 'the API could not be reached — check the endpoint address and your connection';
    return '<p class="empty-note" role="alert">' + esc(label) + ' could not be loaded — ' + esc(why) + '. ' +
      'Other sections are unaffected and any records already shown are unchanged. Next: retry this section.</p>' +
      '<button type="button" class="btn btn-light" data-retry-section="' + esc(section) + '">Retry ' + esc(label) + '</button>';
  }

  /* v83: one global search across people and scan records —
     name, Biom ID, palm code (the sealed-bank fingerprint),
     registration IP and latest IP (Phase 1 A2/E5). */
  function globalSearch(profiles, scans, query) {
    var q = String(query || '').trim().toLowerCase();
    if (!q) return { people: [], scans: [] };
    function hit(parts) { return parts.some(function (x) { return x && String(x).toLowerCase().indexOf(q) !== -1; }); }
    return {
      people: (profiles || []).filter(function (p) {
        return p && hit([p.name, p.biomId, p.bankFingerprint, p.regIp, p.lastIp, p.phone]);
      }),
      scans: (scans || []).filter(function (x) {
        return x && hit([x.profileName, x.biomId, x.ip]);
      })
    };
  }

  /* v83: auto-refresh preference. Default ON; the stored value
     is the string '0'/'1' under LS_AUTO_REFRESH. store is any
     getItem/setItem object (localStorage in the browser). */
  function readAutoRefreshPref(store) {
    try { var v = store && store.getItem(LS_AUTO_REFRESH); return v === null || v === undefined ? true : v !== '0'; }
    catch (e) { return true; }
  }
  function writeAutoRefreshPref(store, on) {
    try { if (store) store.setItem(LS_AUTO_REFRESH, on ? '1' : '0'); } catch (e) { /* storage unavailable */ }
    return !!on;
  }

  function loadAll(endpoint, readKey, fetchFn) {
    return Promise.all([
      fetchJson(endpoint, readKey, '/api/scans', fetchFn),
      /* v62 (Seat 1 Spec C5/D8/G5): summaries only — the full
         bank list is never fetched by this dashboard. */
      fetchJson(endpoint, readKey, '/api/profiles?summary=1', fetchFn)
    ]).then(function (r) {
      return {
        scans: Array.isArray(r[0].scans) ? r[0].scans : [],
        profiles: Array.isArray(r[1].profiles) ? r[1].profiles : []
      };
    });
  }

  /* ---------------- v78: admin API (Block / Unblock / log) ----
     Gated server-side by BIOM_ADMIN_KEY; the dashboard sends the
     admin key (unsealed from the same password seal as the read
     key) in the x-admin-key header only. Errors keep the parsed
     body on err.body so the UI can tell "not configured" (503)
     from "key refused" (401) from "blocked" states. */
  function adminFetch(endpoint, adminKey, path, body, fetchFn) {
    var f = fetchFn || (typeof fetch !== 'undefined' ? fetch : null);
    if (!f) return Promise.reject(apiError(0, 'fetch is not available'));
    var base = String(endpoint || '').replace(/\/+$/, '');
    var opts = { method: body ? 'POST' : 'GET', headers: { 'x-admin-key': adminKey, 'Accept': 'application/json' } };
    if (body) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    return f(base + path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (json) {
        if (!res.ok) {
          var e = apiError(res.status, (json && json.error) || ('HTTP ' + res.status));
          e.body = json || {};
          throw e;
        }
        return json;
      });
    });
  }

  function adminBlock(endpoint, adminKey, biomId, reason, fetchFn) {
    return adminFetch(endpoint, adminKey, '/api/admin/block', { biomId: biomId, reason: reason || '' }, fetchFn);
  }

  function adminUnblock(endpoint, adminKey, biomId, fetchFn) {
    return adminFetch(endpoint, adminKey, '/api/admin/unblock', { biomId: biomId }, fetchFn);
  }

  function adminLog(endpoint, adminKey, fetchFn) {
    return adminFetch(endpoint, adminKey, '/api/admin/log', null, fetchFn)
      .then(function (json) { return Array.isArray(json.entries) ? json.entries : []; });
  }

  function adminBlockedIps(endpoint, adminKey, fetchFn) {
    return adminFetch(endpoint, adminKey, '/api/admin/blocked-ips', null, fetchFn)
      .then(function (json) { return Array.isArray(json.entries) ? json.entries : []; });
  }

  /* v82 (Phase 6): research-frame withdrawal deletion. The API
     (v81) deletes every stored bundle for ONE anonymous research
     code via POST /api/admin/research-delete {researchId} and
     answers {ok, researchId, removed} — removed = bundles removed.
     Until v82 the dashboard showed the research count but had NO
     control for this route, so the v81 privacy promise could not
     be carried out from the dashboard at all. */
  function adminResearchDelete(endpoint, adminKey, researchId, fetchFn) {
    return adminFetch(endpoint, adminKey, '/api/admin/research-delete', { researchId: researchId }, fetchFn);
  }

  /* v87: DEVICE revoke / un-revoke — POST /api/devices/revoke
     {deviceId, revoked}. This route is gated by the READ key on
     the API (not the admin key): it is the device-registry
     blacklist switch, and the API itself refuses an un-revoke
     (403, body.blocked) when the device belongs to a currently
     BLOCKED person — unblocking a person stays an admin-key
     action and is never smuggled through here. The response
     body rides errors as err.body, like adminFetch. */
  function deviceSetRevoked(endpoint, readKey, deviceId, revoked, fetchFn) {
    var f = fetchFn || (typeof fetch !== 'undefined' ? fetch : null);
    if (!f) return Promise.reject(apiError(0, 'fetch is not available'));
    var base = String(endpoint || '').replace(/\/+$/, '');
    return f(base + '/api/devices/revoke', {
      method: 'POST',
      headers: { 'x-read-key': readKey, 'Accept': 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: deviceId, revoked: revoked === true })
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (json) {
        if (!res.ok) {
          var e = apiError(res.status, (json && json.error) || ('HTTP ' + res.status));
          e.body = json || {};
          throw e;
        }
        return json;
      });
    });
  }

  /* v87: the Devices card in the person drawer. The profile
     summary names the OWNER device; this card is where that
     device is revoked or restored. It is deliberately a
     separate card from Access control (Block / Unblock): the
     two switches act on different things — a device switch
     never blocks the person, and unblocking a person never
     restores a device. ui = { armed: ''|'revoke'|'unrevoke',
     busy, message, tone }. The summary does not carry the
     device's live revoked flag (the API has no registry read
     route), so both actions are offered and the API's answer
     is reported as it comes back. */
  function renderDeviceControlHtml(p, ui) {
    if (!p || p.deleted === true || !p.ownerDeviceId) return '';
    ui = ui || {};
    var msg = ui.message
      ? (ui.tone === 'err'
        ? '<p class="form-error" role="alert">' + esc(ui.message) + '</p>'
        : '<p class="ok-note" role="status">' + esc(ui.message) + '</p>')
      : '';
    var kind = p.deviceKind === 'phone' ? 'Phone' : p.deviceKind === 'tablet' ? 'Tablet' : p.deviceKind === 'desktop' ? 'Desktop' : 'Not reported';
    var open = '<article class="profile-card detail-card"><h3>Devices</h3>' +
      '<dl class="profile-meta">' +
      '<div><dt>Owner device</dt><dd><span class="mono">' + esc(p.ownerDeviceId) + '</span></dd></div>' +
      '<div><dt>Device class</dt><dd>' + esc(kind) + '</dd></div>' +
      '</dl>' +
      '<p class="fineprint">Revoking stops this one device from syncing or paying — it never blocks the person, and their other devices keep working. Restoring (un-revoke) lets a revoked device sign in and sync again — for example a laptop the system revoked automatically under the tamper rules. Restoring never unblocks a person: if this person is blocked, the API refuses the restore until they are unblocked above.</p>';
    if (ui.armed === 'unrevoke') {
      return open +
        '<button type="button" class="btn btn-primary" data-action="device-unrevoke-confirm"' + (ui.busy ? ' disabled' : '') + '>' + (ui.busy ? 'Working…' : 'Confirm restore this device') + '</button> ' +
        '<button type="button" class="btn btn-light" data-action="device-cancel"' + (ui.busy ? ' disabled' : '') + '>Cancel</button>' + msg + '</article>';
    }
    if (ui.armed === 'revoke') {
      return open +
        '<button type="button" class="btn btn-danger" data-action="device-revoke-confirm"' + (ui.busy ? ' disabled' : '') + '>' + (ui.busy ? 'Working…' : 'Confirm revoke this device') + '</button> ' +
        '<button type="button" class="btn btn-light" data-action="device-cancel"' + (ui.busy ? ' disabled' : '') + '>Cancel</button>' + msg + '</article>';
    }
    return open +
      '<button type="button" class="btn btn-light" data-action="device-unrevoke-arm"' + (ui.busy ? ' disabled' : '') + '>Restore this device (un-revoke)</button> ' +
      '<button type="button" class="btn btn-danger" data-action="device-revoke-arm"' + (ui.busy ? ' disabled' : '') + '>Revoke this device</button>' + msg + '</article>';
  }

  /* v87 (v113 owner visibility, console side): the newest app
     build that wrote a scan record for this person. Scan records
     have carried appVersion since the app's v103 sync stamp, so
     this reads data the console already holds. A per-DEVICE
     registry stamp (the API's x-app-version workstream) is not
     depended on; when it lands, this is where it would join. */
  function latestAppVersion(p, scans) {
    if (!p) return null;
    var best = null, bestTs = -1;
    (scans || []).forEach(function (s) {
      if (!s || s.biomId !== p.biomId || !s.appVersion) return;
      if ((s.ts || 0) >= bestTs) { bestTs = s.ts || 0; best = s.appVersion; }
    });
    return best;
  }

  /* The research-delete control (Settings → Admin activity).
     ui = { adminKeyPresent, code, armed, busy, message, tone }.
     Two-step by design (Fraud Checking seat): typing a code and
     tapping Delete only ARMS the control; the destructive POST
     fires only from the separate Confirm button, and the wiring
     refuses to confirm if the code changed after arming. With no
     admin key sealed the control explains itself and renders no
     actionable button at all. */
  function renderResearchDeleteHtml(ui) {
    ui = ui || {};
    var msg = ui.message
      ? (ui.tone === 'err'
        ? '<p class="form-error" role="alert">' + esc(ui.message) + '</p>'
        : '<p class="ok-note" role="status">' + esc(ui.message) + '</p>')
      : '';
    if (!ui.adminKeyPresent) {
      return '<p class="fineprint">Research-frame deletion is not set up on this browser yet. Add the <strong>admin key</strong> in Connection above to enable it — deletion is protected by the admin key, not the read key.</p>' + msg;
    }
    if (ui.armed) {
      return '<p class="fineprint">This permanently deletes every stored research bundle for this code from the research store. It cannot be undone from here.</p>' +
        '<p class="mono">' + esc(ui.code || '') + '</p>' +
        '<button type="button" class="btn btn-danger" data-action="research-delete-confirm"' + (ui.busy ? ' disabled' : '') + '>' + (ui.busy ? 'Working…' : 'Confirm delete') + '</button> ' +
        '<button type="button" class="btn btn-light" data-action="research-delete-cancel"' + (ui.busy ? ' disabled' : '') + '>Cancel</button>' + msg;
    }
    return '<label class="field"><span>Research code</span>' +
      '<input type="text" id="researchCodeInput" placeholder="res-…" spellcheck="false" autocomplete="off" value="' + esc(ui.code || '') + '"></label>' +
      '<button type="button" class="btn btn-danger" data-action="research-delete-arm"' + (ui.busy ? ' disabled' : '') + '>Delete stored frames for this code</button>' + msg;
  }

  /* The DEVELOPMENT master reset control (Settings, v116 —
     the Chairman's order, 2026-12-01; a development-mode
     feature, for testing). ui = { adminKeyPresent, armed,
     busy, message, tone, epoch }. Two-step like the device
     restore: the first tap ARMS and shows exactly what will
     happen — including the honest boundary — and only the
     separate Confirm fires the POST. The copy states the
     propagation contract plainly: the wipe reaches every
     device on its next online open, before the wallet is
     used; a phone that stays offline keeps its stale local
     copy until then, and its old credential is already dead
     server-side, so stale data can never sync back. */
  function renderMasterResetHtml(ui) {
    ui = ui || {};
    var msg = ui.message
      ? (ui.tone === 'err'
        ? '<p class="form-error" role="alert">' + esc(ui.message) + '</p>'
        : '<p class="ok-note" role="status">' + esc(ui.message) + '</p>')
      : '';
    if (!ui.adminKeyPresent) {
      return '<p class="fineprint">The master reset is not set up on this browser yet. Add the <strong>admin key</strong> in Connection above to enable it — the reset is protected by the admin key, not the read key.</p>' + msg;
    }
    var epochLine = typeof ui.epoch === 'number'
      ? '<p class="fineprint">Current reset epoch: <strong>' + esc(ui.epoch) + '</strong>. The next reset raises it by one.</p>'
      : '';
    if (ui.armed) {
      return '<p class="fineprint"><strong>Development master reset — this wipes the whole system.</strong> ' +
        'Every profile and palm bank, every scan record, every payment binding and every device credential is deleted, and account numbering restarts — the next registration is TSGB1. ' +
        'The reset also reaches every phone and laptop: on its next online open, each device wipes its own local BIOM data before the wallet can be used and starts on the fresh registration flow. ' +
        'A device that stays offline keeps its stale local copy until that next online open — its old credential is already dead on the server, so the stale data can never sync back. ' +
        'What survives: this admin log (the reset is recorded in it) and the blocked-IP list. This cannot be undone.</p>' +
        epochLine +
        '<button type="button" class="btn btn-danger" data-action="master-reset-confirm"' + (ui.busy ? ' disabled' : '') + '>' + (ui.busy ? 'Working…' : 'Confirm master reset — wipe everything') + '</button> ' +
        '<button type="button" class="btn btn-light" data-action="master-reset-cancel"' + (ui.busy ? ' disabled' : '') + '>Cancel</button>' + msg;
    }
    return '<p class="fineprint">Development only — for testing. Wipes every profile, bank, scan record, payment binding and device credential on the server, restarts account numbering at TSGB1, and makes every device wipe itself on its next online open. The admin log and the blocked-IP list survive.</p>' +
      epochLine +
      '<button type="button" class="btn btn-danger" data-action="master-reset-arm"' + (ui.busy ? ' disabled' : '') + '>Master reset…</button>' + msg;
  }

  /* The DEVELOPMENT master reset call (v116): POST
     /api/admin/reset with the explicit confirm field the API
     requires. Resolves the API's answer ({ ok, resetEpoch,
     wiped }) — the wiring shows the counts and refreshes into
     the clean empty state. */
  function masterReset(endpoint, adminKey, fetchFn) {
    return adminFetch(endpoint, adminKey, '/api/admin/reset', { masterReset: true }, fetchFn);
  }

  /* v118: the recovery grant switch (drawer → Device recovery
     card): POST /api/admin/recovery { biomId, action } with the
     admin key. Grant answers { ok, biomId, recoveryGrant };
     revoke clears the grant server-side. */
  function adminRecovery(endpoint, adminKey, biomId, action, fetchFn) {
    return adminFetch(endpoint, adminKey, '/api/admin/recovery', { biomId: biomId, action: action }, fetchFn);
  }

  /* v118: the Chairman's cancel for a held demo payment:
     POST /api/admin/payments-cancel { id } with the admin key.
     The API applies the same transition as the customer's own
     cancel, with cancelledBy 'chairman' and an admin-log entry. */
  function adminPaymentsCancel(endpoint, adminKey, id, fetchFn) {
    return adminFetch(endpoint, adminKey, '/api/admin/payments-cancel', { id: id }, fetchFn);
  }

  /* ---------------- credential seal (v63) -----------------------
     AES-GCM-256 under a PBKDF2-SHA-256 key derived from the
     dashboard password (600,000 iterations, random 16-byte salt,
     fresh 12-byte IV per seal). The sealed record is plain JSON
     of base64 parts — it contains no readable credential, and
     the password is never stored: unsealing with a wrong
     password fails the GCM tag check and rejects. */

  var PBKDF2_ITERATIONS = 600000;

  function bytesToB64(bytes) {
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }

  function b64ToBytes(str) {
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(String(str), 'base64'));
    var bin = atob(String(str));
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function subtleCrypto() {
    return (typeof crypto !== 'undefined' && crypto.subtle) ? crypto.subtle : null;
  }

  function deriveSealKey(subtle, password, salt, iterations) {
    return subtle.importKey('raw', new TextEncoder().encode(String(password)), 'PBKDF2', false, ['deriveKey'])
      .then(function (base) {
        return subtle.deriveKey(
          { name: 'PBKDF2', salt: salt, iterations: iterations, hash: 'SHA-256' },
          base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      });
  }

  function sealCredentials(password, creds) {
    var subtle = subtleCrypto();
    if (!subtle) return Promise.reject(new Error('WebCrypto is not available in this browser'));
    var salt = crypto.getRandomValues(new Uint8Array(16));
    var iv = crypto.getRandomValues(new Uint8Array(12));
    return deriveSealKey(subtle, password, salt, PBKDF2_ITERATIONS).then(function (key) {
      /* v78: the admin key (Block/Unblock control) rides the
         same seal as the read key — same password, same
         per-origin storage, never plain text. Absent = ''. */
      var payload = JSON.stringify({ endpoint: creds.endpoint, readKey: creds.readKey, adminKey: creds.adminKey || '' });
      return subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, new TextEncoder().encode(payload));
    }).then(function (ct) {
      return {
        v: 1, iter: PBKDF2_ITERATIONS,
        salt: bytesToB64(salt), iv: bytesToB64(iv), ct: bytesToB64(new Uint8Array(ct))
      };
    });
  }

  function unsealCredentials(password, sealed) {
    var subtle = subtleCrypto();
    if (!subtle) return Promise.reject(new Error('WebCrypto is not available in this browser'));
    if (!sealed || sealed.v !== 1 || !sealed.salt || !sealed.iv || !sealed.ct) {
      return Promise.reject(new Error('No sealed credential on this browser'));
    }
    return deriveSealKey(subtle, password, b64ToBytes(sealed.salt), sealed.iter || PBKDF2_ITERATIONS)
      .then(function (key) {
        return subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(sealed.iv) }, key, b64ToBytes(sealed.ct));
      })
      .then(function (pt) {
        var obj = JSON.parse(new TextDecoder().decode(pt));
        if (!obj || !obj.readKey) throw new Error('Sealed credential is incomplete');
        /* v78: seals written before v78 carry no adminKey — they
           open with an empty one (blocking simply stays unset up
           until the key is added in Settings). */
        return { endpoint: obj.endpoint || DEFAULT_ENDPOINT, readKey: obj.readKey, adminKey: obj.adminKey || '' };
      });
  }

  var Core = {
    DEFAULT_ENDPOINT: DEFAULT_ENDPOINT,
    PBKDF2_ITERATIONS: PBKDF2_ITERATIONS,
    sealCredentials: sealCredentials,
    unsealCredentials: unsealCredentials,
    esc: esc,
    fmtScore: fmtScore,
    fmtDhaka: fmtDhaka,
    fmtDhakaShort: fmtDhakaShort,
    kindLabel: kindLabel,
    handLabel: handLabel,
    classifyResult: classifyResult,
    computeStats: computeStats,
    filterScans: filterScans,
    kindsPresent: kindsPresent,
    renderStatsHtml: renderStatsHtml,
    renderProfilesHtml: renderProfilesHtml,
    renderScansRowsHtml: renderScansRowsHtml,
    renderKindOptionsHtml: renderKindOptionsHtml,
    sortProfiles: sortProfiles,
    renderBanksRowsHtml: renderBanksRowsHtml,
    renderBankDetailHtml: renderBankDetailHtml,
    fmtDuration: fmtDuration,
    isSlowScan: isSlowScan,
    durationHtml: durationHtml,
    renderRecentScansRowsHtml: renderRecentScansRowsHtml,
    renderVaultHealthHtml: renderVaultHealthHtml,
    renderScanCardsHtml: renderScanCardsHtml,
    fmtMoney: fmtMoney,
    netLine: netLine,
    latestNet: latestNet,
    walletTotals: walletTotals,
    renderPersonControlHtml: renderPersonControlHtml,
    renderBlockActionHtml: renderBlockActionHtml,
    renderAdminLogHtml: renderAdminLogHtml,
    renderBlockedIpsHtml: renderBlockedIpsHtml,
    adminBlock: adminBlock,
    adminUnblock: adminUnblock,
    adminLog: adminLog,
    adminBlockedIps: adminBlockedIps,
    adminResearchDelete: adminResearchDelete,
    renderResearchDeleteHtml: renderResearchDeleteHtml,
    /* v116: presence + the development master reset. */
    ONLINE_WINDOW_MS: ONLINE_WINDOW_MS,
    presenceOf: presenceOf,
    presenceHtml: presenceHtml,
    renderMasterResetHtml: renderMasterResetHtml,
    masterReset: masterReset,
    /* v118: held payments + device recovery. */
    fmtAge: fmtAge,
    renderHeldPaymentsHtml: renderHeldPaymentsHtml,
    renderRecoveryControlHtml: renderRecoveryControlHtml,
    adminRecovery: adminRecovery,
    adminPaymentsCancel: adminPaymentsCancel,
    deviceSetRevoked: deviceSetRevoked,
    renderDeviceControlHtml: renderDeviceControlHtml,
    latestAppVersion: latestAppVersion,
    BUILD_STAMP: BUILD_STAMP,
    fetchJson: fetchJson,
    loadAll: loadAll,
    loadSections: loadSections,
    loadResearchCount: loadResearchCount,
    loadResearchState: loadResearchState,
    renderResearchCardHtml: renderResearchCardHtml,
    renderSectionErrorHtml: renderSectionErrorHtml,
    globalSearch: globalSearch,
    readAutoRefreshPref: readAutoRefreshPref,
    writeAutoRefreshPref: writeAutoRefreshPref,
    LS_AUTO_REFRESH: LS_AUTO_REFRESH
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = Core;
  if (typeof window !== 'undefined') window.TsgBiomCore = Core;

  /* ---------------- browser wiring ---------------- */

  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  var els = {};
  var state = { scans: [], profiles: [], demoPayments: [], research: null, researchState: { status: 'loading' }, sectionErrors: { scans: null, profiles: null }, lastUpdatedTs: null, bankPage: 0, scanPage: 0, bankQueryKey: '', scanQueryKey: '', loading: false, timer: null, presenceTimer: null, resetEpoch: null, bankSort: { key: 'name', dir: 1 }, displayedProfiles: [] };
  /* v63: the unsealed credentials live ONLY in this variable —
     memory, never storage. Locked means null, and refresh()
     does nothing while locked, so no API call can happen
     before the password unlocks the seal. */
  var sessionCreds = null;
  var setupMode = 'fresh'; // 'fresh' | 'migrate' (pre-v63 plaintext) | 'manage' (v78 Settings, unlocked)
  /* v78: the drawer Block/Unblock control's transient state. */
  var drawerUi = { biomId: '', armed: false, busy: false, message: '', tone: '' };
  /* v82: the research-delete control's transient state. armedCode
     pins the code that was armed — a confirm with a different code
     is refused, so the destructive POST can only ever target the
     exact code the Chairman read back in the confirm step. */
  var researchUi = { armed: false, armedCode: '', busy: false, message: '', tone: '' };
  /* v116: the development master-reset control's UI state
     (same two-step arm/confirm discipline as researchUi). */
  var masterUi = { armed: false, busy: false, message: '', tone: '' };
  /* v87: device un-revoke state. The admin log is append-only —
     a successful restore does not rewrite the revocation entry,
     so the devices restored during THIS session are remembered
     here and the entry renders as restored. The drawer's own
     device card keeps its separate two-step state. */
  var logDeviceUi = { busyDeviceId: '', unrevokedIds: {}, message: '', tone: '' };
  var drawerDeviceUi = { biomId: '', armed: '', busy: false, message: '', tone: '' };
  /* v118: the drawer's Device recovery card state and the Held
     payments section's cancel state (same transient pattern). */
  var drawerRecoveryUi = { biomId: '', busy: false, message: '', tone: '' };
  var paymentsUi = { busyId: '', message: '', tone: '' };

  function $(id) { return document.getElementById(id); }

  function storedSealed() {
    try {
      var raw = window.localStorage.getItem(LS_SEALED);
      if (!raw) return null;
      var obj = JSON.parse(raw);
      return obj && obj.v === 1 ? obj : null;
    } catch (e) { /* storage unavailable */ }
    return null;
  }

  function saveSealed(sealed) {
    try { window.localStorage.setItem(LS_SEALED, JSON.stringify(sealed)); } catch (e) { /* storage unavailable */ }
  }

  /* Pre-v63 browsers hold the key in plain text. It is read
     ONLY to migrate it into the seal, and deleted the moment
     the seal is written. Nothing new is ever written there. */
  function legacyCreds() {
    try {
      var endpoint = window.localStorage.getItem(LS_ENDPOINT);
      var key = window.localStorage.getItem(LS_READ_KEY);
      if (endpoint && key) return { endpoint: endpoint, readKey: key };
    } catch (e) { /* storage unavailable */ }
    return null;
  }

  function clearStored() {
    try {
      window.localStorage.removeItem(LS_SEALED);
      window.localStorage.removeItem(LS_ENDPOINT);
      window.localStorage.removeItem(LS_READ_KEY);
    } catch (e) { /* storage unavailable */ }
  }

  function hideAllViews() {
    els.lockView.hidden = true;
    els.firstRunView.hidden = true;
    els.settingsView.hidden = true;
    els.mainView.hidden = true;
  }

  /* v78: the front door when NO seal exists is a quiet notice —
     never the setup form. The form lives in Settings; this
     notice is the only path to it before a seal exists. */
  function showFirstRun(mode) {
    stopAutoRefresh();
    setupMode = mode || 'fresh';
    hideAllViews();
    els.firstRunView.hidden = false;
    els.topbarActions.hidden = true;
    var migrate = setupMode === 'migrate';
    els.firstRunTextFresh.hidden = migrate;
    els.firstRunTextMigrate.hidden = !migrate;
  }

  /* v78: the Settings page. mode 'fresh' | 'migrate' | 'manage'.
     In manage mode the session is live (topbar stays, Back shows,
     Admin activity loads); the form edits the sealed credentials
     and saving re-seals under the re-entered current password. */
  function showSettings(mode, message) {
    if (mode !== 'manage') stopAutoRefresh();
    setupMode = mode || 'fresh';
    hideAllViews();
    els.settingsView.hidden = false;
    var manage = setupMode === 'manage';
    var migrate = setupMode === 'migrate';
    els.topbarActions.hidden = !manage;
    els.settingsBackBtn.hidden = !manage;
    els.adminActivityCard.hidden = !manage;
    els.setupIntroFresh.hidden = manage || migrate;
    els.setupIntroMigrate.hidden = !migrate;
    els.setupIntroManage.hidden = !manage;
    els.fieldEndpointWrap.hidden = migrate;
    els.fieldKeyWrap.hidden = migrate;
    /* hidden or optional fields must not block form validation */
    els.endpointInput.required = !migrate && !manage;
    els.readKeyInput.required = !migrate && !manage;
    els.passwordConfirmInput.required = !manage;
    els.fieldConfirmWrap.hidden = manage;
    els.fieldAdminRemoveWrap.hidden = true;
    els.adminKeyRemoveInput.checked = false;
    els.passwordLabel.textContent = manage ? 'Dashboard password (to save changes)' : 'Dashboard password';
    els.connectBtn.textContent = migrate ? 'Seal the key and continue' : (manage ? 'Save connection settings' : 'Connect');
    if (manage && sessionCreds) {
      els.endpointInput.value = sessionCreds.endpoint;
      els.endpointInput.disabled = true; /* the endpoint is fixed for this build (CSP) */
      els.readKeyInput.value = '';
      els.readKeyInput.placeholder = 'Leave blank to keep the saved read key';
      els.adminKeyInput.value = '';
      els.adminKeyInput.placeholder = sessionCreds.adminKey ? 'Saved — leave blank to keep it' : 'Your BIOM_ADMIN_KEY';
      els.adminKeyState.textContent = sessionCreds.adminKey
        ? 'An admin key is saved on this browser (sealed). Block / Unblock is enabled.'
        : 'No admin key saved yet — Block / Unblock stays disabled until one is added.';
      els.fieldAdminRemoveWrap.hidden = !sessionCreds.adminKey;
      renderResearchDelete();
      renderMasterReset();
      loadAdminLog();
    } else {
      els.endpointInput.disabled = false;
      els.readKeyInput.placeholder = 'Your READ_KEY';
      els.adminKeyInput.placeholder = 'Your BIOM_ADMIN_KEY';
      els.adminKeyState.textContent = 'Optional. The admin key enables Block / Unblock and is sealed under the same password.';
    }
    if (message) {
      els.setupError.textContent = message;
      els.setupError.hidden = false;
    } else {
      els.setupError.hidden = true;
    }
  }

  function showLock(message) {
    stopAutoRefresh();
    hideAllViews();
    els.topbarActions.hidden = true;
    els.lockView.hidden = false;
    els.lockPasswordInput.value = '';
    if (message) {
      els.lockError.textContent = message;
      els.lockError.hidden = false;
    } else {
      els.lockError.hidden = true;
    }
  }

  function showMain() {
    hideAllViews();
    els.mainView.hidden = false;
    els.topbarActions.hidden = false;
    els.endpointChip.textContent = sessionCreds ? sessionCreds.endpoint : '';
    applyAutoRefreshPref();
  }

  function showError(err) {
    var creds = sessionCreds;
    els.statusBanner.hidden = true;
    if (err && err.status === 401) {
      els.errorText.textContent = 'The read key was refused by the API (unauthorised). ' +
        'The key sealed in this browser does not match the READ_KEY on the server.';
      els.reenterBtn.hidden = false;
    } else if (err && err.status) {
      els.errorText.textContent = 'The API answered with an error (HTTP ' + err.status + '). ' +
        'Your existing records below are unchanged.';
      els.reenterBtn.hidden = true;
    } else {
      els.errorText.textContent = 'Could not reach the API' +
        (creds ? ' at ' + creds.endpoint : '') +
        '. Check the endpoint address and your connection, then refresh.';
      els.reenterBtn.hidden = true;
    }
    els.errorBanner.hidden = false;
  }

  /* v83: the freshness line always says whether the data is
     live or may be stale, and when it was last loaded. */
  function stampFreshness() {
    if (!els.lastUpdatedLine) return;
    var on = !!(els.autoRefreshToggle && els.autoRefreshToggle.checked) && state.timer !== null;
    els.lastUpdatedLine.textContent = state.lastUpdatedTs
      ? 'Updated ' + Core.fmtDhaka(state.lastUpdatedTs) + (on ? ' · Live — auto-refresh on (30s)' : ' · Auto-refresh off — this data may be stale')
      : (on ? 'Auto-refresh on (30s) — loading…' : 'Auto-refresh off');
  }

  function renderResearch() {
    if (els.researchBody) els.researchBody.innerHTML = Core.renderResearchCardHtml(state.researchState);
  }

  function renderSectionErrors() {
    if (els.scansError) els.scansError.innerHTML = state.sectionErrors.scans ? Core.renderSectionErrorHtml('scans', state.sectionErrors.scans) : '';
    if (els.profilesError) els.profilesError.innerHTML = state.sectionErrors.profiles ? Core.renderSectionErrorHtml('profiles', state.sectionErrors.profiles) : '';
  }

  /* v83: the research section loads independently of the main
     sections — its failure or missing key never touches them. */
  function loadResearch() {
    var creds = sessionCreds;
    if (!creds || !els.researchBody) return Promise.resolve();
    if (state.researchState.status !== 'ok') { state.researchState = { status: 'loading' }; renderResearch(); }
    return Core.loadResearchState(creds.endpoint, creds.adminKey).then(function (rs) {
      state.researchState = rs;
      state.research = rs.status === 'ok' ? { bundles: rs.bundles, frames: rs.frames, byDay: rs.byDay } : null;
      renderResearch();
      if (!state.loading) renderAll();
    });
  }

  function renderAll() {
    var stats = Core.computeStats(state.scans, state.profiles, state.research, adminLogEntries);
    els.statsGrid.innerHTML = Core.renderStatsHtml(stats);

    /* v118: the Held payments section renders from the summary
       body's demoPayments (state.demoPayments), names resolved
       against the loaded profiles. */
    if (els.heldPaymentsBody) {
      els.heldPaymentsBody.innerHTML = Core.renderHeldPaymentsHtml(state.demoPayments, state.profiles, {
        adminKeyPresent: !!(sessionCreds && sessionCreds.adminKey),
        busyId: paymentsUi.busyId, message: paymentsUi.message, tone: paymentsUi.tone
      });
    }

    els.profilesEmpty.hidden = state.profiles.length !== 0 || !!state.sectionErrors.profiles;

    var currentKind = els.kindFilter.value;
    els.kindFilter.innerHTML = Core.renderKindOptionsHtml(state.scans, currentKind);
    if (currentKind && Core.kindsPresent(state.scans).indexOf(currentKind) !== -1) {
      els.kindFilter.value = currentKind;
    }

    var filtered = Core.filterScans(state.scans, {
      kind: els.kindFilter.value,
      result: els.resultFilter.value,
      query: els.searchInput.value
    });
    /* v83: Scan Log pagination — 25 per page, table and phone
       cards page together; the query/kind/result set is the key
       that resets the page. */
    var scanKey = (els.searchInput.value || '') + '|' + els.kindFilter.value + '|' + els.resultFilter.value;
    if (state.scanQueryKey !== scanKey) { state.scanQueryKey = scanKey; state.scanPage = 0; }
    var scanPages = Math.max(1, Math.ceil(filtered.length / 25));
    if (state.scanPage >= scanPages) state.scanPage = scanPages - 1;
    var pagedScans = filtered.slice(state.scanPage * 25, state.scanPage * 25 + 25);
    els.scansBody.innerHTML = Core.renderScansRowsHtml(pagedScans);
    if (els.scansCards) els.scansCards.innerHTML = Core.renderScanCardsHtml(pagedScans);
    els.scansEmpty.hidden = filtered.length !== 0 || !!state.sectionErrors.scans;
    if (els.scansPager) {
      els.scansPager.innerHTML = filtered.length > 25
        ? '<button type="button" class="btn btn-light" data-scan-page="prev"' + (state.scanPage === 0 ? ' disabled' : '') + '>Previous</button>' +
          '<span class="count-line">Page ' + (state.scanPage + 1) + ' of ' + scanPages + '</span>' +
          '<button type="button" class="btn btn-light" data-scan-page="next"' + (state.scanPage >= scanPages - 1 ? ' disabled' : '') + '>Next</button>'
        : '';
    }

    /* v66: Overview panels + Palm Banks table/drawer data */
    if (els.recentScansBody) {
      els.recentScansBody.innerHTML = Core.renderRecentScansRowsHtml(state.scans);
      els.recentScansEmpty.hidden = state.scans.length !== 0;
    }
    if (els.vaultHealth) els.vaultHealth.innerHTML = Core.renderVaultHealthHtml(state.profiles);
    var pq = els.profileSearchInput ? els.profileSearchInput.value.trim().toLowerCase() : '';
    var pstatus = els.profileStatusFilter ? els.profileStatusFilter.value : '';
    var shownProfiles = state.profiles.filter(function (p) {
      if (pstatus === 'live' && p.deleted === true) return false;
      if (pstatus === 'removed' && p.deleted !== true) return false;
      if (pq) {
        var hay = (String(p.name || '') + ' ' + String(p.biomId || '')).toLowerCase();
        if (hay.indexOf(pq) === -1) return false;
      }
      return true;
    });
    /* v83: People pagination (Carbon anatomy) — 25 per page,
       same page for the desktop table and the phone card list. */
    var queryKey = pq + '|' + pstatus + '|' + state.bankSort.key + '|' + state.bankSort.dir;
    if (state.bankQueryKey !== queryKey) { state.bankQueryKey = queryKey; state.bankPage = 0; }
    var sortedProfiles = Core.sortProfiles(shownProfiles, state.bankSort.key, state.bankSort.dir);
    var bankPages = Math.max(1, Math.ceil(sortedProfiles.length / 25));
    if (state.bankPage >= bankPages) state.bankPage = bankPages - 1;
    var pagedProfiles = sortedProfiles.slice(state.bankPage * 25, state.bankPage * 25 + 25);
    state.displayedProfiles = pagedProfiles;
    els.profilesGrid.innerHTML = Core.renderProfilesHtml(pagedProfiles);
    if (els.banksTableBody) {
      els.banksTableBody.innerHTML = Core.renderBanksRowsHtml(pagedProfiles);
    }
    if (els.banksPager) {
      els.banksPager.innerHTML = sortedProfiles.length > 25
        ? '<button type="button" class="btn btn-light" data-bank-page="prev"' + (state.bankPage === 0 ? ' disabled' : '') + '>Previous</button>' +
          '<span class="count-line">Page ' + (state.bankPage + 1) + ' of ' + bankPages + ' · ' + sortedProfiles.length + ' people</span>' +
          '<button type="button" class="btn btn-light" data-bank-page="next"' + (state.bankPage >= bankPages - 1 ? ' disabled' : '') + '>Next</button>'
        : '';
    }
    /* v83: the sorted column — and only it — shows its state. */
    document.querySelectorAll('.sort-btn').forEach(function (btn) {
      var key = btn.getAttribute('data-sort');
      if (!btn.getAttribute('data-label')) btn.setAttribute('data-label', btn.textContent);
      btn.textContent = btn.getAttribute('data-label') + (key === state.bankSort.key ? (state.bankSort.dir === 1 ? ' \u2191' : ' \u2193') : '');
    });
    if (els.banksEmpty) els.banksEmpty.hidden = !(state.profiles.length !== 0 && shownProfiles.length === 0);
    els.scanCountLine.textContent = state.scans.length === 0
      ? 'No scan records yet.'
      : 'Showing ' + filtered.length + ' of ' + state.scans.length + ' scan records, newest first.';
    /* v83: global search — matching people are listed grouped
       above the sections (the scan log below is already filtered
       by the same query). */
    if (els.globalSearchResults) {
      var q = els.searchInput.value.trim();
      if (!q) { els.globalSearchResults.hidden = true; els.globalSearchResults.innerHTML = ''; }
      else {
        var hits = Core.globalSearch(state.profiles, state.scans, q);
        els.globalSearchResults.hidden = false;
        els.globalSearchResults.innerHTML = '<div class="panel-head"><h3>People matching \u201c' + Core.esc(q) + '\u201d</h3></div>' +
          (hits.people.length
            ? hits.people.map(function (p) {
              var ipLine = [p.regIp ? 'Registered from ' + p.regIp : '', p.lastIp ? 'Last IP ' + p.lastIp : ''].filter(Boolean).join(' \u00b7 ');
              return '<button type="button" class="profile-card global-hit" data-biom-id="' + Core.esc(p.biomId || '') + '"><h3>' + Core.esc(p.name || 'Unnamed profile') + '</h3>' +
                '<div class="biom-id">' + Core.esc(p.biomId || '') + '</div>' +
                '<p class="fineprint">' + Core.esc(ipLine || 'No IP captured') + '</p></button>';
            }).join('')
            : '<p class="empty-note">No people match \u201c' + Core.esc(q) + '\u201d. The search covers name, Biom ID, palm code and IP address. Next: check the spelling, or clear the search to see everyone.</p>') +
          '<p class="count-line">' + hits.scans.length + ' scan record' + (hits.scans.length === 1 ? '' : 's') + ' match below in the Scan Log.</p>';
      }
    }
    renderSectionErrors();
  }

  /* v84 (Chairman, 2026-11-28): SILENT refresh — the auto-refresh
     tick must feel real-time: no "Loading…" banner, no button
     flicker, no skeleton, and no re-render at all when nothing
     changed. New data swaps in place; a silent failure keeps the
     data already on screen. Manual refresh keeps its feedback. */
  function dataSignature() {
    var s = state.scans.map(function (x) { return [x.id || '', x.ts || 0, x.result || ''].join(':'); }).join('|');
    /* v116: the activity fields ride the signature — a
       heartbeat moving a user's last-active time or IP is a
       real change the live view must show, not a no-op tick. */
    var p = state.profiles.map(function (x) { return [x.biomId || '', x.version || 0, x.blocked ? 1 : 0, x.deleted ? 1 : 0, x.lastActiveTs || 0, x.deviceLastSeenTs || 0, x.deviceLastIp || ''].join(':'); }).join('|');
    /* v118: a payment landing, settling or being cancelled is
       a real change the live view must show on the next tick. */
    var pay = state.demoPayments.map(function (x) { return [x.id || '', x.state || '', x.version || 0].join(':'); }).join('|');
    return s.length + '/' + p.length + '/' + (state.resetEpoch || 0) + '/' + s + '/' + p + '/' + pay;
  }
  function refresh(silent) {
    var creds = sessionCreds;
    if (!creds || state.loading) return Promise.resolve();
    var isSilent = silent === true && (state.scans.length > 0 || state.profiles.length > 0);
    state.loading = true;
    if (!isSilent) {
      els.refreshBtn.disabled = true;
      els.errorBanner.hidden = true;
      els.statusBanner.hidden = false;
      els.statusText.textContent = 'Loading records…';
    }
    /* Cold load: skeleton blocks in the final geometry while the
       fetch runs — never an empty frame, never the "no profiles"
       note mid-flight (v64 rule, kept in v83). */
    if (!state.scans.length && !state.profiles.length) {
      els.statsGrid.innerHTML = '<div class="skelstat"><div class="skelbar w40"></div><div class="skelbar w65"></div></div>' +
        '<div class="skelstat"><div class="skelbar w40"></div><div class="skelbar w65"></div></div>' +
        '<div class="skelstat"><div class="skelbar w40"></div><div class="skelbar w65"></div></div>';
      if (els.banksTableBody) els.banksTableBody.innerHTML = '<tr class="skeltrow"><td colspan="11"><div class="skelbar w65"></div></td></tr>' +
        '<tr class="skeltrow"><td colspan="11"><div class="skelbar w40"></div></td></tr>';
      if (els.recentScansBody) els.recentScansBody.innerHTML = '<tr class="skeltrow"><td colspan="4"><div class="skelbar w85"></div></td></tr>';
      if (els.scansCards) els.scansCards.innerHTML = '<div class="skelcard"><div class="skelbar w65"></div><div class="skelbar w40"></div></div>';
      els.profilesGrid.innerHTML = '<div class="skelcard"><div class="skelbar w65"></div><div class="skelbar w40"></div><div class="skelbar w85"></div></div>' +
        '<div class="skelcard"><div class="skelbar w65"></div><div class="skelbar w40"></div><div class="skelbar w85"></div></div>';
    }
    /* v83: per-section independent loading. Each section applies
       its own success; a failure degrades only that section (its
       error box + its own retry) and never discards the other
       section's data. The global banner appears only when BOTH
       sections fail. Research loads independently alongside. */
    loadResearch();
    return Core.loadSections(creds.endpoint, creds.readKey)
      .then(function (res) {
        var failed = [];
        if (res.scans.ok) { state.scans = res.scans.scans; state.sectionErrors.scans = null; }
        else { state.sectionErrors.scans = res.scans.error; failed.push(res.scans.error); }
        if (res.profiles.ok) { state.profiles = res.profiles.profiles; state.sectionErrors.profiles = null; if (typeof res.profiles.resetEpoch === 'number') state.resetEpoch = res.profiles.resetEpoch; if (Array.isArray(res.profiles.demoPayments)) state.demoPayments = res.profiles.demoPayments; }
        else { state.sectionErrors.profiles = res.profiles.error; failed.push(res.profiles.error); }
        if (failed.length < 2) {
          state.lastUpdatedTs = Date.now();
          if (!isSilent) els.statusBanner.hidden = true;
          stampFreshness();
          /* v84: a silent tick re-renders ONLY when the data
             actually changed — an unchanged tick changes nothing
             on screen at all (the real-time feeling he asked for). */
          var sig = dataSignature();
          if (!isSilent || sig !== state.dataSig) { state.dataSig = sig; renderAll(); }
        } else {
          if (isSilent) {
            /* v84: a silent failure keeps the screen as it is. */
            if (failed[0] && failed[0].status === 401) stopAutoRefresh();
          } else if (!state.scans.length && !state.profiles.length) {
            els.statsGrid.innerHTML = '';
            els.profilesGrid.innerHTML = '';
            if (els.banksTableBody) els.banksTableBody.innerHTML = '';
            if (els.recentScansBody) els.recentScansBody.innerHTML = '';
            showError(failed[0]);
            if (failed[0] && failed[0].status === 401) stopAutoRefresh();
          } else { renderAll(); showError(failed[0]); if (failed[0] && failed[0].status === 401) stopAutoRefresh(); }
        }
      })
      .then(function () {
        state.loading = false;
        if (!isSilent) els.refreshBtn.disabled = false;
      });
  }

  /* v83: one section's own retry — refetches ONLY that endpoint
     and re-renders; the other section is untouched. */
  function refreshSection(section) {
    var creds = sessionCreds;
    if (!creds) return Promise.resolve();
    var path = section === 'profiles' ? '/api/profiles?summary=1' : '/api/scans';
    return Core.fetchJson(creds.endpoint, creds.readKey, path)
      .then(function (j) {
        if (section === 'profiles') { state.profiles = Array.isArray(j.profiles) ? j.profiles : []; state.sectionErrors.profiles = null; if (Array.isArray(j.demoPayments)) state.demoPayments = j.demoPayments; }
        else { state.scans = Array.isArray(j.scans) ? j.scans : []; state.sectionErrors.scans = null; }
        state.lastUpdatedTs = Date.now();
        stampFreshness();
        renderAll();
      })
      .catch(function (err) {
        if (section === 'profiles') state.sectionErrors.profiles = err; else state.sectionErrors.scans = err;
        renderSectionErrors();
      });
  }

  /* v116 (FULLY LIVE — the Chairman's order, 2026-12-01):
     the summary polls every ~5 s, silently — no spinner, no
     banner, and an unchanged tick re-renders nothing at all
     (the dataSignature gate in refresh). Between polls a 5 s
     presence ticker updates ONLY the presence cells in
     place: online state is time-derived, so a user crossing
     the 90 s window flips to "Last seen …" with no data
     change, no fetch and no re-render. New registrations and
     records appear on the next poll, in place — never a page
     reload. */
  function startAutoRefresh() {
    stopAutoRefresh();
    state.timer = window.setInterval(function () { refresh(true); }, 5000);
    state.presenceTimer = window.setInterval(tickPresence, 5000);
  }

  function tickPresence() {
    var now = Date.now();
    var byId = {};
    state.profiles.forEach(function (p) { if (p && p.biomId) byId[p.biomId] = p; });
    document.querySelectorAll('[data-presence-for]').forEach(function (el) {
      var p = byId[el.getAttribute('data-presence-for')];
      if (!p) return;
      var pr = Core.presenceOf(p, now);
      var cls = 'presence ' + (pr.online ? 'presence-on' : 'presence-off');
      if (el.className !== cls) el.className = cls;
      for (var i = 0; i < el.childNodes.length; i++) {
        if (el.childNodes[i].nodeType === 3 && el.childNodes[i].nodeValue !== pr.label) el.childNodes[i].nodeValue = pr.label;
      }
    });
  }

  function stopAutoRefresh() {
    if (state.timer !== null) {
      window.clearInterval(state.timer);
      state.timer = null;
    }
    if (state.presenceTimer !== null) {
      window.clearInterval(state.presenceTimer);
      state.presenceTimer = null;
    }
    /* v83: stopping the TIMER (lock, disconnect, 401) no longer
       touches the toggle — the toggle mirrors the persisted
       preference, which survives lock/unlock by design. */
  }

  /* v83: apply the persisted auto-refresh preference when the
     dashboard opens. Default ON when nothing is stored. */
  function applyAutoRefreshPref() {
    if (!els.autoRefreshToggle) return;
    var on = Core.readAutoRefreshPref(window.localStorage);
    els.autoRefreshToggle.checked = on;
    if (on && sessionCreds) startAutoRefresh();
    stampFreshness();
  }

  /* v73 (Seat 1 dashboard F4): locking or disconnecting must
     not leave the last rendered records sitting in the hidden
     DOM (names, Biom IDs, device labels readable by anyone who
     unhides the node). Clear every rendered record container;
     the renderers repaint them on the next unlock + refresh. */
  function clearRendered() {
    ['statsGrid', 'profilesGrid', 'scansBody', 'banksTableBody', 'recentScansBody', 'scansCards', 'bankDrawerBody', 'vaultHealth', 'adminLogBody', 'blockedIpsBody', 'researchDeleteBody', 'masterResetBody'].forEach(function (id) {
      if (els[id]) els[id].innerHTML = '';
    });
  }

  function disconnect() {
    sessionCreds = null;
    researchUi = { armed: false, armedCode: '', busy: false, message: '', tone: '' };
    logDeviceUi = { busyDeviceId: '', unrevokedIds: {}, message: '', tone: '' };
    drawerDeviceUi = { biomId: '', armed: '', busy: false, message: '', tone: '' };
    adminLogEntries = [];
    clearStored();
    state.scans = [];
    state.profiles = [];
    clearRendered();
    els.readKeyInput.value = '';
    els.adminKeyInput.value = '';
    els.passwordInput.value = '';
    els.passwordConfirmInput.value = '';
    /* v78: after disconnecting there is no seal, so the front
       door is the quiet first-run notice again — never the form. */
    showFirstRun('fresh');
  }

  /* v78: the admin activity log in Settings. Read with the admin
     key only; a 503 from the API means BIOM_ADMIN_KEY is not set
     on the server and the copy says exactly that. */
  function loadAdminLog() {
    if (!sessionCreds || !els.adminLogBody) return;
    if (!sessionCreds.adminKey) {
      els.adminLogBody.innerHTML = '<p class="empty-note">Add the admin key in Connection above to read the admin log — it is protected by the admin key, not the read key.</p>';
      if (els.blockedIpsBody) els.blockedIpsBody.innerHTML = '';
      return;
    }
    els.adminLogBody.innerHTML = '<p class="fineprint">Loading the admin log…</p>';
    /* v79: the blocked-IP registry loads alongside the log —
       same key, same card. A failure here never hides the log:
       the registry area carries its own quiet note. */
    if (els.blockedIpsBody) {
      els.blockedIpsBody.innerHTML = '<p class="fineprint">Loading blocked IP addresses…</p>';
      Core.adminBlockedIps(sessionCreds.endpoint, sessionCreds.adminKey)
        .then(function (entries) {
          els.blockedIpsBody.innerHTML = Core.renderBlockedIpsHtml(entries);
        })
        .catch(function () {
          els.blockedIpsBody.innerHTML = '<p class="empty-note">Could not load the blocked IP list. Try Refresh log.</p>';
        });
    }
    Core.adminLog(sessionCreds.endpoint, sessionCreds.adminKey)
      .then(function (entries) {
        adminLogEntries = entries;
        renderAdminLog();
        /* v118: the Duress alerts stat counts from these
           entries — refresh the stats strip now they exist. */
        renderAll();
      })
      .catch(function (err) {
        if (err && err.status === 503) {
          els.adminLogBody.innerHTML = '<p class="empty-note">Admin controls are not configured on the server. Set BIOM_ADMIN_KEY in the API project\'s environment variables on Vercel and redeploy — until then block, unblock and this log stay off (they never fail open).</p>';
        } else if (err && err.status === 401) {
          els.adminLogBody.innerHTML = '<p class="empty-note">The admin key was refused by the API. Check the admin key in Connection above against BIOM_ADMIN_KEY on the server.</p>';
        } else {
          els.adminLogBody.innerHTML = '<p class="empty-note">Could not load the admin log. Check your connection and try Refresh log.</p>';
        }
      });
  }

  /* v87: the admin log's device un-revoke control. The entries
     are kept so a restore can re-render in place; the restore
     itself goes through the READ key (the route's own gate) and
     the API's answer decides the message — including its 403
     when the device belongs to a blocked person. */
  var adminLogEntries = [];
  function renderAdminLog() {
    if (!els.adminLogBody) return;
    var msg = logDeviceUi.message
      ? (logDeviceUi.tone === 'err'
        ? '<p class="form-error" role="alert">' + Core.esc(logDeviceUi.message) + '</p>'
        : '<p class="ok-note" role="status">' + Core.esc(logDeviceUi.message) + '</p>')
      : '';
    els.adminLogBody.innerHTML = msg + Core.renderAdminLogHtml(adminLogEntries, {
      canControl: !!sessionCreds,
      busyDeviceId: logDeviceUi.busyDeviceId,
      unrevokedIds: logDeviceUi.unrevokedIds
    });
  }

  function runLogDeviceUnrevoke(deviceId) {
    if (!sessionCreds || !deviceId || logDeviceUi.busyDeviceId) return;
    logDeviceUi.busyDeviceId = deviceId;
    logDeviceUi.message = '';
    renderAdminLog();
    Core.deviceSetRevoked(sessionCreds.endpoint, sessionCreds.readKey, deviceId, false)
      .then(function (res) {
        logDeviceUi.busyDeviceId = '';
        logDeviceUi.tone = 'ok';
        logDeviceUi.unrevokedIds[deviceId] = true;
        logDeviceUi.message = res && res.revoked === false
          ? 'Device ' + deviceId + ' restored. It can sign in and sync again from its next request.'
          : 'The API answered without confirming the restore for ' + deviceId + ' — refresh the log and check before relying on it.';
        renderAdminLog();
      })
      .catch(function (err) {
        logDeviceUi.busyDeviceId = '';
        logDeviceUi.tone = 'err';
        if (err && err.body && err.body.blocked) {
          logDeviceUi.message = 'The API refused: this device belongs to a blocked person (' + (err.body.biomId || 'unknown') + '). Unblock the person first — restoring a device never unblocks anyone.';
        } else if (err && err.status === 404) {
          logDeviceUi.message = 'The API has no device with that ID in its registry — it may already have been removed.';
        } else if (err && err.status === 401) {
          logDeviceUi.message = 'The read key was refused by the API. Check the read key in Connection above.';
        } else if (err && err.body && err.body.error) {
          logDeviceUi.message = 'The API refused: ' + err.body.error + '.';
        } else {
          logDeviceUi.message = 'Could not reach the API. Check your connection and try again.';
        }
        renderAdminLog();
      });
  }

  /* v82: the research-delete control (Settings → Admin activity).
     Defined before lock()/disconnect() reset it. The confirm step
     re-reads the armed code: if the input changed after arming,
     nothing is sent and the control disarms with the reason. */
  function renderResearchDelete() {
    if (!els.researchDeleteBody) return;
    var input = els.researchDeleteBody.querySelector('#researchCodeInput');
    var code = researchUi.armed ? researchUi.armedCode : (input ? input.value : (researchUi.armedCode || ''));
    els.researchDeleteBody.innerHTML = Core.renderResearchDeleteHtml({
      adminKeyPresent: !!(sessionCreds && sessionCreds.adminKey),
      code: code, armed: researchUi.armed, busy: researchUi.busy,
      message: researchUi.message, tone: researchUi.tone
    });
  }

  function runResearchDelete() {
    if (!sessionCreds || !sessionCreds.adminKey || researchUi.busy) return;
    var code = researchUi.armedCode;
    researchUi.busy = true;
    researchUi.message = '';
    renderResearchDelete();
    Core.adminResearchDelete(sessionCreds.endpoint, sessionCreds.adminKey, code)
      .then(function (res) {
        researchUi.busy = false;
        researchUi.armed = false;
        researchUi.armedCode = '';
        researchUi.tone = 'ok';
        var removed = res && typeof res.removed === 'number' ? res.removed : 0;
        researchUi.message = removed > 0
          ? 'Deleted. ' + removed + ' stored bundle' + (removed === 1 ? '' : 's') + ' removed for that research code.'
          : 'Done — no stored bundles were found for that research code, so nothing was removed.';
        renderResearchDelete();
        /* keep the Overview research count honest after a delete */
        loadResearch();
      })
      .catch(function (err) {
        researchUi.busy = false;
        researchUi.tone = 'err';
        if (err && err.status === 503) researchUi.message = 'Admin controls are not configured on the server. Set BIOM_ADMIN_KEY in the API project\'s environment variables on Vercel and redeploy — deletion stays off until then (it never fails open).';
        else if (err && err.status === 401) researchUi.message = 'The admin key was refused by the API. Check the admin key in Connection above against BIOM_ADMIN_KEY on the server.';
        else if (err && err.status === 400) researchUi.message = 'The API refused that research code. Check the code exactly as shown on the person\'s device and try again.';
        else if (err && err.body && err.body.error) researchUi.message = 'The API refused: ' + err.body.error + '.';
        else researchUi.message = 'Could not reach the API. Check your connection and try again.';
        renderResearchDelete();
      });
  }

  /* v116: the DEVELOPMENT master reset control (Settings).
     Two-step: arm shows the full contract (Core copy), confirm
     fires the POST. On success the dashboard refreshes into
     the clean empty state — counters at zero — and the admin
     log is reloaded so the master-reset entry is visible. */
  function renderMasterReset() {
    if (!els.masterResetBody) return;
    els.masterResetBody.innerHTML = Core.renderMasterResetHtml({
      adminKeyPresent: !!(sessionCreds && sessionCreds.adminKey),
      armed: masterUi.armed, busy: masterUi.busy,
      message: masterUi.message, tone: masterUi.tone,
      epoch: state.resetEpoch
    });
  }

  function runMasterReset() {
    if (!sessionCreds || !sessionCreds.adminKey || masterUi.busy) return;
    masterUi.busy = true;
    masterUi.message = '';
    renderMasterReset();
    Core.masterReset(sessionCreds.endpoint, sessionCreds.adminKey)
      .then(function (res) {
        masterUi.busy = false;
        masterUi.armed = false;
        masterUi.tone = 'ok';
        var wiped = res && res.wiped ? res.wiped : {};
        if (res && typeof res.resetEpoch === 'number') state.resetEpoch = res.resetEpoch;
        masterUi.message = 'Master reset done. Wiped: ' + (wiped.profiles || 0) + ' profiles, ' + (wiped.scans || 0) + ' scan records, ' + (wiped.devices || 0) + ' device credentials. ' +
          'Account numbering restarts at TSGB1 (reset epoch ' + (res && typeof res.resetEpoch === 'number' ? res.resetEpoch : '—') + '). ' +
          'Devices wipe themselves on their next online open. The admin log and the blocked-IP list were kept.';
        renderMasterReset();
        renderAdminLog();
        refresh();
      })
      .catch(function (err) {
        masterUi.busy = false;
        masterUi.tone = 'err';
        if (err && err.status === 503) masterUi.message = 'Admin controls are not configured on the server. Set BIOM_ADMIN_KEY in the API project\'s environment variables on Vercel and redeploy — the reset stays off until then (it never fails open).';
        else if (err && err.status === 401) masterUi.message = 'The admin key was refused by the API. Check the admin key in Connection above against BIOM_ADMIN_KEY on the server.';
        else if (err && err.body && err.body.error) masterUi.message = 'The API refused: ' + err.body.error + '.';
        else masterUi.message = 'Could not reach the API. Check your connection and try again.';
        renderMasterReset();
      });
  }

  function lock() {
    sessionCreds = null;
    researchUi = { armed: false, armedCode: '', busy: false, message: '', tone: '' };
    masterUi = { armed: false, busy: false, message: '', tone: '' };
    logDeviceUi = { busyDeviceId: '', unrevokedIds: {}, message: '', tone: '' };
    drawerDeviceUi = { biomId: '', armed: '', busy: false, message: '', tone: '' };
    drawerRecoveryUi = { biomId: '', busy: false, message: '', tone: '' };
    paymentsUi = { busyId: '', message: '', tone: '' };
    adminLogEntries = [];
    state.scans = [];
    state.profiles = [];
    state.demoPayments = [];
    clearRendered();
    /* v78 (Seat 1): locking clears the Settings form too — a
       password typed there for a save must not sit in the
       hidden DOM behind the lock screen (the v73 rule). */
    els.readKeyInput.value = '';
    els.adminKeyInput.value = '';
    els.passwordInput.value = '';
    els.passwordConfirmInput.value = '';
    showLock(null);
  }

  function init() {
    ['firstRunView', 'settingsView', 'lockView', 'mainView', 'topbarActions', 'endpointChip', 'setupForm', 'endpointInput',
     'readKeyInput', 'adminKeyInput', 'adminKeyState', 'fieldAdminWrap', 'fieldAdminRemoveWrap', 'adminKeyRemoveInput',
     'passwordInput', 'passwordConfirmInput', 'passwordLabel', 'fieldConfirmWrap', 'setupError', 'connectBtn',
     'setupIntroFresh', 'setupIntroMigrate', 'setupIntroManage', 'fieldEndpointWrap', 'fieldKeyWrap',
     'firstRunTextFresh', 'firstRunTextMigrate', 'firstRunSettingsBtn',
     'adminActivityCard', 'adminLogBody', 'blockedIpsBody', 'researchDeleteBody', 'masterResetBody', 'adminLogRefreshBtn', 'settingsBackBtn', 'settingsNavLink', 'bottomSettingsLink',
     'lockForm', 'lockPasswordInput', 'lockError', 'unlockBtn', 'lockResetBtn',
     'errorBanner', 'errorText', 'reenterBtn',
     'statusBanner', 'statusText', 'statsGrid', 'profilesGrid', 'profilesEmpty',
     'kindFilter', 'resultFilter', 'searchInput', 'scanCountLine', 'scansBody',
     'scansEmpty', 'refreshBtn', 'disconnectBtn', 'lockBtn', 'autoRefreshToggle',
     'lastUpdatedLine', 'profileSearchInput', 'profileStatusFilter', 'banksTableBody', 'banksEmpty',
     'recentScansBody', 'recentScansEmpty', 'vaultHealth', 'heldPaymentsBody', 'scansCards', 'bankDrawer', 'bankDrawerBody',
     'bankDrawerCloseBtn', 'viewAllScansBtn', 'sidebarCollapseBtn', 'filterToggleBtn', 'scanFilterBar',
     'overviewSection', 'banksSection', 'scansSection', 'researchBody', 'researchSection', 'scansError', 'profilesError', 'globalSearchResults', 'banksPager', 'scansPager', 'adminLogNavLink', 'bottomAdminLogLink', 'bottomResearchLink', 'researchNavLink'
    ].forEach(function (id) { els[id] = $(id); });

    /* v78: Settings navigation. From the first-run notice the
       button opens Settings in the pending mode; from inside the
       unlocked dashboard the sidebar/bottom-nav links open it in
       manage mode. While locked (seal exists, no session) the
       links do nothing — the seal cannot be edited without the
       password, by design. Section links return from Settings
       to the main view first. */
    if (els.firstRunSettingsBtn) {
      els.firstRunSettingsBtn.addEventListener('click', function () { showSettings(setupMode); });
    }
    function openSettingsFromNav(ev) {
      ev.preventDefault();
      if (sessionCreds) showSettings('manage');
      else if (!els.settingsView.hidden) { /* already there */ }
      else if (!storedSealed()) showSettings(setupMode);
    }
    if (els.settingsNavLink) els.settingsNavLink.addEventListener('click', openSettingsFromNav);
    if (els.bottomSettingsLink) els.bottomSettingsLink.addEventListener('click', openSettingsFromNav);
    if (els.settingsBackBtn) {
      els.settingsBackBtn.addEventListener('click', function () { showMain(); });
    }
    if (els.adminLogRefreshBtn) {
      els.adminLogRefreshBtn.addEventListener('click', loadAdminLog);
    }
    /* v87: un-revoke buttons inside admin-log device entries. */
    if (els.adminLogBody) {
      els.adminLogBody.addEventListener('click', function (ev) {
        var btn = ev.target.closest ? ev.target.closest('[data-action="device-unrevoke"]') : null;
        if (!btn) return;
        runLogDeviceUnrevoke(btn.getAttribute('data-device-id') || '');
      });
    }
    /* v82: research-delete delegation — arm / confirm / cancel.
       Arm requires a non-empty code; confirm fires the POST only
       for the exact armed code. */
    if (els.researchDeleteBody) {
      els.researchDeleteBody.addEventListener('click', function (ev) {
        var btn = ev.target.closest ? ev.target.closest('[data-action]') : null;
        if (!btn || researchUi.busy) return;
        var action = btn.getAttribute('data-action');
        if (action === 'research-delete-arm') {
          var input = els.researchDeleteBody.querySelector('#researchCodeInput');
          var code = input ? input.value.trim() : '';
          if (!code) {
            researchUi.tone = 'err';
            researchUi.message = 'Enter the research code exactly as shown on the person\'s device first.';
            renderResearchDelete();
            var again = els.researchDeleteBody.querySelector('#researchCodeInput');
            if (again) again.value = '';
            return;
          }
          researchUi.armed = true;
          researchUi.armedCode = code;
          researchUi.message = '';
          renderResearchDelete();
        } else if (action === 'research-delete-cancel') {
          researchUi.armed = false;
          researchUi.message = '';
          renderResearchDelete();
        } else if (action === 'research-delete-confirm') {
          if (!researchUi.armed || !researchUi.armedCode) return;
          runResearchDelete();
        }
      });
    }
    /* v116: the master-reset control's clicks (Settings →
       Development — master reset). Arm and cancel only change
       the control; confirm fires the reset. */
    if (els.masterResetBody) {
      els.masterResetBody.addEventListener('click', function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest('[data-action]') : null;
        if (!btn) return;
        var action = btn.getAttribute('data-action');
        if (action === 'master-reset-arm') {
          masterUi.armed = true;
          masterUi.message = '';
          renderMasterReset();
        } else if (action === 'master-reset-cancel') {
          masterUi.armed = false;
          masterUi.message = '';
          renderMasterReset();
        } else if (action === 'master-reset-confirm') {
          if (!masterUi.armed) return;
          runMasterReset();
        }
      });
    }
    document.querySelectorAll('.side-nav-link:not(#settingsNavLink), .bottom-nav-link:not(#bottomSettingsLink)').forEach(function (link) {
      link.addEventListener('click', function () {
        if (sessionCreds && !els.settingsView.hidden) showMain();
      });
    });

    /* v66 shell wiring: sidebar collapse (memory only), bank
       sorting, the detail drawer, and the mobile filter sheet. */
    if (els.sidebarCollapseBtn) {
      els.sidebarCollapseBtn.addEventListener('click', function () {
        document.body.classList.toggle('sidebar-collapsed');
      });
    }
    if (els.viewAllScansBtn) {
      els.viewAllScansBtn.addEventListener('click', function () {
        if (els.scansSection) els.scansSection.scrollIntoView();
      });
    }
    if (els.filterToggleBtn && els.scanFilterBar) {
      els.filterToggleBtn.addEventListener('click', function () {
        var collapsed = els.scanFilterBar.classList.toggle('filters-collapsed');
        els.filterToggleBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      });
    }
    if (els.profileSearchInput) els.profileSearchInput.addEventListener('input', renderAll);
    if (els.profileStatusFilter) els.profileStatusFilter.addEventListener('change', renderAll);
    document.querySelectorAll('.sort-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var key = btn.getAttribute('data-sort');
        if (state.bankSort.key === key) state.bankSort.dir = state.bankSort.dir * -1;
        else state.bankSort = { key: key, dir: 1 };
        renderAll();
      });
    });
    function openBankDrawer(profile) {
      if (!profile || !els.bankDrawer) return;
      if (drawerUi.biomId !== profile.biomId) {
        drawerUi = { biomId: profile.biomId, armed: false, busy: false, message: '', tone: '' };
      }
      els.bankDrawerBody.innerHTML = Core.renderBankDetailHtml(profile, state.scans) +
        Core.renderPersonControlHtml(profile, state.scans) +
        '<div id="blockActionSlot">' + blockActionHtml(profile) + '</div>' +
        '<div id="deviceActionSlot">' + deviceActionHtml(profile) + '</div>' +
        '<div id="recoveryActionSlot">' + recoveryActionHtml(profile) + '</div>';
      els.bankDrawer.hidden = false;
    }

    /* v118: the drawer's Device recovery card (grant / revoke)
       — its own state and slot, like the Devices card. */
    function recoveryActionHtml(profile) {
      if (drawerRecoveryUi.biomId !== profile.biomId) {
        drawerRecoveryUi = { biomId: profile.biomId, busy: false, message: '', tone: '' };
      }
      return Core.renderRecoveryControlHtml(profile, {
        adminKeyPresent: !!(sessionCreds && sessionCreds.adminKey),
        busy: drawerRecoveryUi.busy,
        message: drawerRecoveryUi.message, tone: drawerRecoveryUi.tone
      });
    }

    function rerenderRecoveryAction(profile) {
      var slot = document.getElementById('recoveryActionSlot');
      if (slot) slot.innerHTML = recoveryActionHtml(profile);
    }

    function runRecoveryAction(profile, action) {
      if (!sessionCreds || !sessionCreds.adminKey || drawerRecoveryUi.busy) return;
      drawerRecoveryUi.busy = true;
      drawerRecoveryUi.message = '';
      rerenderRecoveryAction(profile);
      Core.adminRecovery(sessionCreds.endpoint, sessionCreds.adminKey, profile.biomId, action)
        .then(function (res) {
          drawerRecoveryUi.busy = false;
          drawerRecoveryUi.tone = 'ok';
          if (action === 'grant') {
            profile.recoveryGrant = res && res.recoveryGrant ? res.recoveryGrant : profile.recoveryGrant;
            drawerRecoveryUi.message = 'Recovery granted. For the next 24 hours this account can be re-enrolled on a new device; the grant is consumed the moment a re-enrolment lands.';
          } else {
            profile.recoveryGrant = null;
            drawerRecoveryUi.message = 'Recovery grant revoked. No re-enrolment can use it now.';
          }
          if (res && res.auditWarning) {
            drawerRecoveryUi.tone = 'err';
            drawerRecoveryUi.message += ' Warning: ' + res.auditWarning + ' — this action is not in the admin log.';
          }
          rerenderRecoveryAction(profile);
          loadAdminLog();
        })
        .catch(function (err) {
          drawerRecoveryUi.busy = false;
          drawerRecoveryUi.tone = 'err';
          drawerRecoveryUi.message = adminErrorMessage(err);
          rerenderRecoveryAction(profile);
        });
    }

    /* v118: the Chairman's cancel on a held payment. On
       success the sections reload (the existing refresh
       pattern) so the row re-renders in its new state. */
    function runPaymentCancel(id) {
      if (!sessionCreds || !sessionCreds.adminKey || !id || paymentsUi.busyId) return;
      paymentsUi.busyId = id;
      paymentsUi.message = '';
      renderAll();
      Core.adminPaymentsCancel(sessionCreds.endpoint, sessionCreds.adminKey, id)
        .then(function () {
          paymentsUi.busyId = '';
          paymentsUi.tone = 'ok';
          paymentsUi.message = 'Payment cancelled. The held amount is released back to the customer.';
          refresh();
          loadAdminLog();
        })
        .catch(function (err) {
          paymentsUi.busyId = '';
          paymentsUi.tone = 'err';
          paymentsUi.message = adminErrorMessage(err);
          renderAll();
        });
    }

    /* v87: the drawer's Devices card (owner device revoke /
       restore) — separate state and slot from Block / Unblock. */
    function deviceActionHtml(profile) {
      if (drawerDeviceUi.biomId !== profile.biomId) {
        drawerDeviceUi = { biomId: profile.biomId, armed: '', busy: false, message: '', tone: '' };
      }
      return Core.renderDeviceControlHtml(profile, {
        armed: drawerDeviceUi.armed, busy: drawerDeviceUi.busy,
        message: drawerDeviceUi.message, tone: drawerDeviceUi.tone
      });
    }

    function rerenderDeviceAction(profile) {
      var slot = document.getElementById('deviceActionSlot');
      if (slot) slot.innerHTML = deviceActionHtml(profile);
    }

    function runDeviceAction(profile, revoked) {
      if (!sessionCreds || drawerDeviceUi.busy || !profile.ownerDeviceId) return;
      drawerDeviceUi.busy = true;
      drawerDeviceUi.message = '';
      rerenderDeviceAction(profile);
      Core.deviceSetRevoked(sessionCreds.endpoint, sessionCreds.readKey, profile.ownerDeviceId, revoked)
        .then(function (res) {
          drawerDeviceUi.busy = false;
          drawerDeviceUi.armed = '';
          drawerDeviceUi.tone = 'ok';
          drawerDeviceUi.message = res && res.revoked === true
            ? 'Device revoked. It is refused from its next request; the person is not blocked.'
            : res && res.revoked === false
              ? 'Device restored. It can sign in and sync again from its next request.'
              : 'The API answered without confirming the change — refresh before relying on it.';
          rerenderDeviceAction(profile);
        })
        .catch(function (err) {
          drawerDeviceUi.busy = false;
          drawerDeviceUi.tone = 'err';
          if (err && err.body && err.body.blocked) {
            drawerDeviceUi.message = 'The API refused: this device belongs to a blocked person. Unblock the person first (Access control above) — restoring a device never unblocks anyone.';
          } else if (err && err.status === 404) {
            drawerDeviceUi.message = 'The API has no device with that ID in its registry.';
          } else if (err && err.status === 401) {
            drawerDeviceUi.message = 'The read key was refused by the API. Check the read key in Settings → Connection.';
          } else if (err && err.body && err.body.error) {
            drawerDeviceUi.message = 'The API refused: ' + err.body.error + '.';
          } else {
            drawerDeviceUi.message = 'Could not reach the API. Check your connection and try again.';
          }
          rerenderDeviceAction(profile);
        });
    }

    function blockActionHtml(profile) {
      return Core.renderBlockActionHtml(profile, {
        adminKeyPresent: !!(sessionCreds && sessionCreds.adminKey),
        armed: drawerUi.armed, busy: drawerUi.busy,
        message: drawerUi.message, tone: drawerUi.tone
      }, state.scans);
    }

    function rerenderBlockAction(profile) {
      var slot = document.getElementById('blockActionSlot');
      if (slot) slot.innerHTML = blockActionHtml(profile);
    }

    function adminErrorMessage(err) {
      if (err && err.status === 503) {
        return 'Admin controls are not configured on the server. Set BIOM_ADMIN_KEY in the API project\'s environment variables on Vercel and redeploy — blocking stays off until then (it never fails open).';
      }
      if (err && err.status === 401) {
        return 'The admin key was refused by the API. Check the admin key in Settings → Connection against BIOM_ADMIN_KEY on the server.';
      }
      if (err && err.body && err.body.error) return 'The API refused: ' + err.body.error + '.';
      return 'Could not reach the API. Check your connection and try again.';
    }

    function runAdminAction(profile, action) {
      if (!sessionCreds || !sessionCreds.adminKey || drawerUi.busy) return;
      var reason = '';
      if (action === 'block') {
        var input = els.bankDrawerBody.querySelector('.block-reason-input');
        reason = input ? input.value.trim() : '';
      }
      drawerUi.busy = true;
      drawerUi.message = '';
      rerenderBlockAction(profile);
      var call = action === 'block'
        ? Core.adminBlock(sessionCreds.endpoint, sessionCreds.adminKey, profile.biomId, reason)
        : Core.adminUnblock(sessionCreds.endpoint, sessionCreds.adminKey, profile.biomId);
      call.then(function (res) {
        drawerUi.busy = false;
        drawerUi.armed = false;
        drawerUi.tone = 'ok';
        if (action === 'block') {
          profile.blocked = true;
          profile.blockedTs = Date.now();
          profile.blockedReason = reason || null;
          var revoked = (res && res.revokedDeviceIds) || [];
          drawerUi.message = res && res.already
            ? 'This person was already blocked.'
            : 'Blocked. ' + (revoked.length
              ? 'Devices revoked: ' + revoked.join(', ') + '.'
              : 'No registered device needed revoking.') +
              ' Their sync writes and payments are now refused.';
        } else {
          profile.blocked = false;
          profile.blockedTs = null;
          profile.blockedReason = null;
          drawerUi.message = 'Unblocked. Sync and payments work again — the person\'s devices stay revoked; restore the ones you trust from the Devices card below or the admin log.';
        }
        /* v78 (Seat 2 S4): the action applied but its audit-log
           write failed — say so in the same breath, never let a
           clean success hide an unlogged control action. */
        if (res && res.auditWarning) {
          drawerUi.tone = 'err';
          drawerUi.message += ' Warning: ' + res.auditWarning + ' — this action is not in the admin log.';
        }
        renderAll();
        openBankDrawer(profile);
        refresh();
      }).catch(function (err) {
        drawerUi.busy = false;
        drawerUi.tone = 'err';
        drawerUi.message = adminErrorMessage(err);
        rerenderBlockAction(profile);
      });
    }

    if (els.bankDrawerBody) {
      els.bankDrawerBody.addEventListener('click', function (ev) {
        var btn = ev.target.closest ? ev.target.closest('[data-action]') : null;
        if (!btn) return;
        var action = btn.getAttribute('data-action');
        var profile = null;
        state.profiles.forEach(function (p) { if (String(p.biomId || '') === drawerUi.biomId) profile = p; });
        if (!profile) return;
        if (action === 'open-settings') {
          els.bankDrawer.hidden = true;
          showSettings('manage');
        } else if (action === 'block-arm' || action === 'unblock-arm') {
          drawerUi.armed = true; drawerUi.message = '';
          rerenderBlockAction(profile);
        } else if (action === 'block-cancel') {
          drawerUi.armed = false; drawerUi.message = '';
          rerenderBlockAction(profile);
        } else if (action === 'block-confirm') {
          runAdminAction(profile, 'block');
        } else if (action === 'unblock-confirm') {
          runAdminAction(profile, 'unblock');
        } else if (action === 'device-unrevoke-arm') {
          drawerDeviceUi.armed = 'unrevoke'; drawerDeviceUi.message = '';
          rerenderDeviceAction(profile);
        } else if (action === 'device-revoke-arm') {
          drawerDeviceUi.armed = 'revoke'; drawerDeviceUi.message = '';
          rerenderDeviceAction(profile);
        } else if (action === 'device-cancel') {
          drawerDeviceUi.armed = ''; drawerDeviceUi.message = '';
          rerenderDeviceAction(profile);
        } else if (action === 'device-unrevoke-confirm') {
          runDeviceAction(profile, false);
        } else if (action === 'device-revoke-confirm') {
          runDeviceAction(profile, true);
        } else if (action === 'recovery-grant') {
          runRecoveryAction(profile, 'grant');
        } else if (action === 'recovery-revoke') {
          runRecoveryAction(profile, 'revoke');
        }
      });
    }
    if (els.heldPaymentsBody) {
      els.heldPaymentsBody.addEventListener('click', function (ev) {
        var btn = ev.target.closest ? ev.target.closest('[data-action="payment-cancel"]') : null;
        if (!btn) return;
        runPaymentCancel(btn.getAttribute('data-payment-id'));
      });
    }
    if (els.bankDrawerCloseBtn) {
      els.bankDrawerCloseBtn.addEventListener('click', function () { els.bankDrawer.hidden = true; });
    }
    if (els.banksTableBody) {
      els.banksTableBody.addEventListener('click', function (ev) {
        var row = ev.target.closest ? ev.target.closest('tr[data-biom-id]') : null;
        if (!row) return;
        var id = row.getAttribute('data-biom-id');
        var match = null;
        state.profiles.forEach(function (p) { if (String(p.biomId || '') === id) match = p; });
        openBankDrawer(match);
      });
    }
    els.profilesGrid.addEventListener('click', function (ev) {
      var card = ev.target.closest ? ev.target.closest('.profile-card') : null;
      if (!card) return;
      var idx = Array.prototype.indexOf.call(els.profilesGrid.children, card);
      if (idx >= 0 && state.displayedProfiles[idx]) openBankDrawer(state.displayedProfiles[idx]);
    });

    els.setupForm.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var password = els.passwordInput.value;
      var confirm = els.passwordConfirmInput.value;
      var manage = setupMode === 'manage';
      if (!password) {
        els.setupError.textContent = manage
          ? 'Enter your dashboard password — saving re-seals the credentials under it.'
          : 'Set the dashboard password — it seals the read key on this browser.';
        els.setupError.hidden = false;
        return;
      }
      /* v64 (Seat 2 M-6): a minimum length at SETUP and MIGRATION
         only — the seal previously accepted any non-empty string,
         including a one-character password over the read key. The
         unlock path is deliberately NOT length-checked: an existing
         seal must always open with the password it was made with.
         v78: manage mode re-enters the EXISTING password (proven
         by opening the seal), so the floor does not apply there
         either — the password is not being chosen, only proven. */
      if (!manage && password.length < 8) {
        els.setupError.textContent = 'Use at least 8 characters for the dashboard password — it is the only thing protecting the sealed read key on this browser.';
        els.setupError.hidden = false;
        return;
      }
      if (!manage && password !== confirm) {
        els.setupError.textContent = 'The two passwords do not match. Type the same password in both boxes.';
        els.setupError.hidden = false;
        return;
      }
      els.connectBtn.disabled = true;
      els.setupError.hidden = true;

      var finishSetup = function (creds) {
        return Core.sealCredentials(password, creds).then(function (sealed) {
          saveSealed(sealed);
          /* the plaintext legacy entries (if any) die the
             moment the seal exists */
          try {
            window.localStorage.removeItem(LS_ENDPOINT);
            window.localStorage.removeItem(LS_READ_KEY);
          } catch (e) { /* storage unavailable */ }
          sessionCreds = creds;
          els.passwordInput.value = '';
          els.passwordConfirmInput.value = '';
          els.adminKeyInput.value = '';
          showMain();
        });
      };

      if (manage) {
        /* v78 manage: prove the password by opening the current
           seal with it, then re-seal the edited credentials under
           the same password. Blank key fields keep the saved
           values; the remove checkbox clears the admin key. A
           REPLACED read key is verified against the API before
           anything is sealed, so a typo cannot lock the
           dashboard out of its own data. */
        var sealedNow = storedSealed();
        if (!sealedNow || !sessionCreds) { showFirstRun('fresh'); els.connectBtn.disabled = false; return; }
        Core.unsealCredentials(password, sealedNow)
          .then(function (current) {
            var newReadKey = els.readKeyInput.value.trim();
            var creds = {
              endpoint: current.endpoint,
              readKey: newReadKey || current.readKey,
              adminKey: els.adminKeyRemoveInput.checked ? '' : (els.adminKeyInput.value.trim() || current.adminKey || '')
            };
            var verify = newReadKey
              ? Core.loadAll(creds.endpoint, creds.readKey)
              : Promise.resolve(null);
            /* v78 (Seat 1 note): a REPLACED admin key is verified
               against the admin log before it is sealed — a typo
               must surface here, not weeks later at a block. */
            var newAdminKey = els.adminKeyInput.value.trim();
            if (newAdminKey) {
              verify = verify.then(function () {
                return Core.adminLog(creds.endpoint, newAdminKey).catch(function (e) {
                  var ae = new Error('admin key verification failed');
                  ae.adminErr = e;
                  throw ae;
                });
              });
            }
            return verify.then(function () { return finishSetup(creds); });
          })
          .then(function () { refresh(); })
          .catch(function (err) {
            if (err && err.adminErr) {
              els.setupError.textContent = err.adminErr.status === 503
                ? 'Admin controls are not configured on the server (BIOM_ADMIN_KEY is not set), so the new admin key could not be verified. Nothing was changed.'
                : 'The new admin key was refused by the API. Nothing was changed — check the key against BIOM_ADMIN_KEY on the server.';
            } else if (err && err.status === 401) {
              els.setupError.textContent = 'The new read key was refused by the API (unauthorised). Nothing was changed.';
            } else if (err && err.status) {
              els.setupError.textContent = 'The API answered with an error (HTTP ' + err.status + ') while checking the new read key. Nothing was changed.';
            } else if (err && err.message && err.message.indexOf('Seal') !== -1) {
              els.setupError.textContent = 'Could not seal the credentials in this browser. Nothing was changed.';
            } else {
              /* unseal failure = the password did not open the seal */
              els.setupError.textContent = 'That password did not unlock the sealed credentials. Nothing was changed.';
            }
            els.setupError.hidden = false;
          })
          .then(function () { els.connectBtn.disabled = false; });
        return;
      }

      if (setupMode === 'migrate') {
        var legacy = legacyCreds();
        if (!legacy) { showSettings('fresh'); els.connectBtn.disabled = false; return; }
        finishSetup({ endpoint: legacy.endpoint, readKey: legacy.readKey, adminKey: els.adminKeyInput.value.trim() })
          .then(function () { refresh(); })
          .catch(function () {
            els.setupError.textContent = 'Could not seal the key in this browser. Try again.';
            els.setupError.hidden = false;
          })
          .then(function () { els.connectBtn.disabled = false; });
        return;
      }

      var endpoint = els.endpointInput.value.trim() || DEFAULT_ENDPOINT;
      var readKey = els.readKeyInput.value.trim();
      if (!readKey) { els.connectBtn.disabled = false; return; }
      var freshAdminKey = els.adminKeyInput.value.trim();
      Core.loadAll(endpoint, readKey)
        .then(function (data) {
          state.scans = data.scans;
          state.profiles = data.profiles;
          /* v78 (Seat 1 note): an admin key entered at setup is
             verified against the admin log before it is sealed. */
          var verifyAdmin = freshAdminKey
            ? Core.adminLog(endpoint, freshAdminKey).catch(function (e) {
              var ae = new Error('admin key verification failed');
              ae.adminErr = e;
              throw ae;
            })
            : Promise.resolve(null);
          return verifyAdmin.then(function () {
            return finishSetup({ endpoint: endpoint, readKey: readKey, adminKey: freshAdminKey });
          });
        })
        /* v82 fix: a fresh connect now refreshes like manage and
           migrate do — previously it only re-rendered the setup-time
           data, so the Research frames card (loaded inside refresh)
           stayed missing until a manual Refresh. */
        .then(function () { refresh(); })
        .catch(function (err) {
          if (err && err.adminErr) {
            els.setupError.textContent = err.adminErr.status === 503
              ? 'Admin controls are not configured on the server (BIOM_ADMIN_KEY is not set), so the admin key could not be verified. Nothing was saved — leave the admin key blank to connect without blocking, or set BIOM_ADMIN_KEY first.'
              : 'The admin key was refused by the API. Nothing was saved — check it against BIOM_ADMIN_KEY on the server, or leave it blank to connect without blocking.';
          } else if (err && err.status === 401) {
            els.setupError.textContent = 'The read key was refused by the API (unauthorised). ' +
              'Check that you entered the READ_KEY set on the server, then try again.';
          } else if (err && err.status) {
            els.setupError.textContent = 'The API answered with an error (HTTP ' + err.status + '). Check the endpoint and try again.';
          } else if (err && err.message && err.message.indexOf('Seal') !== -1) {
            els.setupError.textContent = 'Could not seal the key in this browser. Try again.';
          } else {
            els.setupError.textContent = 'Could not reach the API at ' + endpoint + '. Check the address and your connection, then try again.';
          }
          els.setupError.hidden = false;
        })
        .then(function () { els.connectBtn.disabled = false; });
    });

    els.lockForm.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var sealed = storedSealed();
      if (!sealed) { showFirstRun('fresh'); return; }
      els.unlockBtn.disabled = true;
      els.lockError.hidden = true;
      Core.unsealCredentials(els.lockPasswordInput.value, sealed)
        .then(function (creds) {
          sessionCreds = creds;
          showMain();
          refresh();
        })
        .catch(function () {
          /* a wrong password fails the seal's integrity check —
             the dashboard stays locked and nothing was fetched */
          els.lockError.textContent = 'That password did not unlock this dashboard. Check it and try again.';
          els.lockError.hidden = false;
        })
        .then(function () { els.unlockBtn.disabled = false; });
    });

    var resetArmed = false;
    els.lockResetBtn.addEventListener('click', function () {
      if (!resetArmed) {
        resetArmed = true;
        els.lockResetBtn.textContent = 'Tap again to forget the sealed key on this browser';
        window.setTimeout(function () {
          resetArmed = false;
          els.lockResetBtn.textContent = 'Forget the sealed key on this browser';
        }, 4000);
        return;
      }
      resetArmed = false;
      els.lockResetBtn.textContent = 'Forget the sealed key on this browser';
      sessionCreds = null;
      clearStored();
      showFirstRun('fresh');
    });

    els.refreshBtn.addEventListener('click', function () { refresh(false); });
    els.disconnectBtn.addEventListener('click', disconnect);
    els.lockBtn.addEventListener('click', lock);
    els.reenterBtn.addEventListener('click', disconnect);
    els.autoRefreshToggle.addEventListener('change', function () {
      /* v83: the choice PERSISTS (its own storage key) across
         lock/unlock and visits; default is ON. */
      Core.writeAutoRefreshPref(window.localStorage, els.autoRefreshToggle.checked);
      if (els.autoRefreshToggle.checked) { startAutoRefresh(); refresh(); }
      else { stopAutoRefresh(); stampFreshness(); }
    });
    /* v83: per-section retry + research retry (delegated). */
    if (els.mainView) {
      els.mainView.addEventListener('click', function (ev) {
        var t = ev.target.closest ? ev.target.closest('[data-retry-section],[data-action="research-retry"]') : null;
        if (!t) return;
        var sec = t.getAttribute('data-retry-section');
        if (sec) refreshSection(sec);
        else loadResearch();
      });
      els.mainView.addEventListener('click', function (ev) {
        var hit = ev.target.closest ? ev.target.closest('.global-hit') : null;
        if (!hit) return;
        var id = hit.getAttribute('data-biom-id');
        var match = null;
        state.profiles.forEach(function (p) { if (String(p.biomId || '') === id) match = p; });
        openBankDrawer(match);
      });
    }
    if (els.mainView) {
      els.mainView.addEventListener('click', function (ev) {
        var bp = ev.target.closest ? ev.target.closest('[data-bank-page]') : null;
        if (bp && !bp.disabled) { state.bankPage += bp.getAttribute('data-bank-page') === 'next' ? 1 : -1; renderAll(); return; }
        var sp = ev.target.closest ? ev.target.closest('[data-scan-page]') : null;
        if (sp && !sp.disabled) { state.scanPage += sp.getAttribute('data-scan-page') === 'next' ? 1 : -1; renderAll(); }
      });
    }
    /* v83: Admin Log nav (sidebar + bottom nav) opens Settings
       in manage mode, scrolled to the Admin activity card. */
    function openAdminLogFromNav(ev) {
      ev.preventDefault();
      if (!sessionCreds) return;
      showSettings('manage');
      if (els.adminActivityCard) els.adminActivityCard.scrollIntoView();
    }
    if (els.adminLogNavLink) els.adminLogNavLink.addEventListener('click', openAdminLogFromNav);
    if (els.bottomAdminLogLink) els.bottomAdminLogLink.addEventListener('click', openAdminLogFromNav);
    ['kindFilter', 'resultFilter'].forEach(function (id) {
      els[id].addEventListener('change', renderAll);
    });
    els.searchInput.addEventListener('input', renderAll);

    /* v63 entry rule, v78 shape: a sealed browser goes to the
       LOCK screen (password only) and fetches nothing until the
       password unlocks it; a browser with no seal gets the quiet
       first-run notice — fresh, or the migration variant when a
       pre-v63 plaintext key is still held. The setup form itself
       lives only in Settings and never fronts the dashboard. */
    if (storedSealed()) {
      showLock(null);
    } else if (legacyCreds()) {
      showFirstRun('migrate');
    } else {
      showFirstRun('fresh');
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
