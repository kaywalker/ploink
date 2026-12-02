'use strict';

// Connection panel: shows in plain words how this phone is connected to the others
// (role, room, the WebRTC attempts and which paths both sides offered) plus the raw
// connection log, so pairing problems can be understood on a phone without a console.
// Data comes from PloinkNet.info() / PloinkNet.onInfo() (shared/net.js).
// Usage: PloinkNetPanel.open(); PloinkNetPanel.onStatus(fn) for a short status text.

(function (root) {
  const Net = () => root.PloinkNet;
  let sheet = null;
  let unsubscribe = null;
  let ticker = null;

  const esc = (text) => String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  /** "vor 12 s" / "vor 3 min". */
  function ago(ms) {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    return s < 90 ? `vor ${s} s` : `vor ${Math.round(s / 60)} min`;
  }

  /** "iOS 17.4 · Safari" from the user agent (the iOS version matters for WebRTC). */
  function deviceText() {
    const ua = navigator.userAgent;
    const ios = /OS (\d+)_(\d+)(?:_\d+)? like Mac OS X/.exec(ua);
    const android = /Android (\d+(?:\.\d+)?)/.exec(ua);
    const os = ios ? `iOS ${ios[1]}.${ios[2]}` : android ? `Android ${android[1]}` : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : 'unbekannt';
    const browser = /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox\//.test(ua) ? 'Firefox' : /EdgiOS|Edg\//.test(ua) ? 'Edge' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
    return `${os} · ${browser}`;
  }

  /** Plain name of one offered path (ICE candidate). */
  function pathName(c) {
    let name;
    if (c.type === 'host') name = c.kind === 'mdns' ? 'WLAN (.local-Name)' : c.kind === 'lan6' ? 'WLAN (IPv6)' : 'WLAN';
    else if (c.type === 'srflx') name = c.kind === 'v6' ? 'IPv6 (öffentlich)' : 'Router-Adresse (IPv4)';
    else if (c.type === 'prflx') name = 'beim Prüfen entdeckt';
    else if (c.type === 'relay') name = 'Relay (TURN)';
    else name = c.type || '?';
    return c.protocol === 'tcp' ? `${name} · TCP` : name;
  }

  /** Chips for the offered paths, deduplicated by their plain name. */
  function pathChips(groups) {
    if (!groups) return '<span class="net-muted">noch nichts gemessen</span>';
    if (!groups.length) return '<span class="net-chip bad">keine</span>';
    const counts = new Map();
    for (const g of groups) counts.set(pathName(g), (counts.get(pathName(g)) || 0) + g.count);
    return [...counts].map(([name, n]) => `<span class="net-chip">${esc(name)}${n > 1 ? ` ×${n}` : ''}</span>`).join(' ');
  }

  const hasType = (groups, type) => !!groups && groups.some((g) => g.type === type);

  /** How the data travels on an open connection. */
  function usedText(used) {
    if (!used) return null;
    const types = [used.local.type, used.remote.type];
    if (types.includes('relay')) return 'über ein Relay (TURN)';
    if (types.includes('srflx')) return 'über die öffentliche Adresse des Routers';
    return 'direkt im WLAN';
  }

  /** Why an attempt failed, as far as the offered paths tell. */
  function diagnosis(a) {
    if (!a.remote || !a.remote.length) {
      return 'Vom anderen Handy ist kein einziger Weg angekommen. Häufige Ursache: ein VPN oder Werbeblocker auf einem der Handys.';
    }
    const remoteLan = hasType(a.remote, 'host') || hasType(a.remote, 'prflx');
    const localLan = hasType(a.local, 'host');
    if (!remoteLan || !localLan) {
      const who = !remoteLan ? 'Das andere Handy' : 'Dieses Handy';
      return `${who} bietet keinen WLAN-Weg an. Dann bleibt nur der Weg über die öffentliche Adresse des Routers, und den lassen viele Router im eigenen Netz nicht zu. Abhilfe: iOS aktualisieren bzw. in Safari das Feature-Flag „WebRTC mDNS ICE candidates“ einschalten – oder ein TURN-Relay.`;
    }
    return 'Beide Handys bieten einen WLAN-Weg an, erreichen sich aber nicht. Häufige Ursachen: unterschiedliche WLANs (Gästenetz), Mesh/Repeater, die die Handys trennen, oder ein WLAN mit Geräte-Isolation.';
  }

  function attemptStatus(a) {
    if (!a.endedAt) {
      if (a.open) return ['ok', '✅ verbunden'];
      return ['wait', a.ice === 'checking' ? '⏳ prüft Wege …' : '⏳ startet …'];
    }
    if (a.outcome === 'failed') return ['bad', '❌ gescheitert: kein gemeinsamer Weg'];
    if (a.outcome === 'timeout') return ['bad', '⌛ abgebrochen: keine Antwort'];
    return ['muted', '⏹ beendet (war verbunden)'];
  }

  function renderAttempt(a) {
    const [cls, status] = attemptStatus(a);
    const other = a.side === 'host' ? 'Mitspieler' : 'Gastgeber';
    const used = a.open && !a.endedAt ? usedText(a.used) : null;
    const failed = a.endedAt && !a.open;
    const slow = !a.endedAt && !a.open && Date.now() - a.startedAt > 5000;
    return `
      <li class="net-attempt ${cls}">
        <div class="net-attempt-head"><strong>${status}</strong><span class="net-muted">#${a.id} · ${esc(other)} · ${ago(a.startedAt)}</span></div>
        ${used ? `<p class="net-line">Weg: <strong>${esc(used)}</strong></p>` : ''}
        <p class="net-line"><span class="net-label">Dieses Handy bietet:</span> ${pathChips(a.local)}</p>
        <p class="net-line"><span class="net-label">${esc(other)} bietet:</span> ${pathChips(a.remote)}</p>
        ${failed || slow ? `<p class="net-hint">💡 ${esc(diagnosis(a))}</p>` : ''}
        ${a.error && a.error !== 'negotiation-failed' ? `<p class="net-line net-muted">Fehler: ${esc(a.error)}</p>` : ''}
      </li>`;
  }

  /** [css class, headline, detail] for the top of the panel. */
  function summary(info) {
    const room = info.code ? `Raum ${info.code}` : 'diesem Raum';
    if (!info.transport) return ['wait', '⏳ Verbindung wird aufgebaut …', ''];
    if (info.state === 3) return ['bad', '❌ Getrennt', 'Das Spiel verbindet sich gleich neu.'];
    if (info.transport === 'server') {
      return info.state === 1
        ? ['ok', `✅ Verbunden mit dem Ploink-Server (${location.host})`,
          'Diese Seite kommt von einem eigenen Ploink-Server (z. B. lokal in Docker), deshalb läuft das Spiel über ihn statt direkt zwischen den Handys. Auf GitHub Pages gibt es keinen Server, dort verbinden sich die Handys direkt. Zum Testen der direkten Verbindung ?net=p2p an die Adresse hängen.']
        : ['wait', '⏳ Verbinde mit dem Ploink-Server …', ''];
    }
    if (info.role === 'host') {
      const guests = info.attempts.filter((a) => a.side === 'host' && a.open && !a.endedAt).length;
      const findable = info.broker === 'ok'
        ? 'Neue Mitspieler können dich finden.'
        : '⚠️ Keine Verbindung zum Vermittlungsserver – neue Mitspieler finden dich gerade nicht.';
      return [info.broker === 'ok' ? 'ok' : 'warn', `🏠 Gastgeber von ${room}`,
        `${guests === 1 ? '1 Mitspieler' : `${guests} Mitspieler`} direkt verbunden. ${findable}`];
    }
    if (info.role === 'guest') {
      const current = info.attempts.find((a) => a.side === 'guest');
      if (info.state === 1) {
        const used = current && usedText(current.used);
        return ['ok', `✅ Verbunden mit dem Gastgeber von ${room}`, used ? `Weg: ${used}.` : ''];
      }
      return ['wait', `⏳ Verbinde mit dem Gastgeber von ${room} …`, ''];
    }
    return ['wait', '⏳ Suche den Raum …', ''];
  }

  const ROLE = { host: 'Gastgeber', guest: 'Gast', server: 'über Server' };
  const BROKER = { ok: 'verbunden', lost: 'getrennt', connecting: 'verbindet …', gone: 'beendet' };

  function render() {
    if (!sheet || !Net()) return;
    const info = Net().info();
    const [cls, head, detail] = summary(info);
    const facts = [
      ['Übertragung', info.transport === 'server' ? `Ploink-Server ${location.host} (WebSocket)` : info.transport === 'peerjs' ? 'direkt zwischen den Handys (WebRTC)' : '–'],
      ['Rolle', ROLE[info.role] || '–'],
      ['Raum-ID', info.transport === 'peerjs' ? info.peerId : info.mode ? `${info.mode}-${info.code}` : '–'],
      ...(info.transport === 'peerjs' ? [['Vermittlung', BROKER[info.broker] || '–']] : []),
      ['Gerät', deviceText()],
    ];
    const attempts = info.attempts;
    sheet.querySelector('.net-body').innerHTML = `
      <div class="net-summary ${cls}"><strong>${esc(head)}</strong>${detail ? `<span>${esc(detail)}</span>` : ''}</div>
      <table class="net-facts">${facts.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')}</table>
      ${info.transport === 'server' ? '' : `
        <h3 class="net-h">Verbindungsversuche</h3>
        ${attempts.length
          ? `<ul class="net-attempts">${attempts.map(renderAttempt).join('')}</ul>`
          : `<p class="net-line net-muted">${info.role === 'host' ? 'Noch hat sich niemand verbunden.' : 'Noch kein Versuch.'}</p>`}`}
      <details class="net-details">
        <summary>Wie funktioniert das?</summary>
        <p>Das erste Handy in einem Raum wird <strong>Gastgeber</strong>, das Spiel läuft dann auf ihm. Alle anderen finden es über einen Vermittlungsserver (PeerJS) und bauen danach eine direkte Verbindung auf.</p>
        <p>Dafür bietet jedes Handy Wege an: <strong>WLAN</strong> (im selben Netz direkt), die <strong>öffentliche Adresse</strong> des Routers und – falls eingerichtet – ein <strong>Relay</strong>, das die Daten weiterreicht. Der erste Weg, der auf beiden Seiten klappt, wird genommen.</p>
      </details>
      <details class="net-details">
        <summary>Protokoll (${info.log.length} Zeilen)</summary>
        <pre class="net-log">${esc(info.log.join('\n')) || '–'}</pre>
      </details>`;
  }

  /** Plain text of everything in the panel, for pasting into a chat. */
  function reportText() {
    const info = Net().info();
    const lines = [
      `Ploink Verbindung · ${new Date().toLocaleString('de-DE')}`,
      `Seite: ${location.pathname}${location.search}${location.hash}`,
      `Gerät: ${deviceText()} · ${navigator.userAgent}`,
      `Übertragung: ${info.transport || '-'} · Rolle: ${info.role || '-'} · Status: ${info.state} · Raum: ${info.peerId || '-'} · Vermittlung: ${info.broker || '-'}`,
      ...info.attempts.map((a) => {
        const list = (g) => (g ? g.map((c) => `${c.type}/${c.kind}/${c.protocol}${c.count > 1 ? ` x${c.count}` : ''}`).join(', ') || 'keine' : '-');
        return `Versuch #${a.id} (${a.side}) ice=${a.ice} open=${a.open} outcome=${a.outcome || '-'} error=${a.error || '-'} local=[${list(a.local)}] remote=[${list(a.remote)}]`
          + (a.used ? ` used=${a.used.local.type}->${a.used.remote.type}` : '');
      }),
      '--- Protokoll (neueste zuerst)',
      ...info.log,
    ];
    return lines.join('\n');
  }

  async function copyReport(btn) {
    const text = reportText();
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      // Older Safari: copy through a selected text area.
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      area.remove();
    }
    btn.textContent = ok ? '✓ Kopiert' : 'Kopieren ging nicht';
    setTimeout(() => { btn.textContent = '📋 Bericht kopieren'; }, 1800);
  }

  function build() {
    sheet = document.createElement('div');
    sheet.className = 'net-sheet';
    sheet.hidden = true;
    sheet.innerHTML = `
      <div class="net-card" role="dialog" aria-modal="true" aria-labelledby="net-title">
        <h2 id="net-title" class="net-title">🔌 Verbindung</h2>
        <div class="net-body"></div>
        <div class="net-actions">
          <button type="button" class="btn btn-ghost" data-net="copy">📋 Bericht kopieren</button>
          <button type="button" class="btn btn-ghost" data-net="reload">🔄 Neu verbinden</button>
          <button type="button" class="btn" data-net="close">Schließen</button>
        </div>
      </div>`;
    sheet.addEventListener('click', (e) => {
      if (e.target === sheet) close();
      const action = e.target.closest('[data-net]');
      if (!action) return;
      if (action.dataset.net === 'close') close();
      else if (action.dataset.net === 'reload') location.reload();
      else if (action.dataset.net === 'copy') copyReport(action);
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && sheet && !sheet.hidden) close(); });
    document.body.append(sheet);
  }

  function open() {
    if (!sheet) build();
    sheet.hidden = false;
    // Keep open <details> sections open across re-renders.
    const body = sheet.querySelector('.net-body');
    const keepOpen = () => {
      const openOnes = [...body.querySelectorAll('details')].map((d) => d.open);
      render();
      body.querySelectorAll('details').forEach((d, i) => { d.open = !!openOnes[i]; });
    };
    render();
    if (Net() && !unsubscribe) unsubscribe = Net().onInfo(keepOpen);
    clearInterval(ticker);
    ticker = setInterval(keepOpen, 1000); // "vor x s" keeps counting
  }

  function close() {
    if (!sheet) return;
    sheet.hidden = true;
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    clearInterval(ticker);
  }

  /** Short status for a menu row: [text, 'ok' | 'warn' | 'bad']. */
  function status() {
    const info = Net() ? Net().info() : null;
    if (!info || !info.transport || info.state === 0) return ['verbindet …', 'warn'];
    if (info.state === 3) return ['getrennt', 'bad'];
    if (info.role === 'host') return info.broker === 'ok' ? ['Gastgeber', 'ok'] : ['Gastgeber ⚠️', 'warn'];
    return [ROLE[info.role] || 'verbunden', 'ok'];
  }

  /** Call fn(text, level) now and whenever the status changes. */
  function onStatus(fn) {
    const update = () => fn(...status());
    update();
    if (Net()) Net().onInfo(update);
  }

  root.PloinkNetPanel = { open, close, onStatus, reportText };
})(typeof self !== 'undefined' ? self : this);
