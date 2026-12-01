import { readFileSync } from "node:fs";
import vm from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";

const CONSENT_KEY = "nmc_analytics_consent_v2";
const CONSENT_NOTICE_VERSION = "NMC-ANALYTICS-NOTICE-2026-11-30.1";
const TRANSACTION_ID = "evt-123e4567-e89b-42d3-a456-426614174000";
const REGISTRATION_ID = `NMC-${"A".repeat(32)}`;

function storedConsent(choice, decidedAt = "2026-11-30T12:00:00.000Z", noticeVersion = CONSENT_NOTICE_VERSION) {
  return JSON.stringify({ choice, noticeVersion, decidedAt });
}

function createBroadcastHub() {
  const channels = [];
  return {
    connect(name) {
      const channel = {
        name,
        handlers: {},
        addEventListener(event, callback) {
          this.handlers[event] = callback;
        },
        postMessage(data) {
          channels
            .filter((other) => other !== this && other.name === name)
            .forEach((other) => other.handlers.message?.({ data }));
        },
      };
      channels.push(channel);
      return channel;
    },
  };
}

function createAnalytics(config, options = {}) {
  const appendedScripts = [];
  const scriptsInDom = [];
  const listeners = {};
  const windowListeners = {};
  const sessionStored = new Map(options.stored || []);
  const localStored = options.localStoredMap || new Map(options.localStored || []);
  const logged = { errors: [], warnings: [], info: [] };
  const mockConsole = {
    error: (...args) => logged.errors.push(args),
    warn: (...args) => logged.warnings.push(args),
    info: (...args) => logged.info.push(args),
  };
  const choiceButtons = ["accepted", "rejected"].map((choice) => ({
    choice,
    hidden: false,
    handlers: {},
    focusCalls: [],
    addEventListener(name, callback) {
      this.handlers[name] = callback;
    },
    getAttribute(name) {
      return name === "data-analytics-choice" ? this.choice : null;
    },
    focus(options) {
      this.focusCalls.push(Boolean(options && options.preventScroll));
    },
    blur() {},
  }));
  const status = { textContent: "" };
  const panel = {
    hidden: true,
    getAttribute(name) {
      if (name !== "data-analytics-notice-version") return null;
      return options.noticeVersion === undefined
        ? CONSENT_NOTICE_VERSION
        : options.noticeVersion;
    },
    querySelector: (selector) => {
      if (selector === "[data-analytics-status]") return status;
      if (selector === "[data-analytics-choice]") return choiceButtons[0];
      return null;
    },
    querySelectorAll: (selector) =>
      selector === "[data-analytics-choice]" ? choiceButtons : [],
  };
  const manageButton = {
    hidden: true,
    handlers: {},
    focusCalls: [],
    focus(options) {
      this.focusCalls.push(Boolean(options && options.preventScroll));
    },
    addEventListener(name, callback) {
      this.handlers[name] = callback;
    },
  };
  const sandbox = {
    console: mockConsole,
    URL,
    URLSearchParams,
    Set,
    Date,
    encodeURIComponent,
    navigator: {
      doNotTrack: options.doNotTrack || "0",
      msDoNotTrack: options.msDoNotTrack || "0",
    },
    location: {
      href: "https://nmcabogada.com/",
      origin: "https://nmcabogada.com",
      pathname: options.pathname || "/",
      search: options.search || "",
      hash: options.hash || "",
    },
    localStorage: {
      getItem: (key) => {
        if (options.failLocalStorageRead) throw new Error("storage unavailable");
        return localStored.get(key) || null;
      },
      setItem: (key, value) => {
        if (options.failLocalStorageWrite) throw new Error("storage unavailable");
        localStored.set(key, value);
      },
      removeItem: (key) => {
        if (options.failLocalStorageRemove) throw new Error("storage unavailable");
        localStored.delete(key);
      },
    },
    sessionStorage: {
      getItem: (key) => sessionStored.get(key) || null,
      setItem: (key, value) => sessionStored.set(key, value),
      removeItem: (key) => sessionStored.delete(key),
    },
    document: {
      head: {
        appendChild: (element) => {
          appendedScripts.push(element);
          scriptsInDom.push(element);
          element.parentNode = {
            removeChild(script) {
              const index = scriptsInDom.indexOf(script);
              if (index >= 0) scriptsInDom.splice(index, 1);
              script.parentNode = null;
            },
          };
        },
      },
      createElement: (tag) => ({
        tag,
        handlers: {},
        addEventListener(name, callback) {
          this.handlers[name] = callback;
        },
      }),
      querySelector: (selector) => {
        if (selector === "[data-analytics-consent]") return panel;
        if (selector === "[data-analytics-manage]") return manageButton;
        if (selector.startsWith("script[src^=")) {
          return scriptsInDom.find((script) =>
            script.src?.startsWith("https://www.googletagmanager.com/gtag/js"),
          ) || null;
        }
        return null;
      },
      addEventListener: (name, callback) => {
        listeners[name] = callback;
      },
    },
    addEventListener: (name, callback) => {
      windowListeners[name] = callback;
    },
    NMC_CONFIG: {
      analytics: config,
      attribution: { enabled: options.attributionEnabled === true },
    },
  };
  if (options.broadcastHub) {
    sandbox.BroadcastChannel = function BroadcastChannel(name) {
      return options.broadcastHub.connect(name);
    };
  }
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync("js/analytics.js", "utf8"), sandbox);
  return {
    sandbox,
    appendedScripts,
    scriptsInDom,
    listeners,
    windowListeners,
    sessionStored,
    localStored,
    panel,
    manageButton,
    choiceButtons,
    status,
    logged,
  };
}

