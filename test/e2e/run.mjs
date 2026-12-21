// End-to-end test in a real Thunderbird with a scratch profile, driven by
// Marionette. The add-on talks to the fake Proton API and, through the
// service, to a fake ManageSieve server, both started in this process, so no
// real account is involved and every upload can be read back. By default it
// runs the disposable copy from `npm run setup:thunderbird`, never an
// installed Thunderbird.
//
// Usage: node test/e2e/run.mjs [path/to/thunderbird.exe]
// Env:   TB_BINARY, E2E_KEEP_PROFILE=1

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { binaryFor } from '../../scripts/fetch-thunderbird.mjs';
import { createFakeProton } from '../../scripts/fake-proton.mjs';
import { createFakeManageSieve } from '../../scripts/fake-managesieve.mjs';
import { startServer } from '../../server/src/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const binary = process.argv[2] ?? process.env.TB_BINARY ?? binaryFor();
if (!fs.existsSync(binary)) {
  console.error(`Thunderbird not found at ${binary}. Run "npm run setup:thunderbird" first.`);
  process.exit(1);
}
const ID = 'sieve-buddy@hypercrisis';
const port = 2830;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sieve-buddy-e2e-'));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sieve-buddy-e2e-service-'));
const TOKEN = 'e2e-service-token-0123456789-abcdef';

// ---- fakes -----------------------------------------------------------------

const proton = createFakeProton();
const protonBase = await proton.listen();
const sieve = createFakeManageSieve({
  scripts: { main: 'require ["fileinto"];\n\nif address :domain :is "from" "shop.example" {\n    fileinto "Shop";\n}\n' },
  active: 'main',
});
const service = await startServer({
  host: '127.0.0.1',
  port: 0,
  dataDir,
  apiToken: TOKEN,
  allowWrite: true,
  provider: 'managesieve',
  managesieve: { host: '127.0.0.1', port: await sieve.listen(), tls: 'none', user: 'test', password: 'test123', imap: null },
});
const serviceUrl = `http://127.0.0.1:${service.port}`;

// ---- profile ---------------------------------------------------------------

const prefs = {
  'marionette.port': port,
  'xpinstall.signatures.required': false,
  'mail.shell.checkDefaultClient': false,
  'mail.provider.suppress_dialog_on_startup': true,
  'mail.spotlight.firstRunDone': true,
  'mail.winsearch.firstRunDone': true,
  'mailnews.start_page.enabled': false,
  'app.update.disabledForTesting': true,
  'datareporting.policy.dataSubmissionPolicyBypassNotification': true,
  'mail.accountmanager.accounts': 'account1',
  'mail.accountmanager.defaultaccount': 'account1',
  'mail.accountmanager.localfoldersserver': 'server1',
  'mail.account.account1.server': 'server1',
  'mail.account.account1.identities': 'id1',
  'mail.identity.id1.useremail': 'me@example.org',
  'mail.identity.id1.fullName': 'Me',
  'mail.server.server1.type': 'none',
  'mail.server.server1.hostname': 'Local Folders',
  'mail.server.server1.userName': 'nobody',
  'mail.server.server1.name': 'Local Folders',
  'mail.server.server1.directory-rel': '[ProfD]Mail/Local Folders',
};
fs.writeFileSync(
  path.join(profile, 'user.js'),
  Object.entries(prefs)
    .map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`)
    .join('\n')
);
const mailDir = path.join(profile, 'Mail', 'Local Folders');
fs.mkdirSync(mailDir, { recursive: true });
fs.writeFileSync(
  path.join(mailDir, 'Inbox'),
  [
    'From - Mon Jan 05 10:00:00 2026',
    'Message-ID: <order@test>',
    'Date: Mon, 05 Jan 2026 10:00:00 +0000',
    'From: Shop <orders@shop.example>',
    'To: Me <me@example.org>',
    'Subject: Your order shipped',
    '',
    'Body.',
    '',
    '',
  ].join('\n')
);

// ---- marionette client -----------------------------------------------------

class Marionette {
  constructor(socket) {
    this.socket = socket;
    this.buffer = '';
    this.pending = new Map();
    this.nextId = 1;
    this.greeting = new Promise((resolve) => (this.onGreeting = resolve));
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => this.receive(chunk));
  }

  receive(chunk) {
    this.buffer += chunk;
    for (;;) {
      const colon = this.buffer.indexOf(':');
      if (colon < 0) return;
      const length = Number(this.buffer.slice(0, colon));
      const body = this.buffer.slice(colon + 1);
      if (Buffer.byteLength(body) < length) return;
      const bytes = Buffer.from(body);
      const packet = JSON.parse(bytes.subarray(0, length).toString());
      this.buffer = bytes.subarray(length).toString();
      if (!Array.isArray(packet)) {
        this.onGreeting(packet);
        continue;
      }
      const [, id, error, result] = packet;
      const { resolve, reject } = this.pending.get(id);
      this.pending.delete(id);
      error ? reject(new Error(`${error.error}: ${error.message}`)) : resolve(result);
    }
  }

  send(name, params = {}) {
    const id = this.nextId++;
    const json = JSON.stringify([0, id, name, params]);
    this.socket.write(`${Buffer.byteLength(json)}:${json}`);
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  async run(fn, ...args) {
    const script = `const [resolve, args] = [arguments[arguments.length - 1], [...arguments].slice(0, -1)];
      (${fn})(...args).then(value => resolve({ ok: true, value }), error => resolve({ ok: false, error: String(error) + "\\n" + error.stack }));`;
    const { value } = await this.send('WebDriver:ExecuteAsyncScript', { script, args, scriptTimeout: 120000 });
    if (!value.ok) throw new Error(value.error);
    return value.value;
  }
}

async function connect() {
  for (let i = 0; i < 120; i++) {
    try {
      const socket = await new Promise((resolve, reject) => {
        const s = net.connect(port, '127.0.0.1', () => resolve(s));
        s.on('error', reject);
      });
      const client = new Marionette(socket);
      await client.greeting;
      return client;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error('Marionette did not come up');
}

// ---- helpers ---------------------------------------------------------------

const helpers = `
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function until(check, what, ms = 15000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      try { if (await check()) return; } catch {}
      await sleep(100);
    }
    throw new Error("Timed out: " + what);
  }
