/*
 * Analítica opcional: solo se inicializa con disponibilidad de producción
 * y una elección afirmativa persistida por el visitante.
 */
(function (global) {
  "use strict";

  var UTM_STORAGE_KEY = "nmc_utm";
  var CONSENT_STORAGE_KEY = "nmc_analytics_consent_v2";
  var PENDING_EVENTS_STORAGE_KEY = "nmc_analytics_pending_events_v1";
  var CONSENT_CHANNEL_NAME = "nmc_analytics_consent";
  var siteConfig = global.NMC_CONFIG || {};
  var config = siteConfig.analytics || {};
  var attributionEnabled = siteConfig.attribution && siteConfig.attribution.enabled === true;
  var available = config.available === true;
  var consentPanel = global.document.querySelector("[data-analytics-consent]");
  var ANALYTICS_NOTICE_VERSION =
    consentPanel && typeof consentPanel.getAttribute === "function"
      ? String(consentPanel.getAttribute("data-analytics-notice-version") || "")
      : "";
  var started = false;
  var pageViewSent = false;
  var tagState = "idle";
  var tagScript = null;
  var configuredId = null;
  var pendingEvents = [];
  var consentChannel = null;
  var consentStorageReadFailed = false;
  var panelOpenedByManage = false;
  var registeredTransactions = new Set();
  var consentRecord = available ? readConsentRecord() : null;
  var consentChoice = consentRecord ? consentRecord.choice : null;
  var ATTRIBUTION_VALUE_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
  var GCLID_PATTERN = /^[A-Za-z0-9_-]+$/;
  var ATTRIBUTION_LIMITS = Object.freeze({
    source: 80,
    medium: 80,
    campaign: 120,
    gclid: 200,
  });
  var PAGE_AREA_PATTERN = /^(familia|laboral|civil|comercial)$/;
  var TRANSACTION_ID_PATTERN =
    /^evt-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  var REGISTRATION_ID_PATTERN = /^NMC-[A-F0-9]{32}$/;

  function parseConsentRecord(value) {
    if (!value || !ANALYTICS_NOTICE_VERSION) return null;
    try {
      var record = JSON.parse(value);
      if (
        !record ||
        (record.choice !== "accepted" && record.choice !== "rejected") ||
        record.noticeVersion !== ANALYTICS_NOTICE_VERSION ||
        typeof record.decidedAt !== "string" ||
        !Number.isFinite(Date.parse(record.decidedAt)) ||
        new Date(record.decidedAt).toISOString() !== record.decidedAt
      ) {
        return null;
      }
      return {
        choice: record.choice,
        noticeVersion: record.noticeVersion,
        decidedAt: record.decidedAt,
      };
    } catch (error) {
      return null;
    }
  }

  function readConsentRecord() {
    try {
      var stored = global.localStorage.getItem(CONSENT_STORAGE_KEY);
      consentStorageReadFailed = false;
      return parseConsentRecord(stored);
    } catch (error) {
      consentStorageReadFailed = true;
      return null;
    }
  }

  function logAnalyticsError(message, error) {
    if (global.console && global.console.error) {
      global.console.error(
        message,
        error && (error.name || error.type) ? error.name || error.type : "sin detalle",
      );
    }
  }

  function singleParam(params, key) {
    var values = params.getAll(key);
    return values.length === 1 ? values[0] : "";
  }

  function normalizedUtmValue(value, max) {
    var text = String(value || "")
      .trim()
      .toLowerCase();
    return text && text.length <= max && ATTRIBUTION_VALUE_PATTERN.test(text)
      ? text
      : "";
  }

  function normalizedGclid(value) {
    var text = String(value || "").trim();
    return text &&
      text.length <= ATTRIBUTION_LIMITS.gclid &&
      GCLID_PATTERN.test(text)
      ? text
      : "";
  }

  function normalizeAttribution(values) {
    var source = normalizedUtmValue(values && values.source, ATTRIBUTION_LIMITS.source);
    var medium = normalizedUtmValue(values && values.medium, ATTRIBUTION_LIMITS.medium);
    var campaign = normalizedUtmValue(
      values && values.campaign,
      ATTRIBUTION_LIMITS.campaign,
    );
    var gclid = normalizedGclid(values && values.gclid);
    var completeUtm = Boolean(source && medium && campaign);
    var normalized = {};

    if (completeUtm) {
      normalized.source = source;
      normalized.medium = medium;
      normalized.campaign = campaign;
    }
    if (gclid) normalized.gclid = gclid;
    return Object.keys(normalized).length > 0 ? normalized : null;
  }

  function safePageParameter(name) {
    var params = new URLSearchParams(global.location.search);
    var value = singleParam(params, name).trim();
    if (!value) return "";
    if (name === "area") {
      var area = value.toLowerCase();
      return PAGE_AREA_PATTERN.test(area) ? area : "";
    }
    if (name === "gclid") return normalizedGclid(value);
    if (name === "utm_source") {
      return normalizedUtmValue(value, ATTRIBUTION_LIMITS.source);
    }
    if (name === "utm_medium") {
      return normalizedUtmValue(value, ATTRIBUTION_LIMITS.medium);
    }
    if (name === "utm_campaign") {
      return normalizedUtmValue(value, ATTRIBUTION_LIMITS.campaign);
    }
    return "";
  }

  function sanitizePageLocation() {
    var pathname = String(global.location.pathname || "/");
    if (pathname.charAt(0) !== "/") pathname = "/" + pathname;
    var keys = ["area"];
    if (attributionEnabled) {
      keys.push("utm_source", "utm_medium", "utm_campaign", "gclid");
    }
    var safeParams = [];
    keys.forEach(function (key) {
      var value = safePageParameter(key);
      if (value) safeParams.push(key + "=" + encodeURIComponent(value));
    });
    return (
      String(global.location.origin || "") +
      pathname +
      (safeParams.length > 0 ? "?" + safeParams.join("&") : "")
    );
  }

  function clearStoredUtm() {
    try {
      global.sessionStorage.removeItem(UTM_STORAGE_KEY);
    } catch (error) {
      /* almacenamiento no disponible */
    }
  }

  function readUtmFromUrl() {
    /*
     * La atribución de campaña es una medición analítica. Solo se persiste
     * cuando existe disponibilidad técnica, consentimiento analítico vigente y
     * una URL con parámetros admitidos. Nunca se guardan valores libres ni
     * términos de búsqueda que puedan revelar datos sensibles.
     */
    if (
      !attributionEnabled ||
      !available ||
      !ANALYTICS_NOTICE_VERSION ||
      consentChoice !== "accepted" ||
      doNotTrack()
    ) {
      clearStoredUtm();
      return;
    }

    var params = new URLSearchParams(global.location.search);
    var trackingParams = ["utm_source", "utm_medium", "utm_campaign", "gclid"];
    var hasTrackingParam = trackingParams.some(function (key) {
      return params.has(key);
    });
    if (!hasTrackingParam) return;

    var attribution = normalizeAttribution({
      source: singleParam(params, "utm_source"),
      medium: singleParam(params, "utm_medium"),
      campaign: singleParam(params, "utm_campaign"),
      gclid: singleParam(params, "gclid"),
    });
    try {
      if (attribution) {
        global.sessionStorage.setItem(UTM_STORAGE_KEY, JSON.stringify(attribution));
      } else {
        clearStoredUtm();
      }
    } catch (error) {
      /* almacenamiento no disponible */
    }
  }

  function getUtm() {
    if (
      !attributionEnabled ||
      !available ||
      consentChoice !== "accepted" ||
      doNotTrack()
    ) {
      return {};
    }
    var stored = {};
    try {
      stored = JSON.parse(global.sessionStorage.getItem(UTM_STORAGE_KEY) || "{}") || {};
    } catch (error) {
      stored = {};
    }
    return normalizeAttribution(stored) || {};
  }

  function doNotTrack() {
    return (
      global.navigator.doNotTrack === "1" ||
      global.navigator.msDoNotTrack === "1" ||
      global.doNotTrack === "1"
    );
  }

  function consentStatus() {
    var panel = global.document.querySelector("[data-analytics-consent]");
    return panel ? panel.querySelector("[data-analytics-status]") : null;
  }

  function setStatus(message) {
    var status = consentStatus();
    if (status) status.textContent = message || "";
  }

  function focusWithoutScroll(element) {
    if (!element || typeof element.focus !== "function") return;
    try {
      element.focus({ preventScroll: true });
    } catch (error) {
      /* Sin soporte de preventScroll se evita mover el foco para no desplazar la página. */
    }
  }

  function consentUpdate(storage) {
    if (typeof global.gtag !== "function") return;
    global.gtag("consent", "update", {
      analytics_storage: storage,
      ad_storage: "denied",
      ad_user_data: "denied",
      ad_personalization: "denied",
    });
  }

  function removeTagScript(script) {
    if (!script) return;
    if (script.parentNode && typeof script.parentNode.removeChild === "function") {
      script.parentNode.removeChild(script);
    } else if (typeof script.remove === "function") {
      script.remove();
    }
  }

  function removePendingTransaction(transactionId) {
    if (!transactionId) return;
    registeredTransactions.delete(transactionId);
    try {
      global.sessionStorage.removeItem("nmc_analytics_sent_" + transactionId);
    } catch (error) {
      if (global.console && global.console.warn) {
        global.console.warn("[NMC] No se pudo liberar la deduplicación pendiente:", error && error.name);
      }
    }
  }

  function registrationStorageKey(registrationId) {
    return "nmc_analytics_reg_" + registrationId;
  }

  function hasSentRegistration(registrationId) {
    try {
      return (
        global.sessionStorage.getItem(registrationStorageKey(registrationId)) === "1"
      );
    } catch (error) {
      if (global.console && global.console.warn) {
        global.console.warn(
          "[NMC] No se pudo comprobar la deduplicación por referencia:",
          error && error.name,
        );
      }
      return true;
    }
  }

  function markSentRegistration(registrationId) {
    if (!registrationId) return false;
    try {
      global.sessionStorage.setItem(registrationStorageKey(registrationId), "1");
      return true;
    } catch (error) {
      if (global.console && global.console.warn) {
        global.console.warn(
          "[NMC] No se pudo guardar la deduplicación por referencia:",
          error && error.name,
        );
      }
      return false;
    }
  }

  function discardPendingEvents() {
    pendingEvents.forEach(function (event) {
      removePendingTransaction(event.transactionId);
    });
    pendingEvents = [];
    persistPendingEvents();
  }

  function flushPendingEvents() {
    if (!started || consentChoice !== "accepted" || typeof global.gtag !== "function") {
      return;
    }
    while (pendingEvents.length > 0) {
      var event = pendingEvents[0];
      try {
        global.gtag("event", event.name);
        if (event.transactionId) markRegisteredTransaction(event.transactionId);
        if (event.registrationId) markSentRegistration(event.registrationId);
        pendingEvents.shift();
        persistPendingEvents();
        if (config.debug && global.console) {
          global.console.info("[NMC analytics]", event.name);
        }
      } catch (error) {
        logAnalyticsError("[NMC] No se pudo enviar un evento de Google Analytics:", error);
        setStatus("Hay eventos analíticos pendientes; se conservarán para el próximo intento.");
        return;
      }
    }
    setStatus("");
  }

  function sendPageViewOnce() {
    if (
      pageViewSent ||
      !started ||
      tagState !== "loaded" ||
      consentChoice !== "accepted" ||
      doNotTrack() ||
      typeof global.gtag !== "function"
    ) {
      return false;
    }

    pageViewSent = true;
    try {
      global.gtag("event", "page_view", {
        page_location: sanitizePageLocation(),
        page_referrer: "",
      });
      return true;
    } catch (error) {
      logAnalyticsError("[NMC] No se pudo registrar page_view:", error);
      setStatus("No se pudo registrar la visita en Analytics.");
      updateConsentUi(true);
      return false;
    }
  }

  function onTagLoaded(script) {
    if (tagScript !== script || tagState !== "loading") return;
    tagState = "loaded";
    started = consentChoice === "accepted" && !doNotTrack();
    if (started) {
      sendPageViewOnce();
      flushPendingEvents();
      updateConsentUi(pendingEvents.length > 0);
    } else {
      setStatus("");
    }
  }

  function onTagError(script, error) {
    if (tagScript !== script || tagState !== "loading") return;
    tagState = "idle";
    tagScript = null;
    started = false;
    removeTagScript(script);
    logAnalyticsError("[NMC] No se pudo cargar Google Analytics; los eventos permanecen pendientes.", error);
    if (consentChoice === "accepted") {
      setStatus("No se pudo cargar la medición. Los eventos quedarán pendientes; acepta de nuevo para reintentar.");
      updateConsentUi(true);
    }
  }

  function listenForTagLoad(script) {
    tagScript = script;
    tagState = "loading";
    script.addEventListener("load", function () {
      onTagLoaded(script);
    });
    script.addEventListener("error", function (event) {
      onTagError(script, event);
    });
    if (script.readyState === "loaded" || script.readyState === "complete") {
      onTagLoaded(script);
    }
  }

  function loadTag(id) {
    if (tagState === "loading" || tagState === "loaded") return;
    var existingTag = global.document.querySelector(
      'script[src^="https://www.googletagmanager.com/gtag/js"]',
    );
    var script = existingTag || global.document.createElement("script");
    if (!existingTag) {
      script.async = true;
      script.referrerPolicy = "origin";
      script.src =
        "https://www.googletagmanager.com/gtag/js?id=" + encodeURIComponent(id);
    }
    listenForTagLoad(script);
    if (!existingTag) global.document.head.appendChild(script);
  }

  function init() {
    var id = String(config.ga4MeasurementId || "").trim();
    if (
      !available ||
      !ANALYTICS_NOTICE_VERSION ||
      consentChoice !== "accepted" ||
      !/^G-[A-Z0-9]{4,20}$/.test(id) ||
      doNotTrack()
    ) {
      return false;
    }
    /* La aceptación puede ocurrir después de cargar la página: se vuelve a
       leer la URL para conservar la campaña dentro de la misma sesión. */
    readUtmFromUrl();
    if (started && tagState === "loaded") {
      sendPageViewOnce();
      flushPendingEvents();
      return true;
    }
    if (tagState === "loading") return false;

    try {
      if (!Array.isArray(global.dataLayer)) global.dataLayer = [];
      global.gtag =
        typeof global.gtag === "function"
          ? global.gtag
          : function () {
              global.dataLayer.push(arguments);
            };

      if (configuredId !== id) {
        global.gtag("consent", "default", {
          analytics_storage: "granted",
          ad_storage: "denied",
          ad_user_data: "denied",
          ad_personalization: "denied",
        });
        global.gtag("js", new Date());
        global.gtag("config", id, {
          allow_google_signals: false,
          allow_ad_personalization_signals: false,
          page_location: sanitizePageLocation(),
          page_referrer: "",
          send_page_view: false,
        });
        configuredId = id;
      } else {
        consentUpdate("granted");
      }

      loadTag(id);
      if (tagState === "loaded") {
        started = true;
        sendPageViewOnce();
        flushPendingEvents();
        return true;
      }
      started = false;
      return false;
    } catch (error) {
      if (tagScript) removeTagScript(tagScript);
      tagScript = null;
      tagState = "idle";
      started = false;
      logAnalyticsError("[NMC] No se pudo iniciar Google Analytics:", error);
      setStatus("No se pudo iniciar la medición analítica.");
      updateConsentUi(true);
      return false;
    }
  }

  function revoke() {
    started = false;
    clearStoredUtm();
    discardPendingEvents();
    if (configuredId) {
      try {
        consentUpdate("denied");
      } catch (error) {
        logAnalyticsError("[NMC] No se pudo revocar el consentimiento de Google Analytics:", error);
      }
    }
  }

  function emit(name, transactionId, registrationId) {
    if (
      !available ||
      consentChoice !== "accepted" ||
      doNotTrack()
    ) {
      return false;
    }
    pendingEvents.push({
      name: name,
      transactionId: transactionId || null,
      registrationId: registrationId || null,
    });
    persistPendingEvents();
    if (tagState === "idle") init();
    if (started) flushPendingEvents();
    return true;
  }

  function hasRegisteredTransaction(id) {
    if (registeredTransactions.has(id)) return true;
    try {
      return global.sessionStorage.getItem("nmc_analytics_sent_" + id) === "1";
    } catch (error) {
      if (global.console && global.console.warn) {
        global.console.warn("[NMC] No se pudo comprobar la deduplicación analítica:", error && error.name);
      }
      return true;
    }
  }

  function markRegisteredTransaction(id) {
    try {
      global.sessionStorage.setItem("nmc_analytics_sent_" + id, "1");
      registeredTransactions.add(id);
      return true;
    } catch (error) {
      if (global.console && global.console.warn) {
        global.console.warn("[NMC] No se pudo guardar la deduplicación analítica:", error && error.name);
      }
      return false;
    }
  }

  function persistPendingEvents() {
    try {
      if (pendingEvents.length === 0) {
        global.sessionStorage.removeItem(PENDING_EVENTS_STORAGE_KEY);
      } else {
        global.sessionStorage.setItem(
          PENDING_EVENTS_STORAGE_KEY,
          JSON.stringify(
            pendingEvents.map(function (event) {
              return {
                name: event.name,
                transactionId: event.transactionId,
                registrationId: event.registrationId,
                noticeVersion: ANALYTICS_NOTICE_VERSION,
              };
            }),
          ),
        );
      }
      return true;
    } catch (error) {
      if (global.console && global.console.warn) {
        global.console.warn("[NMC] No se pudieron conservar eventos analíticos pendientes:", error && error.name);
      }
      setStatus("Los eventos pendientes solo podrán reintentarse mientras esta pestaña permanezca abierta.");
      updateConsentUi(true);
      return false;
    }
  }

  function restorePendingEvents() {
    if (!available || !ANALYTICS_NOTICE_VERSION) return;
    try {
      var stored = global.sessionStorage.getItem(PENDING_EVENTS_STORAGE_KEY);
      if (!stored) return;
      if (consentChoice === "rejected") {
        global.sessionStorage.removeItem(PENDING_EVENTS_STORAGE_KEY);
        return;
      }
      var records = JSON.parse(stored);
      if (!Array.isArray(records)) throw new TypeError("invalid pending event queue");
      var restoredTransactions = new Set();
      pendingEvents = records.filter(function (event) {
        if (!event || event.noticeVersion !== ANALYTICS_NOTICE_VERSION) return false;
        if (event.name === "whatsapp_click" && !event.transactionId) return true;
        if (
          event.name !== "consulta_enviada" ||
          typeof event.transactionId !== "string" ||
          !TRANSACTION_ID_PATTERN.test(event.transactionId) ||
          restoredTransactions.has(event.transactionId)
        ) {
          return false;
        }
        var registrationId =
          typeof event.registrationId === "string" &&
          REGISTRATION_ID_PATTERN.test(event.registrationId)
            ? event.registrationId
            : "";
        try {
          if (
            global.sessionStorage.getItem(
              "nmc_analytics_sent_" + event.transactionId,
            ) === "1"
          ) {
            return false;
          }
          if (registrationId && hasSentRegistration(registrationId)) return false;
        } catch (error) {
          if (global.console && global.console.warn) {
            global.console.warn("[NMC] No se pudo comprobar una conversión pendiente:", error && error.name);
          }
        }
        restoredTransactions.add(event.transactionId);
        registeredTransactions.add(event.transactionId);
        event.registrationId = registrationId || null;
        return true;
      });
      persistPendingEvents();
    } catch (error) {
      pendingEvents = [];
      if (global.console && global.console.warn) {
        global.console.warn("[NMC] Se descartó una cola analítica ilegible:", error && error.name);
      }
      try {
        global.sessionStorage.removeItem(PENDING_EVENTS_STORAGE_KEY);
      } catch (removeError) {
        if (global.console && global.console.warn) {
          global.console.warn("[NMC] No se pudo borrar la cola analítica ilegible:", removeError && removeError.name);
        }
      }
    }
  }

  function handleWhatsAppClick(event) {
    if (!event || event.isTrusted !== true || !available) return;
    var link =
      event.target && event.target.closest
        ? event.target.closest("a[href]")
        : null;
    if (!link) return;
    try {
      var url = new URL(link.href, global.location.href);
      if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "wa.me") return;
    } catch (error) {
      return;
    }
    emit("whatsapp_click");
  }

  function trackRegistrationConfirmed(transactionId, result) {
    var id = String(transactionId || "");
    var registrationId =
      result && typeof result.id === "string" ? result.id.trim() : "";
    if (
      !available ||
      !result ||
      result.ok !== true ||
      !REGISTRATION_ID_PATTERN.test(registrationId) ||
      !TRANSACTION_ID_PATTERN.test(id) ||
      consentChoice !== "accepted" ||
      hasRegisteredTransaction(id) ||
      hasSentRegistration(registrationId) ||
      pendingEvents.some(function (event) {
        return event.registrationId === registrationId;
      })
    ) {
      return false;
    }
    registeredTransactions.add(id);
    if (!emit("consulta_enviada", id, registrationId)) {
      registeredTransactions.delete(id);
      return false;
    }
    return true;
  }

  function updateConsentUi(open) {
    var panel = global.document.querySelector("[data-analytics-consent]");
    var manageButton = global.document.querySelector("[data-analytics-manage]");
    if (!panel || !manageButton) return;

    panel.hidden = open === true ? false : consentChoice !== null;
    manageButton.hidden = !available;
  }

  function broadcastRevocation(choice) {
    if (!consentChannel) return;
    try {
      consentChannel.postMessage({ type: "revoked", choice: choice });
    } catch (error) {
      if (global.console && global.console.warn) {
        global.console.warn("[NMC] No se pudo sincronizar el rechazo analítico:", error && error.name);
      }
    }
  }

  function handleConsentBroadcast(event) {
    var message = event && event.data;
    if (
      !available ||
      !message ||
      message.type !== "revoked" ||
      (message.choice !== "rejected" && message.choice !== null)
    ) {
      return;
    }
    consentRecord = null;
    consentChoice = message.choice;
    panelOpenedByManage = false;
    revoke();
    setStatus("");
    updateConsentUi(false);
  }

  function configureConsentChannel() {
    if (!available || typeof global.BroadcastChannel !== "function") return;
    try {
      consentChannel = new global.BroadcastChannel(CONSENT_CHANNEL_NAME);
      consentChannel.addEventListener("message", handleConsentBroadcast);
    } catch (error) {
      consentChannel = null;
      if (global.console && global.console.warn) {
        global.console.warn("[NMC] No se pudo iniciar la sincronización de preferencias:", error && error.name);
      }
    }
  }

  function setConsent(choice) {
    if (!available || (choice !== "accepted" && choice !== "rejected")) return false;
    if (!ANALYTICS_NOTICE_VERSION) {
      logAnalyticsError("[NMC] Falta la versión del aviso analítico.", null);
      setStatus("No se pudo identificar el aviso analítico. La medición permanecerá desactivada.");
      updateConsentUi(true);
      return false;
    }
    var record = {
      choice: choice,
      noticeVersion: ANALYTICS_NOTICE_VERSION,
      decidedAt: new Date().toISOString(),
    };
    try {
      global.localStorage.setItem(CONSENT_STORAGE_KEY, JSON.stringify(record));
      consentStorageReadFailed = false;
    } catch (error) {
      consentStorageReadFailed = true;
      consentRecord = null;
      consentChoice = choice === "rejected" ? "rejected" : null;
      revoke();
      try {
        global.localStorage.removeItem(CONSENT_STORAGE_KEY);
      } catch (removeError) {
        if (global.console && global.console.warn) {
          global.console.warn("[NMC] No se pudo borrar una preferencia analítica anterior:", removeError && removeError.name);
        }
      }
      broadcastRevocation(consentChoice);
      setStatus(
        choice === "accepted"
          ? "No se pudo guardar la preferencia. La analítica permanecerá desactivada."
          : "No se pudo guardar la preferencia; la analítica no se usará en esta visita.",
      );
      updateConsentUi(true);
      return false;
    }

    consentRecord = record;
    consentChoice = choice;
    setStatus("");
    if (choice === "accepted") init();
    else revoke();
    updateConsentUi(false);
    return true;
  }

  function handleConsentStorage(event) {
    if (!available || !event || event.key !== CONSENT_STORAGE_KEY) return;
    consentRecord = parseConsentRecord(event.newValue);
    consentChoice = consentRecord ? consentRecord.choice : null;
    panelOpenedByManage = false;
    if (consentChoice === "accepted") init();
    else revoke();
    updateConsentUi(false);
  }

  function configureConsentUi() {
    var panel = global.document.querySelector("[data-analytics-consent]");
    var manageButton = global.document.querySelector("[data-analytics-manage]");
    if (!panel || !manageButton) return;

    manageButton.hidden = !available;
    panel.hidden = !available || consentChoice !== null;
    if (!available) return;
    if (!ANALYTICS_NOTICE_VERSION) {
      setStatus("No se pudo identificar el aviso analítico. La medición permanecerá desactivada.");
    } else if (consentStorageReadFailed) {
      setStatus("No se pudo leer la preferencia guardada. Elige aceptar o rechazar.");
    }

    manageButton.addEventListener("click", function () {
      panelOpenedByManage = true;
      updateConsentUi(true);
      var firstChoice = panel.querySelector("[data-analytics-choice]");
      if (firstChoice) focusWithoutScroll(firstChoice);
    });

    panel.querySelectorAll("[data-analytics-choice]").forEach(function (button) {
      button.addEventListener("click", function () {
        var restoreManageFocus = panelOpenedByManage;
        setConsent(button.getAttribute("data-analytics-choice"));
        if (panel.hidden) {
          panelOpenedByManage = false;
          if (restoreManageFocus) {
            focusWithoutScroll(manageButton);
          } else if (
            global.document.activeElement === button &&
            typeof button.blur === "function"
          ) {
            button.blur();
          }
        }
      });
    });
  }

  global.document.addEventListener("click", handleWhatsAppClick);
  if (typeof global.addEventListener === "function") {
    global.addEventListener("storage", handleConsentStorage);
  }
  configureConsentChannel();
  readUtmFromUrl();
  configureConsentUi();
  restorePendingEvents();

  global.NMCAnalytics = {
    init: init,
    setConsent: setConsent,
    getConsent: function () {
      return consentChoice;
    },
    trackRegistrationConfirmed: trackRegistrationConfirmed,
    getUtm: getUtm,
    isEnabled: function () {
      return started && consentChoice === "accepted";
    },
  };

  if (consentChoice === "accepted") init();
})(window);