function fireTag(analytics, scriptIndex = 0, event = "load") {
  const script = analytics.appendedScripts[scriptIndex];
  assert.ok(script, `script ${scriptIndex} exists`);
  assert.equal(typeof script.handlers[event], "function");
  script.handlers[event]({ type: event });
}

function clickEvent({ trusted = true, href = "https://wa.me/573000000000" } = {}) {
  const link = {
    href,
    getAttribute: () => null,
  };
  return {
    isTrusted: trusted,
    target: { closest: (selector) => (selector === "a[href]" ? link : null) },
  };
}

function calls(sandbox) {
  return Array.from(sandbox.dataLayer || [], (call) => Array.from(call));
}

function eventNames(sandbox) {
  return calls(sandbox)
    .filter((call) => call[0] === "event" && call[1] !== "page_view")
    .map((call) => call[1]);
}

function pageViewEvents(sandbox) {
  return calls(sandbox).filter(
    (call) => call[0] === "event" && call[1] === "page_view",
  );
}

function productionAnalytics(overrides = {}) {
  return {
    available: true,
    ga4MeasurementId: "G-ABCD123456",
    adsConversionSendTo: "",
    debug: false,
    ...overrides,
  };
}

test("sin consentimiento GA4 no carga ni encola eventos; rechazar lo mantiene desactivado", () => {
  const { sandbox, appendedScripts, listeners, localStored, choiceButtons } = createAnalytics(
    productionAnalytics(),
  );
  const success = { ok: true, id: REGISTRATION_ID };

  assert.equal(sandbox.NMCAnalytics.getConsent(), null);
  assert.equal(sandbox.NMCAnalytics.isEnabled(), false);
  assert.equal(sandbox.dataLayer, undefined);
  assert.equal(appendedScripts.length, 0);
  assert.deepEqual(pageViewEvents(sandbox), []);
  listeners.click(clickEvent());
  assert.equal(
    sandbox.NMCAnalytics.trackRegistrationConfirmed(TRANSACTION_ID, success),
    false,
  );
  assert.equal(sandbox.dataLayer, undefined);

  choiceButtons.find((button) => button.choice === "rejected").handlers.click();
  assert.equal(JSON.parse(localStored.get(CONSENT_KEY)).choice, "rejected");
  assert.equal(sandbox.NMCAnalytics.isEnabled(), false);
  listeners.click(clickEvent());
  assert.equal(appendedScripts.length, 0);
  assert.equal(sandbox.dataLayer, undefined);
});

test("la señal DNT mantiene GA4 desactivado aun después de aceptar", () => {
  const { sandbox, appendedScripts, localStored } = createAnalytics(productionAnalytics(), {
    doNotTrack: "1",
  });

  assert.equal(sandbox.NMCAnalytics.setConsent("accepted"), true);
  assert.equal(JSON.parse(localStored.get(CONSENT_KEY)).choice, "accepted");
  assert.equal(appendedScripts.length, 0);
  assert.equal(sandbox.dataLayer, undefined);
  assert.equal(sandbox.NMCAnalytics.isEnabled(), false);
  assert.equal(sandbox.NMCAnalytics.init(), false);
  assert.equal(
    sandbox.NMCAnalytics.trackRegistrationConfirmed(TRANSACTION_ID, {
      ok: true,
      id: REGISTRATION_ID,
    }),
    false,
  );
  assert.equal(pageViewEvents(sandbox).length, 0);
});