`;
const chrome = (body) => `async function (...args) { ${helpers}\n${body} }`;

const results = [];
async function check(name, body) {
  try {
    await body();
    results.push({ name, ok: true });
    console.log(`ok   ${name}`);
  } catch (e) {
    results.push({ name, ok: false });
    console.log(`FAIL ${name}\n     ${e.message.split('\n').join('\n     ')}`);
  }
}

async function until(test, what, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await test()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out: ${what}`);
}

/**
 * Runs body inside an add-on page. Extension pages live in another process, so
 * the body goes there as a frame script; `api` is the page's WebExtension API
 * and `clone` hands an object to it. `page` names the page by its path.
 */
function inPage(client, page, body) {
  const script = `async () => {
    const sleep = ms => new Promise(r => content.setTimeout(r, ms));
    async function until(check, what, ms = 15000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        try { if (await check()) return; } catch {}
        await sleep(100);
      }
      throw new Error("Timed out: " + what);
    }
    const doc = content.document;
    const $ = id => doc.getElementById(id);
    const api = content.wrappedJSObject.browser;
    const clone = value => Components.utils.cloneInto(value, content);
    const fire = (el, ...types) => types.forEach(type => el.dispatchEvent(new content.Event(type, { bubbles: true })));
    ${body}
  }`;
  return client.run(
    chrome(`
    const find = () => {
      for (const win of Services.wm.getEnumerator(null)) {
        for (const b of win.document.querySelectorAll("browser")) {
          if (b.currentURI?.spec.includes(args[1])) return b;
        }
      }
      return null;
    };
    await until(find, "page " + args[1]);
    const browser = find();
    const result = new Promise(resolve => {
      const listener = message => {
        browser.messageManager.removeMessageListener("sieve-buddy-test", listener);
        resolve(message.data);
      };
      browser.messageManager.addMessageListener("sieve-buddy-test", listener);
    });
    const script = "(" + args[0] + ")().then(() => sendAsyncMessage('sieve-buddy-test', ''), e => sendAsyncMessage('sieve-buddy-test', String(e)))";
    browser.messageManager.loadFrameScript("data:," + encodeURIComponent(script), false);
    const error = await Promise.race([result, sleep(60000).then(() => "frame script did not report back")]);
    if (error) throw new Error(error);
    `),
    script,
    page
  );
}

