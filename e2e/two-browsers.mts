// Two real browsers chat through the production builds of the app and server.
// Needs Redis and both builds: npm run redis && npm run build && npm run build:server
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, type Browser, type Page } from "playwright-core";

const APP = "http://localhost:3000";
const API = "http://localhost:4000";
// Installed browsers to use, by Playwright channel name.
const CHANNELS = (process.env.E2E_BROWSERS ?? "chrome,msedge").split(",");
const SCREENSHOTS = process.env.E2E_SCREENSHOTS;

const children = new Set<ChildProcess>();
const browsers: Browser[] = [];

function run(args: string[], cwd = "."): ChildProcess {
  const child = spawn(process.execPath, args, {
    cwd,
    stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, NODE_ENV: "production" },
  });
  children.add(child);
  child.on("exit", () => children.delete(child));
  return child;
}

const startApi = () => run(["--env-file-if-exists=../.env", "dist/index.js"], "server");

async function stop(child: ChildProcess): Promise<void> {
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill();
  await exited;
}

async function untilUp(url: string): Promise<void> {
  for (let i = 0; i < 150; i += 1) {
    if (await fetch(url).then((r) => r.ok, () => false)) return;
    await sleep(100);
  }
  throw new Error(`${url} did not start`);
}

async function assertPortFree(url: string): Promise<void> {
  const inUse = await fetch(url).then(() => true, () => false);
  assert.ok(!inUse, `Something is already running on ${url}. Stop it first.`);
}

async function openBrowser(channel: string, problems: string[]): Promise<Page> {
  const browser = await chromium.launch({ channel });
  browsers.push(browser);
  const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on("pageerror", (error) => problems.push(`${channel}: ${error.message}`));
  page.on("console", (message) => {
    // Expected: failed connections while the server is down, and 410 for the destroyed room.
    if (message.type() === "error" && !/ERR_CONNECTION_REFUSED|status of 410/.test(message.text())) {
      problems.push(`${channel}: ${message.text()}`);
    }
  });
  return page;
}

const text = (page: Page, value: string) => page.getByText(value, { exact: true }).first().waitFor();
const say = async (page: Page, value: string) => {
  await page.getByLabel("Message", { exact: true }).fill(value);
  await page.keyboard.press("Enter");
};
const shot = async (page: Page, name: string) => {
  if (SCREENSHOTS) await page.screenshot({ path: `${SCREENSHOTS}/${name}.png` });
};

try {
  await Promise.all([assertPortFree(APP), assertPortFree(API)]);
  let api = startApi();
  run(["node_modules/next/dist/bin/next", "start", "-p", "3000"]);
  await Promise.all([untilUp(APP), untilUp(`${API}/health`)]);

  const problems: string[] = [];
  const [alice, bob] = await Promise.all([
    openBrowser(CHANNELS[0]!, problems),
    openBrowser(CHANNELS[1] ?? CHANNELS[0]!, problems),
  ]);

  await alice.goto(APP);
  await alice.getByRole("button", { name: "Create Private Room" }).click();
  await text(alice, "Connected");
  await alice.getByRole("button", { name: "Copy link" }).last().click();
  const link = await alice.evaluate(() => navigator.clipboard.readText());
  assert.equal(link, alice.url());
  assert.match(link, /\/room\/[\w-]{8}#[\w-]{43}$/);
  console.log("ok - a room is created and Copy link includes the key");

  const bobUrls: string[] = [];
  bob.on("request", (request) => bobUrls.push(request.url()));
  bob.on("websocket", (socket) => bobUrls.push(socket.url()));
  await bob.goto(link.split("#")[0]!);
  await text(bob, "Missing room key");
  // Same tab, only the part after # changes.
  await bob.goto(link);
  await text(bob, "Connected");
  console.log("ok - a link without its key is explained, and the full link then works");

  await say(alice, "Hello from Alice");
  await text(bob, "Hello from Alice");
  await say(bob, "Hello from Bob");
  await text(alice, "Hello from Bob");
  for (const page of [alice, bob]) {
    // The other person can see a message just before its sender gets the ack.
    const own = page.locator('[data-status="sent"].justify-end');
    await own.first().waitFor();
    assert.equal(await own.count(), 1);
  }
  assert.match(await alice.getByText(/^0?9:\d\d$/).last().innerText(), /9:\d\d/);
  const sendBox = await alice.getByRole("button", { name: "Send" }).boundingBox();
  assert.ok(sendBox && sendBox.y + sendBox.height <= 720, "the message box fits on a 720p screen");
  await shot(alice, "chat");
  console.log("ok - both browsers chat, and each sees only its own message as its own");

  const key = link.split("#")[1]!;
  const token = await bob.evaluate(() => JSON.parse(Object.values(sessionStorage)[0] as string).token as string);
  assert.ok(bobUrls.length > 0 && !bobUrls.some((url) => url.includes(token) || url.split("#")[0]!.includes(key)));
  console.log("ok - no token or key in any requested URL");

  await stop(api);
  await Promise.all([text(alice, "Reconnecting..."), text(bob, "Reconnecting...")]);
  await text(alice, "Hello from Bob");
  await alice.getByLabel("Message", { exact: true }).fill("Typed while offline");
  await alice.keyboard.press("Enter");
  assert.equal(await alice.getByLabel("Message", { exact: true }).inputValue(), "Typed while offline");
  await shot(alice, "reconnecting");
  api = startApi();
  await Promise.all([text(alice, "Connected"), text(bob, "Connected")]);
  await alice.getByRole("button", { name: "Send" }).click();
  await text(bob, "Typed while offline");
  await text(bob, "Hello from Alice");
  console.log("ok - a server restart keeps the chat, the draft and the room");

  await bob.reload();
  await text(bob, "Connected");
  await say(bob, "Back after refresh");
  await text(alice, "Back after refresh");
  const senders = await alice.locator("[data-status] article > div:first-child > span").allInnerTexts();
  assert.equal(new Set(senders.filter((name) => name.toUpperCase() !== "YOU")).size, 1);
  console.log("ok - refreshing returns as the same participant");

  await bob.getByRole("button", { name: "Destroy_Session" }).last().click();
  await bob.getByRole("button", { name: "Destroy Room" }).click();
  await Promise.all([text(alice, "This room was destroyed."), text(bob, "This room was destroyed.")]);
  await shot(alice, "destroyed");
  await bob.goto(APP);
  await bob.getByLabel("Room link").fill(link);
  await bob.getByRole("button", { name: "Open Link" }).click();
  await text(bob, "This room is gone.");
  console.log("ok - destroy closes the room for both, and its link stops working");

  assert.deepEqual(problems, []);
  console.log("ok - no page errors or blocked content in either browser");
} finally {
  await Promise.all(browsers.map((browser) => browser.close()));
  await Promise.all([...children].map(stop));
}