test("aceptar carga una sola etiqueta con ubicación saneada y permite revocar o volver a aceptar", () => {
  const { sandbox, appendedScripts, localStored, panel, manageButton, choiceButtons } =
    createAnalytics(productionAnalytics(), {
      search: "?email=qa%40example.test&token=private-value",
    });

  assert.equal(panel.hidden, false);
  assert.equal(manageButton.hidden, false);
  choiceButtons.find((button) => button.choice === "accepted").handlers.click();
  const savedConsent = JSON.parse(localStored.get(CONSENT_KEY));
  assert.equal(savedConsent.choice, "accepted");
  assert.equal(savedConsent.noticeVersion, CONSENT_NOTICE_VERSION);
  assert.match(savedConsent.decidedAt, /^\d{4}-\d\d-\d\dT.*Z$/);
  assert.equal(sandbox.NMCAnalytics.isEnabled(), false);
  assert.equal(appendedScripts.length, 1);
  assert.equal(sandbox.NMCAnalytics.init(), false);
  assert.equal(appendedScripts.length, 1);
  assert.equal(appendedScripts[0].src, "https://www.googletagmanager.com/gtag/js?id=G-ABCD123456");
  assert.equal(appendedScripts[0].referrerPolicy, "origin");
  fireTag({ appendedScripts });
  assert.equal(sandbox.NMCAnalytics.isEnabled(), true);
  assert.equal(pageViewEvents(sandbox).length, 1);
  assert.equal(panel.hidden, true);

  const configCall = calls(sandbox).find((call) => call[0] === "config");
  assert.equal(configCall[2].send_page_view, false);
  assert.equal(configCall[2].page_location, "https://nmcabogada.com/");
  assert.equal(configCall[2].page_referrer, "");
  assert.doesNotMatch(JSON.stringify(calls(sandbox)), /qa@example\.test|private-value/);

  assert.equal(sandbox.NMCAnalytics.setConsent("rejected"), true);
  assert.equal(JSON.parse(localStored.get(CONSENT_KEY)).choice, "rejected");
  assert.equal(sandbox.NMCAnalytics.isEnabled(), false);
  assert.equal(sandbox.NMCAnalytics.setConsent("accepted"), true);
  assert.equal(JSON.parse(localStored.get(CONSENT_KEY)).choice, "accepted");
  assert.equal(appendedScripts.length, 1);
  assert.equal(
    calls(sandbox).filter((call) => call[0] === "consent" && call[1] === "update").length,
    2,
  );
});

test("aceptar o rechazar cierra el aviso sin desplazar el foco al pie de página", () => {
  const { choiceButtons, manageButton } = createAnalytics(productionAnalytics());

  choiceButtons.find((button) => button.choice === "accepted").handlers.click();
  assert.equal(manageButton.focusCalls.length, 0);

  manageButton.handlers.click();
  assert.deepEqual(choiceButtons[0].focusCalls, [true]);

  choiceButtons.find((button) => button.choice === "rejected").handlers.click();
  assert.deepEqual(manageButton.focusCalls, [true]);
});

test("page_view se emite una vez tras cargar el tag y usa ubicación saneada sin referrer", () => {
  const analytics = createAnalytics(productionAnalytics(), {
    search: "?email=private%40example.test&token=opaque-sensitive",
  });
  const { sandbox, appendedScripts } = analytics;

  sandbox.NMCAnalytics.setConsent("accepted");
  assert.equal(pageViewEvents(sandbox).length, 0);
  assert.equal(appendedScripts.length, 1);
  fireTag(analytics);

  assert.equal(pageViewEvents(sandbox).length, 1);
  assert.deepEqual(
    JSON.parse(JSON.stringify(pageViewEvents(sandbox)[0][2])),
    {
      page_location: "https://nmcabogada.com/",
      page_referrer: "",
    },
  );
  assert.doesNotMatch(
    JSON.stringify(pageViewEvents(sandbox)),
    /private@example\.test|opaque-sensitive|\?/,
  );
  assert.equal(sandbox.NMCAnalytics.init(), true);
  sandbox.NMCAnalytics.setConsent("rejected");
  sandbox.NMCAnalytics.setConsent("accepted");
  assert.equal(appendedScripts.length, 1);
  assert.equal(pageViewEvents(sandbox).length, 1);
});

test("rechazo antes de cargar GA4 bloquea page_view; aceptar después de cargar lo envía una sola vez", () => {
  const analytics = createAnalytics(productionAnalytics());
  const { sandbox, appendedScripts } = analytics;

  sandbox.NMCAnalytics.setConsent("accepted");
  sandbox.NMCAnalytics.setConsent("rejected");
  fireTag(analytics);
  assert.equal(sandbox.NMCAnalytics.isEnabled(), false);
  assert.equal(pageViewEvents(sandbox).length, 0);

  sandbox.NMCAnalytics.setConsent("accepted");
  assert.equal(sandbox.NMCAnalytics.isEnabled(), true);
  assert.equal(pageViewEvents(sandbox).length, 1);
  sandbox.NMCAnalytics.setConsent("rejected");
  sandbox.NMCAnalytics.setConsent("accepted");
  assert.equal(appendedScripts.length, 1);
  assert.equal(pageViewEvents(sandbox).length, 1);
});