const editAndSave = (name, text) => `
  const item = [...doc.querySelectorAll("#filter-list li")].find(li => li.querySelector(".name")?.textContent == ${JSON.stringify(name)});
  if (!item) throw new Error("no filter ${name} in " + $("filter-list").textContent);
  item.click();
  await until(() => $("filter-name").value == ${JSON.stringify(name)}, "editor shows ${name}");
  doc.querySelector(".CodeMirror").wrappedJSObject.CodeMirror.setValue(${JSON.stringify(text)});
  $("save").click();
  await until(() => doc.querySelector("dialog.modal[open]"), "diff dialog");
  [...doc.querySelectorAll("dialog.modal[open] footer.modal-foot button")].at(-1).click();
  await until(() => /saved/.test($("toast").textContent) && !$("toast").classList.contains("error"), "saved toast", 20000)
    .catch(e => { throw new Error(e.message + ": " + $("toast").textContent); });
`;

const consoleErrors = (client, host) =>
  client.run(
    chrome(`
    return Services.console.getMessageArray()
      .filter(m => m instanceof Ci.nsIScriptError && !(m.flags & Ci.nsIScriptError.warningFlag))
      .filter(m => m.sourceName?.includes(args[0]))
      .map(m => m.errorMessage + " (" + m.sourceName.split("/").slice(3).join("/") + ")");
  `),
    host
  );

// ---- tests -------------------------------------------------------------------

