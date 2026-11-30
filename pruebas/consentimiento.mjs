// Prueba local del aviso de analítica en Edge headless.
// Genera un artefacto de perfil productivo con un endpoint ficticio, sirve el
// sitio en 127.0.0.1 e intercepta gtag para no contactar Google Analytics.
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { launchBrowser } from "./cdp.mjs";
import { buildPublicSite } from "../scripts/build-public-site.mjs";

const OUT = process.env.NMC_OUTPUT_DIR || "pruebas/salidas";
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
};
const CONSENT_KEY = "nmc_analytics_consent_v2";
const NOTICE_VERSION = "NMC-ANALYTICS-NOTICE-2026-11-30.1";
const GA_PATTERN = /(googletagmanager\.com|google-analytics\.com)/i;
const results = [];
const consoleErrors = [];
const gaRequests = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(name, condition, detail = "") {
  results.push({ name, ok: Boolean(condition), detail });
}

async function serve(siteDirectory) {
  const server = createServer(async (request, response) => {
    try {
      const pathname = decodeURIComponent(new URL(request.url, "http://local").pathname);
      const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const file = path.resolve(siteDirectory, relative);
      if (!file.startsWith(path.resolve(siteDirectory) + path.sep)) {
        response.writeHead(403).end("Forbidden");
        return;
      }
      const contents = await readFile(file);
      response.writeHead(200, {
        "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
        "Cache-Control": "no-store",
      });
      response.end(contents);
    } catch {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Not found");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function readPanel(browser) {
  return browser.evaluate(`(() => {
    const panel = document.querySelector("[data-analytics-consent]");
    const buttons = [...panel.querySelectorAll("[data-analytics-choice]")];
    const rect = panel.getBoundingClientRect();
    return {
      hidden: panel.hidden,
      display: getComputedStyle(panel).display,
      version: panel.getAttribute("data-analytics-notice-version"),
      title: panel.querySelector("#analytics-consent-title")?.textContent.trim() || "",
      description: panel.querySelector("#analytics-consent-description")?.textContent.replace(/\\s+/g, " ").trim() || "",
      buttonTypes: buttons.map((button) => button.getAttribute("type")),
      buttonsInsideForm: buttons.some((button) => button.closest("form") !== null),
      buttonLabels: buttons.map((button) => button.textContent.trim()),
      inViewport:
        rect.left >= 0 &&
        rect.right <= window.innerWidth + 1 &&
        rect.top >= 0 &&
        rect.bottom <= window.innerHeight + 1,
      buttonHeights: buttons.map((button) => Math.round(button.getBoundingClientRect().height)),
      overflowX: document.documentElement.scrollWidth <= window.innerWidth + 1,
    };
  })()`);
}

async function scrollY(browser) {
  return browser.evaluate("window.scrollY");
}

async function clearStorageAndReload(browser, origin) {
  await browser.evaluate(`(() => {
    localStorage.clear();
    sessionStorage.clear();
    location.href = ${JSON.stringify(`${origin}/`)};
  })()`);
  await sleep(900);
}

const parent = await mkdtemp(path.join(tmpdir(), "nmc-consent-"));
const site = path.join(parent, "site");
await mkdir(OUT, { recursive: true });
await buildPublicSite(site, {
  profile: "production",
  registryEndpoint: "https://script.google.com/macros/s/AAAAAAAAAAAAAAAAAAAAAA/exec",
});
const server = await serve(site);
const browser = await launchBrowser();
const { page } = browser;

page.on("Runtime.exceptionThrown", (message) => {
  consoleErrors.push(
    message.params.exceptionDetails.exception?.description ||
      message.params.exceptionDetails.text,
  );
});
page.on("Log.entryAdded", (message) => {
  if (message.params.entry.level === "error") consoleErrors.push(message.params.entry.text);
});
page.on("Network.requestWillBeSent", (message) => {
  const url = message.params.request.url;
  if (GA_PATTERN.test(url)) gaRequests.push(url);
});
// Evita cualquier contacto real con Google: gtag se sustituye por un script vacío.
await page.send("Fetch.enable", {
  patterns: [{ urlPattern: "*googletagmanager.com*", requestStage: "Request" }],
});
page.on("Fetch.requestPaused", (message) => {
  page
    .send("Fetch.fulfillRequest", {
      requestId: message.params.requestId,
      responseCode: 200,
      responseHeaders: [{ name: "Content-Type", value: "application/javascript" }],
      body: "",
    })
    .catch(() => {});
});

try {
  await browser.setViewport(1366, 900);
  await browser.goto(`${server.origin}/`);
  await sleep(700);

  const initial = await readPanel(browser);
  check("El aviso se muestra en la primera visita", !initial.hidden && initial.display !== "none");
  check("La versión aprobada del aviso se conserva", initial.version === NOTICE_VERSION, initial.version);
  check("El título del aviso está presente", initial.title === "Medición analítica opcional", initial.title);
  check(
    "El texto aprobado se conserva sin cambios de fondo",
    initial.description.includes("Si aceptas, usaremos Google Analytics 4") &&
      initial.description.includes("Esta decisión es independiente del consentimiento del formulario") &&
      initial.description.includes("No se envían a Google los datos que escribas") &&
      initial.description.includes("Puedes cambiar tu decisión desde Preferencias de analítica"),
  );
  check(
    "Ambos botones son type=button y están fuera de cualquier formulario",
    initial.buttonTypes.every((type) => type === "button") && !initial.buttonsInsideForm,
    JSON.stringify(initial.buttonTypes),
  );
  check("Los botones tienen las etiquetas acordadas", JSON.stringify(initial.buttonLabels) === JSON.stringify(["Aceptar analítica", "Rechazar analítica"]));
  check("Sin desborde horizontal en escritorio", initial.overflowX);
  check("El aviso cabe completo en el viewport de escritorio", initial.inViewport);
  check("No se solicita GA4 antes de aceptar", gaRequests.length === 0, gaRequests.join(" | "));
  await browser.screenshot(`${OUT}/consentimiento-escritorio.png`, { fullPage: false });

  await browser.evaluate("window.scrollTo(0, 0)");
  await sleep(100);
  const desktopBefore = await scrollY(browser);
  await browser.evaluate(`document.querySelector('[data-analytics-choice="accepted"]').click()`);
  await sleep(800);
  const desktopAfter = await scrollY(browser);
  const acceptedState = await browser.evaluate(`(() => {
    const stored = JSON.parse(localStorage.getItem(${JSON.stringify(CONSENT_KEY)}) || "null");
    const pageViews = (window.dataLayer || []).filter((call) => call[0] === "event" && call[1] === "page_view").length;
    const config = (window.dataLayer || []).find((call) => call[0] === "config");
    return {
      consent: stored && stored.choice,
      version: stored && stored.noticeVersion,
      panelHidden: document.querySelector("[data-analytics-consent]").hidden,
      activeManage: document.activeElement === document.querySelector("[data-analytics-manage]"),
      pageViews,
      activeTag: typeof window.gtag === "function",
      pageLocation: config && config[2] && config[2].page_location,
      pageReferrer: config && config[2] && config[2].page_referrer,
      sendPageView: config && config[2] && config[2].send_page_view,
    };
  })()`);
  check("Aceptar no provoca desplazamiento en escritorio", Math.abs(desktopAfter - desktopBefore) <= 1, `${desktopBefore} -> ${desktopAfter}`);
  check("Aceptar cierra el aviso", acceptedState.panelHidden);
  check("Aceptar no envía el foco al pie de página", !acceptedState.activeManage);
  check("El consentimiento aceptado queda versionado", acceptedState.consent === "accepted" && acceptedState.version === NOTICE_VERSION, JSON.stringify(acceptedState));
  check("Se emite un único page_view manual tras aceptar", acceptedState.pageViews === 1, String(acceptedState.pageViews));
  check("GA4 se configura sin page_view automático", acceptedState.sendPageView === false);
  check("page_location se sanea al origen del sitio", acceptedState.pageLocation === `${server.origin}/`, String(acceptedState.pageLocation));
  check("page_referrer se envía vacío", acceptedState.pageReferrer === "");
  check("La etiqueta de GA4 se carga solo después de aceptar", acceptedState.activeTag && gaRequests.length >= 1);

  await browser.goto(`${server.origin}/`);
  await sleep(700);
  const reloadAccepted = await readPanel(browser);
  check("Tras aceptar y recargar, el aviso permanece cerrado", reloadAccepted.hidden);
  await browser.evaluate("window.scrollTo(0, 0)");
  await sleep(100);
  const manageBefore = await scrollY(browser);
  await browser.evaluate(`document.querySelector("[data-analytics-manage]").click()`);
  await sleep(200);
  const manageOpen = await readPanel(browser);
  const manageOpenScroll = await scrollY(browser);
  await browser.evaluate(`document.querySelector('[data-analytics-choice="rejected"]').click()`);
  await sleep(300);
  const manageAfterScroll = await scrollY(browser);
  const rejectedState = await browser.evaluate(`(() => {
    const stored = JSON.parse(localStorage.getItem(${JSON.stringify(CONSENT_KEY)}) || "null");
    return {
      choice: stored && stored.choice,
      panelHidden: document.querySelector("[data-analytics-consent]").hidden,
      activeManage: document.activeElement === document.querySelector("[data-analytics-manage]"),
    };
  })()`);
  check("Preferencias reabre el aviso sin desplazar la página", !manageOpen.hidden && Math.abs(manageOpenScroll - manageBefore) <= 1, `${manageBefore} -> ${manageOpenScroll}`);
  check("Rechazar desde Preferencias no desplaza al pie de página", Math.abs(manageAfterScroll - manageBefore) <= 1, `${manageBefore} -> ${manageAfterScroll}`);
  check("Rechazar cierra el aviso y guarda la decisión", rejectedState.panelHidden && rejectedState.choice === "rejected", JSON.stringify(rejectedState));
  check("Rechazar desde Preferencias devuelve el foco al control de origen", rejectedState.activeManage);

  await browser.goto(`${server.origin}/`);
  await sleep(700);
  const afterRejectedReload = await readPanel(browser);
  check("Tras rechazar y recargar, el aviso permanece cerrado", afterRejectedReload.hidden);
  const rejectedPageUsable = await browser.evaluate(`(() => {
    const panel = document.querySelector("[data-analytics-consent]");
    const form = document.querySelector("#cf-whatsapp-form");
    const firstField = document.querySelector("#cf-nombre");
    return (
      panel.hidden &&
      getComputedStyle(panel).display === "none" &&
      !!form &&
      !!firstField &&
      !firstField.disabled
    );
  })()`);
  check("Rechazar no bloquea el formulario ni la navegación", rejectedPageUsable);

  await clearStorageAndReload(browser, server.origin);
  await browser.setViewport(390, 844);
  await browser.goto(`${server.origin}/`);
  await sleep(700);
  const mobile = await readPanel(browser);
  check("Sin desborde horizontal en móvil", mobile.overflowX);
  check("El aviso cabe en el viewport móvil sin desbordarse", mobile.inViewport);
  check("Los botones móviles son cómodos de pulsar", mobile.buttonHeights.every((height) => height >= 44), JSON.stringify(mobile.buttonHeights));
  await browser.screenshot(`${OUT}/consentimiento-movil.png`, { fullPage: false });
  await browser.evaluate("window.scrollTo(0, 0)");
  await sleep(100);
  const mobileBefore = await scrollY(browser);
  await browser.evaluate(`document.querySelector('[data-analytics-choice="accepted"]').click()`);
  await sleep(500);
  const mobileAfter = await scrollY(browser);
  check("Aceptar no provoca desplazamiento en móvil", Math.abs(mobileAfter - mobileBefore) <= 1, `${mobileBefore} -> ${mobileAfter}`);

  await clearStorageAndReload(browser, server.origin);
  await browser.evaluate(`(() => {
    Storage.prototype.setItem = function () { throw new DOMException("storage unavailable", "QuotaExceededError"); };
    localStorage.clear();
    sessionStorage.clear();
  })()`);
  const gaBeforeFailure = gaRequests.length;
  await browser.evaluate(`document.querySelector('[data-analytics-choice="accepted"]').click()`);
  await sleep(500);
  const storageFailure = await browser.evaluate(`(() => {
    const panel = document.querySelector("[data-analytics-consent]");
    return {
      panelHidden: panel.hidden,
      status: panel.querySelector("[data-analytics-status]").textContent,
      gtagPresent: typeof window.gtag === "function",
      consent: localStorage.getItem(${JSON.stringify(CONSENT_KEY)}),
    };
  })()`);
  check("Un error de almacenamiento mantiene el aviso abierto", !storageFailure.panelHidden);
  check("Un error de almacenamiento no habilita GA4", !storageFailure.gtagPresent && gaRequests.length === gaBeforeFailure, storageFailure.status);
  check("Un error de almacenamiento no persiste un consentimiento", storageFailure.consent === null);

  await clearStorageAndReload(browser, server.origin);
  await browser.goto(`${server.origin}/privacidad.html`);
  await sleep(700);
  const privacy = await readPanel(browser);
  check("El aviso también se muestra en la política de privacidad", !privacy.hidden);
  check("La versión aprobada se conserva en privacidad", privacy.version === NOTICE_VERSION);
  check("Sin desborde horizontal en la política de privacidad", privacy.overflowX);
  await browser.evaluate("window.scrollTo(0, 0)");
  await sleep(100);
  const privacyBefore = await scrollY(browser);
  await browser.evaluate(`document.querySelector('[data-analytics-choice="accepted"]').click()`);
  await sleep(500);
  const privacyAfter = await scrollY(browser);
  check("Aceptar no provoca desplazamiento en la política de privacidad", Math.abs(privacyAfter - privacyBefore) <= 1, `${privacyBefore} -> ${privacyAfter}`);

  check("Sin excepciones de JavaScript", consoleErrors.length === 0, consoleErrors.join(" | "));
} finally {
  await browser.close();
  await server.close();
  await rm(parent, { recursive: true, force: true });
}

const failed = results.filter((result) => !result.ok);
const report = {
  fecha: new Date().toISOString(),
  perfil: "production simulado (endpoint ficticio, gtag interceptado)",
  results,
};
await writeFile(`${OUT}/consentimiento.json`, JSON.stringify(report, null, 2));

for (const result of results) {
  console.log(
    `${result.ok ? "OK  " : "FALLA"} ${result.name}${result.detail ? ` — ${result.detail}` : ""}`,
  );
}
console.log(`\n${results.length - failed.length}/${results.length} comprobaciones correctas`);
process.exit(failed.length ? 1 : 0);