test("un fallo de carga permite reintentar sin perder eventos ni duplicar configuración o etiquetas activas", () => {
  const analytics = createAnalytics(productionAnalytics());
  const { sandbox, appendedScripts, scriptsInDom, listeners } = analytics;
  sandbox.NMCAnalytics.setConsent("accepted");
  listeners.click(clickEvent());
  assert.deepEqual(eventNames(sandbox), []);

  fireTag(analytics, 0, "error");
  assert.equal(sandbox.NMCAnalytics.isEnabled(), false);
  assert.equal(pageViewEvents(sandbox).length, 0);
  assert.equal(scriptsInDom.length, 0);
  assert.match(analytics.status.textContent, /eventos quedarán pendientes/);
  assert.deepEqual(eventNames(sandbox), []);

  sandbox.NMCAnalytics.setConsent("accepted");
  assert.equal(appendedScripts.length, 2);
  assert.equal(scriptsInDom.length, 1);
  assert.equal(sandbox.NMCAnalytics.init(), false);
  assert.equal(appendedScripts.length, 2);
  assert.equal(calls(sandbox).filter((call) => call[0] === "config").length, 1);

  fireTag(analytics, 1);
  assert.equal(sandbox.NMCAnalytics.isEnabled(), true);
  assert.equal(pageViewEvents(sandbox).length, 1);
  assert.equal(sandbox.NMCAnalytics.init(), true);
  assert.equal(pageViewEvents(sandbox).length, 1);
  assert.equal(scriptsInDom.length, 1);
  assert.deepEqual(eventNames(sandbox), ["whatsapp_click"]);
});

test("rechazar tras un fallo de carga descarta eventos pendientes y nunca los transmite", () => {
  const analytics = createAnalytics(productionAnalytics());
  const { sandbox, appendedScripts, scriptsInDom, listeners, sessionStored } = analytics;
  sandbox.NMCAnalytics.setConsent("accepted");
  listeners.click(clickEvent());
  assert.equal(
    sandbox.NMCAnalytics.trackRegistrationConfirmed(TRANSACTION_ID, {
      ok: true,
      id: REGISTRATION_ID,
    }),
    true,
  );
  fireTag(analytics, 0, "error");

  assert.equal(sandbox.NMCAnalytics.setConsent("rejected"), true);
  assert.equal(sandbox.NMCAnalytics.getConsent(), "rejected");
  assert.equal(sandbox.NMCAnalytics.isEnabled(), false);
  assert.deepEqual(eventNames(sandbox), []);
  assert.equal(sessionStored.has("nmc_analytics_pending_events_v1"), false);
  assert.equal(sessionStored.has(`nmc_analytics_sent_${TRANSACTION_ID}`), false);
  listeners.click(clickEvent());
  assert.deepEqual(eventNames(sandbox), []);
  assert.equal(appendedScripts.length, 1);
  assert.equal(scriptsInDom.length, 0);
});

test("una elección aceptada persistida y vigente inicializa GA4 y permite cambiarla", () => {
  const { sandbox, appendedScripts, manageButton, panel, choiceButtons, windowListeners } =
    createAnalytics(productionAnalytics(), {
      localStored: [[CONSENT_KEY, storedConsent("accepted")]],
    });

  assert.equal(sandbox.NMCAnalytics.getConsent(), "accepted");
  assert.equal(sandbox.NMCAnalytics.isEnabled(), false);
  assert.equal(appendedScripts.length, 1);
  fireTag({ appendedScripts });
  assert.equal(sandbox.NMCAnalytics.isEnabled(), true);
  assert.equal(panel.hidden, true);
  manageButton.handlers.click();
  assert.equal(panel.hidden, false);
  choiceButtons.find((button) => button.choice === "rejected").handlers.click();
  assert.equal(sandbox.NMCAnalytics.getConsent(), "rejected");
  assert.equal(panel.hidden, true);

  windowListeners.storage({ key: CONSENT_KEY, newValue: storedConsent("accepted") });
  assert.equal(sandbox.NMCAnalytics.getConsent(), "accepted");
  assert.equal(sandbox.NMCAnalytics.isEnabled(), true);
  windowListeners.storage({ key: CONSENT_KEY, newValue: storedConsent("rejected") });
  assert.equal(sandbox.NMCAnalytics.getConsent(), "rejected");
  assert.equal(sandbox.NMCAnalytics.isEnabled(), false);
});