const tb = spawn(binary, ['-profile', profile, '-no-remote', '-marionette', '-remote-allow-system-access'], {
  stdio: 'ignore',
  env: { ...process.env, MOZ_CRASHREPORTER_DISABLE: '1', MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
});
let client;
try {
  client = await connect();
  await client.send('WebDriver:NewSession', { capabilities: {} });
  await client.send('WebDriver:SetTimeouts', { script: 300000 });
  await client.send('Marionette:SetContext', { value: 'chrome' });
  await client.run(
    chrome(`
    const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
    await until(() => window.document.getElementById("tabmail")?.currentAbout3Pane?.folderPane, "3-pane ready", 60000);
    const inbox = MailServices.accounts.localFoldersServer.rootFolder.getChildNamed("Inbox");
    let parsed = false;
    const listener = { QueryInterface: ChromeUtils.generateQI(["nsIUrlListener"]), OnStartRunningUrl() {}, OnStopRunningUrl() { parsed = true; } };
    try { inbox.QueryInterface(Ci.nsIMsgLocalMailFolder).getDatabaseWithReparse(listener, null); parsed = true; } catch {}
    await until(() => parsed || inbox.msgDatabase, "parse Inbox");
  `)
  );

  await client.send('Addon:Install', { path: path.join(root, 'addon'), temporary: true });
  const host = await client.run(
    chrome(`
    await until(() => WebExtensionPolicy.getByID(args[0]), "add-on started");
    await sleep(2000);
    return WebExtensionPolicy.getByID(args[0]).mozExtensionHostname;
  `),
    ID
  );

  await check('the background script starts without errors', async () => {
    const errors = await consoleErrors(client, host);
    if (errors.length) throw new Error(errors.join('; '));
  });

  await client.run(
    chrome(`
    const url = WebExtensionPolicy.getByID(args[0]).getURL("manager/manager.html");
    window.document.getElementById("tabmail").openTab("contentTab", { url });
  `),
    ID
  );

  await check('signs in to Proton and lists the filters', () =>
    inPage(
      client,
      'manager/manager.html',
      `
      await until(() => !$("view-login").hidden, "login view");
      $("api-base").value = ${JSON.stringify(protonBase)};
      $("username").value = "test@proton.local";
      $("password").value = "test123";
      $("login-form").requestSubmit();
      await until(() => !$("view-app").hidden, "app view", 30000).catch(e => { throw new Error(e.message + ": " + $("toast").textContent); });
      await until(() => doc.querySelectorAll("#filter-list li").length == ${proton.state.filters.length}, "filter list");
      `
    )
  );

  await check('saves an edited filter to Proton', async () => {
    const text = 'require ["fileinto"];\n\n# e2e edit\nif exists "list-id" {\n    fileinto "Lists";\n    stop;\n}\n';
    await inPage(client, 'manager/manager.html', editAndSave('Lists', text));
    await until(() => proton.state.filters.find((f) => f.Name === 'Lists')?.Sieve.includes('# e2e edit'), 'Proton has the edit');
  });

  await check('creates a filter in Proton and switches it off', async () => {
    await inPage(
      client,
      'manager/manager.html',
      `
      $("new-filter").click();
      await until(() => $("filter-name").value == "" || $("filter-name") == doc.activeElement, "empty editor");
      $("filter-name").value = "E2E new";
      fire($("filter-name"), "input");
      doc.querySelector(".CodeMirror").wrappedJSObject.CodeMirror.setValue('require ["fileinto"];\\n\\nif header :contains "subject" "e2e" {\\n    fileinto "Newsletter";\\n}\\n');
      $("save").click();
      await until(() => /saved/.test($("toast").textContent), "saved toast", 20000).catch(e => { throw new Error(e.message + ": " + $("toast").textContent); });
      const item = () => [...doc.querySelectorAll("#filter-list li")].find(li => li.querySelector(".name")?.textContent == "E2E new");
      await until(item, "new filter listed");
      item().querySelector("input[type=checkbox]").click();
      `
    );
    await until(() => proton.state.filters.find((f) => f.Name === 'E2E new')?.Status === 0, 'filter created and off');
  });

  await check('turns a displayed mail into a rule', async () => {
    await inPage(
      client,
      'manager/manager.html',
      `
      const { messages } = await api.messages.query(clone({ subject: "Your order shipped" }));
      if (messages.length != 1) throw new Error("query found " + messages.length + " messages");
      await api.windows.create(clone({ url: "/rule/rule.html?message=" + messages[0].id, type: "popup" }));
      `
    );
    await inPage(
      client,
      'rule/rule.html',
      `
      await until(() => !$("form").hidden && $("mail-subject").textContent.includes("Your order shipped"), "rule form", 30000);
      $("folder").value = "Invoices";
      fire($("folder"), "input", "change");
      $("target").value = "new";
      fire($("target"), "change");
      $("new-name").value = "E2E rule";
      fire($("new-name"), "input", "change");
      $("inbox-run").checked = false;
      fire($("inbox-run"), "change");
      await until(() => !$("apply").disabled, "apply enabled");
      $("apply").click();
      `
    );
    await until(() => proton.state.filters.find((f) => f.Name === 'E2E rule')?.Sieve.includes('"Invoices"'), 'Proton has the rule');
  });

  await check('works through the service with a ManageSieve server', async () => {
    await inPage(
      client,
      'manager/manager.html',
      `
      await api.storage.local.set(clone({ settings: { mode: "service", serviceUrl: ${JSON.stringify(serviceUrl)}, serviceToken: ${JSON.stringify(TOKEN)} } }));
      `
    );
    await client.run(
      chrome(`
      const tab = window.document.getElementById("tabmail").tabInfo.find(t => t.browser?.currentURI?.spec.includes("manager/manager.html"));
      tab.browser.reload();
      await sleep(2000);
    `)
    );
    await inPage(
      client,
      'manager/manager.html',
      `
      await until(() => !$("view-app").hidden && [...doc.querySelectorAll("#filter-list li .name")].some(n => n.textContent == "main"), "service filter list", 30000)
        .catch(e => { throw new Error(e.message + ": " + $("toast").textContent); });
      ${editAndSave('main', 'require ["fileinto"];\n\n# e2e service\nif address :domain :is "from" "shop.example" {\n    fileinto "Shop";\n}\n')}
      `
    );
    await until(() => sieve.state.scripts.get('main')?.includes('# e2e service'), 'ManageSieve has the edit');
  });

  await check('no script errors on the add-on pages', async () => {
    const errors = await consoleErrors(client, host);
    if (errors.length) throw new Error(errors.join('; '));
  });
} catch (e) {
  console.log(`FAIL harness\n     ${e.stack}`);
  results.push({ name: 'harness', ok: false });
} finally {
  try {
    await client?.send('Marionette:Quit', { flags: ['eForceQuit'] });
  } catch {}
  setTimeout(() => tb.kill(), 3000).unref();
  // A Thunderbird that crashed at startup has exited already.
  if (tb.exitCode === null && tb.signalCode === null) await new Promise((r) => tb.once('exit', r));
  for (const server of [service.server, proton.server]) server.closeAllConnections?.();
  await new Promise((r) => service.server.close(r));
  await sieve.close();
  await proton.close();
  for (const dir of [profile, dataDir]) {
    if (!process.env.E2E_KEEP_PROFILE) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