test("la versión y fecha de cada preferencia se validan; valores antiguos requieren una nueva elección", () => {
  const missingNoticeVersion = createAnalytics(productionAnalytics(), {
    noticeVersion: "",
  });
  assert.equal(missingNoticeVersion.sandbox.NMCAnalytics.setConsent("accepted"), false);
  assert.equal(missingNoticeVersion.sandbox.NMCAnalytics.getConsent(), null);
  assert.equal(missingNoticeVersion.appendedScripts.length, 0);
  assert.match(missingNoticeVersion.status.textContent, /identificar el aviso/);

  const legacy = createAnalytics(productionAnalytics(), {
    localStored: [
      ["nmc_analytics_consent_v1", "accepted"],
      [CONSENT_KEY, "accepted"],
    ],
  });
  assert.equal(legacy.sandbox.NMCAnalytics.getConsent(), null);
  assert.equal(legacy.appendedScripts.length, 0);

  const previousDraftVersion = CONSENT_NOTICE_VERSION.replace(
    "NMC-ANALYTICS-NOTICE-",
    "NMC-ANALYTICS-NOTICE-DRAFT-",
  );
  const obsoleteNotice = createAnalytics(productionAnalytics(), {
    localStored: [[
      CONSENT_KEY,
      storedConsent("accepted", "2026-11-29T12:00:00.000Z", previousDraftVersion),
    ]],
  });
  assert.equal(obsoleteNotice.sandbox.NMCAnalytics.getConsent(), null);
  assert.equal(obsoleteNotice.appendedScripts.length, 0);

  legacy.sandbox.NMCAnalytics.setConsent("accepted");
  const accepted = JSON.parse(legacy.localStored.get(CONSENT_KEY));
  assert.equal(accepted.noticeVersion, CONSENT_NOTICE_VERSION);
  assert.equal(Number.isNaN(Date.parse(accepted.decidedAt)), false);
  legacy.sandbox.NMCAnalytics.setConsent("rejected");
  const updated = JSON.parse(legacy.localStored.get(CONSENT_KEY));
  assert.equal(updated.choice, "rejected");
  assert.equal(updated.noticeVersion, CONSENT_NOTICE_VERSION);
  assert.equal(Number.isNaN(Date.parse(updated.decidedAt)), false);
});

test("las páginas asocian el aviso analítico con una versión distinta al consentimiento del formulario", () => {
  const index = readFileSync("index.html", "utf8");
  const privacy = readFileSync("privacidad.html", "utf8");
  const versionAttribute = `data-analytics-notice-version="${CONSENT_NOTICE_VERSION}"`;
  assert.ok(index.includes(versionAttribute));
  assert.ok(privacy.includes(versionAttribute));
  assert.notEqual(CONSENT_NOTICE_VERSION, "NMC-CONSENT-1.0");
});

test("la elección válida se sincroniza entre pestañas y revocar apaga la otra pestaña", () => {
  const hub = createBroadcastHub();
  const localStoredMap = new Map();
  const first = createAnalytics(productionAnalytics(), { localStoredMap, broadcastHub: hub });
  const second = createAnalytics(productionAnalytics(), { localStoredMap, broadcastHub: hub });

  first.sandbox.NMCAnalytics.setConsent("accepted");
  second.windowListeners.storage({
    key: CONSENT_KEY,
    newValue: localStoredMap.get(CONSENT_KEY),
  });
  fireTag(second);
  assert.equal(second.sandbox.NMCAnalytics.isEnabled(), true);

  first.sandbox.NMCAnalytics.setConsent("rejected");
  second.windowListeners.storage({
    key: CONSENT_KEY,
    newValue: localStoredMap.get(CONSENT_KEY),
  });
  assert.equal(first.sandbox.NMCAnalytics.isEnabled(), false);
  assert.equal(second.sandbox.NMCAnalytics.getConsent(), "rejected");
  assert.equal(second.sandbox.NMCAnalytics.isEnabled(), false);
});

test("whatsapp_click requiere consentimiento y un clic confiable en enlace wa.me", () => {
  const analytics = createAnalytics(productionAnalytics());
  const { sandbox, listeners } = analytics;

  listeners.click(clickEvent());
  assert.equal(sandbox.dataLayer, undefined);
  sandbox.NMCAnalytics.setConsent("accepted");
  assert.equal(sandbox.NMCAnalytics.isEnabled(), false);
  fireTag(analytics);
  listeners.click(clickEvent({ trusted: false }));
  listeners.click(clickEvent({ href: "https://wa.me.attacker.test/123" }));
  listeners.click({
    isTrusted: true,
    target: { closest: () => null },
  });
  assert.deepEqual(eventNames(sandbox), []);

  listeners.click(clickEvent());
  assert.deepEqual(eventNames(sandbox), ["whatsapp_click"]);
  listeners.click(clickEvent());
  assert.deepEqual(eventNames(sandbox), ["whatsapp_click", "whatsapp_click"]);
});

test("consulta_enviada requiere éxito válido, se deduplica tras recarga y no envía datos", () => {
  const analytics = createAnalytics(productionAnalytics());
  const { sandbox, sessionStored } = analytics;
  sandbox.NMCAnalytics.setConsent("accepted");
  fireTag(analytics);
  const invalidResults = [
    null,
    { ok: false, id: REGISTRATION_ID },
    { ok: true, id: "NMC-123" },
    { ok: true },
  ];

  for (const result of invalidResults) {
    assert.equal(
      sandbox.NMCAnalytics.trackRegistrationConfirmed(TRANSACTION_ID, result),
      false,
    );
  }
  assert.equal(
    sandbox.NMCAnalytics.trackRegistrationConfirmed(TRANSACTION_ID, {
      ok: true,
      id: REGISTRATION_ID,
    }),
    true,
  );
  assert.equal(
    sandbox.NMCAnalytics.trackRegistrationConfirmed(TRANSACTION_ID, {
      ok: true,
      id: REGISTRATION_ID,
    }),
    false,
  );

  assert.deepEqual(eventNames(sandbox), ["consulta_enviada"]);
  assert.equal(sessionStored.get(`nmc_analytics_sent_${TRANSACTION_ID}`), "1");
  assert.doesNotMatch(
    JSON.stringify(calls(sandbox)),
    new RegExp(`${REGISTRATION_ID}|nombre|telefono|email|mensaje|juridic`),
  );

  const reloaded = createAnalytics(productionAnalytics(), {
    localStored: [[CONSENT_KEY, storedConsent("accepted")]],
    stored: [[`nmc_analytics_sent_${TRANSACTION_ID}`, "1"]],
  });
  assert.equal(
    reloaded.sandbox.NMCAnalytics.trackRegistrationConfirmed(TRANSACTION_ID, {
      ok: true,
      id: REGISTRATION_ID,
    }),
    false,
  );
  assert.deepEqual(eventNames(reloaded.sandbox), []);
});

test("la conversión confirmada durante recuperación se conserva hasta cargar el tag y se deduplica tras recarga", () => {
  const analytics = createAnalytics(productionAnalytics());
  const { sandbox, sessionStored, localStored } = analytics;
  sandbox.NMCAnalytics.setConsent("accepted");
  const result = { ok: true, id: REGISTRATION_ID };

  assert.equal(
    sandbox.NMCAnalytics.trackRegistrationConfirmed(TRANSACTION_ID, result),
    true,
  );
  assert.deepEqual(eventNames(sandbox), []);
  assert.equal(
    sandbox.NMCAnalytics.trackRegistrationConfirmed(TRANSACTION_ID, result),
    false,
  );
  fireTag(analytics);
  assert.deepEqual(eventNames(sandbox), ["consulta_enviada"]);

  const reloaded = createAnalytics(productionAnalytics(), {
    localStoredMap: localStored,
    stored: Array.from(sessionStored.entries()),
  });
  assert.equal(
    reloaded.sandbox.NMCAnalytics.trackRegistrationConfirmed(TRANSACTION_ID, result),
    false,
  );
  assert.deepEqual(eventNames(reloaded.sandbox), []);
});

test("una conversión pendiente no queda marcada como enviada si la página recarga antes de cargar el tag", () => {
  const firstPage = createAnalytics(productionAnalytics());
  firstPage.sandbox.NMCAnalytics.setConsent("accepted");
  const result = { ok: true, id: REGISTRATION_ID };
  assert.equal(
    firstPage.sandbox.NMCAnalytics.trackRegistrationConfirmed(TRANSACTION_ID, result),
    true,
  );
  assert.equal(
    firstPage.sessionStored.has(`nmc_analytics_sent_${TRANSACTION_ID}`),
    false,
  );
  assert.equal(
    JSON.parse(firstPage.sessionStored.get("nmc_analytics_pending_events_v1"))[0].transactionId,
    TRANSACTION_ID,
  );

  const reloaded = createAnalytics(productionAnalytics(), {
    localStoredMap: firstPage.localStored,
    stored: Array.from(firstPage.sessionStored.entries()),
  });
  assert.equal(
    reloaded.sandbox.NMCAnalytics.trackRegistrationConfirmed(TRANSACTION_ID, result),
    false,
  );
  fireTag(reloaded);
  assert.deepEqual(eventNames(reloaded.sandbox), ["consulta_enviada"]);
  assert.equal(
    reloaded.sessionStored.get(`nmc_analytics_sent_${TRANSACTION_ID}`),
    "1",
  );
});

test("el rechazo de almacenamiento deja la analítica desactivada y muestra el error", () => {
  const { sandbox, appendedScripts, panel, status } = createAnalytics(
    productionAnalytics(),
    { failLocalStorageWrite: true },
  );

  assert.equal(sandbox.NMCAnalytics.setConsent("accepted"), false);
  assert.equal(sandbox.NMCAnalytics.isEnabled(), false);
  assert.equal(appendedScripts.length, 0);
  assert.equal(panel.hidden, false);
  assert.match(status.textContent, /permanecerá desactivada/);

  assert.equal(sandbox.NMCAnalytics.setConsent("rejected"), false);
  assert.equal(sandbox.NMCAnalytics.getConsent(), "rejected");
  assert.equal(sandbox.NMCAnalytics.isEnabled(), false);
  assert.equal(appendedScripts.length, 0);
});

test("un rechazo con fallos de escritura y borrado se propaga por BroadcastChannel a pestañas abiertas", () => {
  const hub = createBroadcastHub();
  const localStoredMap = new Map([[CONSENT_KEY, storedConsent("accepted")]]);
  const rejectingTab = createAnalytics(productionAnalytics(), {
    localStoredMap,
    broadcastHub: hub,
    failLocalStorageWrite: true,
    failLocalStorageRemove: true,
  });
  const otherTab = createAnalytics(productionAnalytics(), {
    localStoredMap,
    broadcastHub: hub,
  });
  fireTag(rejectingTab);
  fireTag(otherTab);
  assert.equal(otherTab.sandbox.NMCAnalytics.isEnabled(), true);

  assert.equal(rejectingTab.sandbox.NMCAnalytics.setConsent("rejected"), false);
  assert.equal(rejectingTab.sandbox.NMCAnalytics.isEnabled(), false);
  assert.equal(otherTab.sandbox.NMCAnalytics.getConsent(), "rejected");
  assert.equal(otherTab.sandbox.NMCAnalytics.isEnabled(), false);
  assert.equal(JSON.parse(localStoredMap.get(CONSENT_KEY)).choice, "accepted");
});

test("un fallo de lectura de localStorage no restaura un consentimiento previo", () => {
  const analytics = createAnalytics(productionAnalytics(), {
    localStored: [[CONSENT_KEY, storedConsent("accepted")]],
    failLocalStorageRead: true,
  });
  assert.equal(analytics.sandbox.NMCAnalytics.getConsent(), null);
  assert.equal(analytics.sandbox.NMCAnalytics.isEnabled(), false);
  assert.equal(analytics.appendedScripts.length, 0);
});

test("el perfil sin disponibilidad ignora consentimiento almacenado", () => {
  const { sandbox, appendedScripts, manageButton, panel } = createAnalytics(
    { available: false, ga4MeasurementId: "", debug: false },
    { localStored: [[CONSENT_KEY, "accepted"]] },
  );

  assert.equal(sandbox.NMCAnalytics.getConsent(), null);
  assert.equal(sandbox.NMCAnalytics.isEnabled(), false);
  assert.equal(appendedScripts.length, 0);
  assert.equal(manageButton.hidden, true);
  assert.equal(panel.hidden, true);
});

test("UTM y gclid válidos se guardan solo con consentimiento analítico aceptado", () => {
  const { sandbox, sessionStored } = createAnalytics(productionAnalytics(), {
    attributionEnabled: true,
    localStored: [[CONSENT_KEY, storedConsent("accepted")]],
    search:
      "?utm_source=%20Google%20&utm_medium=CPC&utm_campaign=Search_Familia&utm_term=divorcio&gclid=Qa-Test_01",
  });

  const expected = {
    source: "google",
    medium: "cpc",
    campaign: "search_familia",
    gclid: "Qa-Test_01",
  };
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.NMCAnalytics.getUtm())), expected);
  assert.deepEqual(JSON.parse(sessionStored.get("nmc_utm")), expected);
});

test("UTM vacíos, inesperados, duplicados o personales se descartan", () => {
  const queries = [
    ["", {}],
    ["?utm_source=google&utm_medium=cpc", {}],
    ["?utm_source=qa%40example.test&utm_medium=cpc&utm_campaign=search", {}],
    ["?utm_source=google&utm_source=google&utm_medium=cpc&utm_campaign=search", {}],
    ["?gclid=opaque-id&utm_term=consulta%20de%20divorcio", { gclid: "opaque-id" }],
    ["?gclid=bad.id", {}],
    [`?utm_source=${"x".repeat(300)}&utm_medium=cpc&utm_campaign=search`, {}],
  ];

  for (const [search, expected] of queries) {
    const { sandbox, sessionStored } = createAnalytics(productionAnalytics(), {
      attributionEnabled: true,
      localStored: [[CONSENT_KEY, storedConsent("accepted")]],
      search,
    });
    assert.deepEqual(
      JSON.parse(JSON.stringify(sandbox.NMCAnalytics.getUtm())),
      expected,
      search,
    );
    if (Object.keys(expected).length === 0) {
      assert.equal(sessionStored.has("nmc_utm"), false, search);
    }
  }
});

test("sin consentimiento aceptado no se captura UTM ni gclid", () => {
  for (const localStored of [
    [],
    [[CONSENT_KEY, storedConsent("rejected")]],
  ]) {
    const { sandbox, sessionStored } = createAnalytics(productionAnalytics(), {
      attributionEnabled: true,
      localStored,
      search: "?utm_source=google&utm_medium=cpc&utm_campaign=search&gclid=qa-test",
    });
    assert.deepEqual(JSON.parse(JSON.stringify(sandbox.NMCAnalytics.getUtm())), {});
    assert.equal(sessionStored.has("nmc_utm"), false);
  }
});

test("aceptar después de cargar la página conserva la campaña de la URL", () => {
  const { sandbox, sessionStored, choiceButtons } = createAnalytics(
    productionAnalytics(),
    {
      attributionEnabled: true,
      search: "?utm_source=google&utm_medium=cpc&utm_campaign=familia&gclid=qa-test",
    },
  );

  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.NMCAnalytics.getUtm())), {});
  choiceButtons.find((button) => button.choice === "accepted").handlers.click();
  const expected = {
    source: "google",
    medium: "cpc",
    campaign: "familia",
    gclid: "qa-test",
  };
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.NMCAnalytics.getUtm())), expected);
  assert.deepEqual(JSON.parse(sessionStored.get("nmc_utm")), expected);
});

test("revocar el consentimiento borra la atribución guardada", () => {
  const { sandbox, sessionStored } = createAnalytics(productionAnalytics(), {
    attributionEnabled: true,
    localStored: [[CONSENT_KEY, storedConsent("accepted")]],
    search: "?utm_source=google&utm_medium=cpc&utm_campaign=search&gclid=qa-test",
  });

  assert.ok(sessionStored.has("nmc_utm"));
  assert.equal(sandbox.NMCAnalytics.setConsent("rejected"), true);
  assert.equal(sessionStored.has("nmc_utm"), false);
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.NMCAnalytics.getUtm())), {});
});

test("la atribución desactivada borra valores previamente guardados", () => {
  const { sandbox, sessionStored } = createAnalytics(
    { available: false },
    {
      search: "?gclid=old",
      stored: [["nmc_utm", '{"source":"google","medium":"cpc","campaign":"search"}']],
    },
  );
  assert.equal(sessionStored.has("nmc_utm"), false);
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.NMCAnalytics.getUtm())), {});
});

test("page_location usa la URL real solo con parámetros admitidos", () => {
  const search =
    "?area=familia&utm_source=google&utm_medium=cpc&utm_campaign=search_familia&gclid=Qa-Test&email=qa%40example.test&token=private-value";
  const analytics = createAnalytics(productionAnalytics(), {
    attributionEnabled: true,
    localStored: [[CONSENT_KEY, storedConsent("accepted")]],
    search,
    pathname: "/consultas/familia",
    hash: "#contact?email=fragment-private",
  });
  fireTag(analytics);
  const expected =
    "https://nmcabogada.com/consultas/familia?area=familia&utm_source=google&utm_medium=cpc&utm_campaign=search_familia&gclid=Qa-Test";
  const configCall = calls(analytics.sandbox).find((call) => call[0] === "config");
  assert.equal(configCall[2].page_location, expected);
  const [pageView] = pageViewEvents(analytics.sandbox);
  assert.equal(pageView[2].page_location, expected);
  assert.equal(pageView[2].page_referrer, "");
  assert.doesNotMatch(
    JSON.stringify(calls(analytics.sandbox)),
    /qa@example\.test|private-value|fragment-private|#contact/,
  );
});

test("page_location conserva la ruta de Familia o Laboral para medición específica", () => {
  for (const [area, pathname] of [
    ["familia", "/servicios/familia"],
    ["laboral", "/servicios/laboral"],
  ]) {
    const analytics = createAnalytics(productionAnalytics(), {
      localStored: [[CONSENT_KEY, storedConsent("accepted")]],
      pathname,
      search: `?area=${area}&email=private%40example.test`,
      hash: "#contact",
    });
    fireTag(analytics);
    const [pageView] = pageViewEvents(analytics.sandbox);
    assert.equal(
      pageView[2].page_location,
      `https://nmcabogada.com${pathname}?area=${area}`,
    );
    assert.equal(pageView[2].page_referrer, "");
  }
});

test("una misma referencia de registro no duplica consulta_enviada", () => {
  const analytics = createAnalytics(productionAnalytics(), {
    localStored: [[CONSENT_KEY, storedConsent("accepted")]],
  });
  fireTag(analytics);
  const firstTransaction = "evt-123e4567-e89b-42d3-a456-426614174001";
  const secondTransaction = "evt-123e4567-e89b-42d3-a456-426614174002";

  assert.equal(
    analytics.sandbox.NMCAnalytics.trackRegistrationConfirmed(firstTransaction, {
      ok: true,
      id: REGISTRATION_ID,
    }),
    true,
  );
  assert.equal(
    analytics.sandbox.NMCAnalytics.trackRegistrationConfirmed(secondTransaction, {
      ok: true,
      id: REGISTRATION_ID,
    }),
    false,
  );
  assert.equal(eventNames(analytics.sandbox).filter((name) => name === "consulta_enviada").length, 1);
});
