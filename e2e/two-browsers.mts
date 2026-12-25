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
  const browser = await chromium.launch({
    channel, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
  });
  browsers.push(browser);
  const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write", "microphone"] });
  const page = await context.newPage();
  // Keeps every microphone stream and blob, to check that they are released and clean.
  await page.addInitScript(() => {
    const blobs: Blob[] = ((window as unknown as { blobs: Blob[] }).blobs = []);
    const createObjectURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob: Blob) => {
      blobs.push(blob);
      return createObjectURL(blob);
    };
    const devices = navigator.mediaDevices;
    const original = devices.getUserMedia.bind(devices);
    const streams: MediaStream[] = ((window as unknown as { streams: MediaStream[] }).streams = []);
    devices.getUserMedia = async (options) => {
      const stream = await original(options);
      streams.push(stream);
      return stream;
    };
  });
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
const micTracks = (page: Page) => page.evaluate(() =>
  (window as unknown as { streams: MediaStream[] }).streams.flatMap((s) => s.getTracks().map((t) => t.readyState)));
const focused = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
const SECRET = "GPS 28.6139N 77.2090E";

/** A large JPEG with a location in its metadata, like a phone photo. */
async function phonePhoto(page: Page) {
  const base64 = await page.evaluate(() => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 3000, height: 2000 });
    const context = canvas.getContext("2d")!;
    for (let i = 0; i < 400; i += 1) {
      context.fillStyle = `hsl(${i * 37} 80% 50%)`;
      context.fillRect((i * 131) % 3000, (i * 73) % 2000, 300, 200);
    }
    return canvas.toDataURL("image/jpeg", 0.9).split(",")[1]!;
  });
  const jpeg = Buffer.from(base64, "base64");
  const exif = Buffer.concat([Buffer.from("Exif\0\0"), Buffer.from(SECRET)]);
  const header = Buffer.from([0xff, 0xe1, 0, exif.length + 2]);
  return { name: "holiday.jpg", mimeType: "image/jpeg", buffer: Buffer.concat([jpeg.subarray(0, 2), header, exif, jpeg.subarray(2)]) };
}

async function sendPhoto(page: Page) {
  await page.getByLabel("Photo", { exact: true }).setInputFiles(await phonePhoto(page));
  await page.getByRole("button", { name: "Send photo" }).click();
}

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
  await text(alice, "Only you");
  await alice.getByRole("button", { name: "Copy link" }).click();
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
  await text(bob, "2 people");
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
  const sendBox = await alice.getByRole("button", { name: "Voice note" }).boundingBox();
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
  await Promise.all([text(alice, "2 people"), text(bob, "2 people")]);
  await alice.getByRole("button", { name: "Send" }).click();
  await text(bob, "Typed while offline");
  await text(bob, "Hello from Alice");
  console.log("ok - a server restart keeps the chat, the draft and the room");

  await bob.reload();
  await text(bob, "2 people");
  await say(bob, "Back after refresh");
  await text(alice, "Back after refresh");
  const senders = await alice.locator("[data-status] article > div:first-child > span").allInnerTexts();
  assert.equal(new Set(senders.filter((name) => name.toUpperCase() !== "YOU")).size, 1);
  console.log("ok - refreshing returns as the same participant");

  await say(alice, Array.from({ length: 60 }, (_, i) => `Line ${i}`).join("\n"));
  await bob.getByText("Line 59").waitFor();
  await alice.locator("[role=log]").evaluate((log) => log.closest(".overflow-y-auto")!.scrollTo(0, 0));
  await alice.getByRole("button", { name: "New messages" }).waitFor({ state: "hidden" });
  await alice.getByLabel("Message", { exact: true }).fill("Look at this one");
  assert.equal(await alice.getByRole("button", { name: "Voice note" }).count(), 0, "Send replaces the microphone");
  await alice.getByRole("button", { name: "Send", exact: true }).click();
  await text(bob, "Look at this one");
  const mineBox = await alice.getByText("Look at this one", { exact: true }).boundingBox();
  assert.ok(mineBox && mineBox.y > 64 && mineBox.y + mineBox.height < 720, "my message scrolls into view");
  assert.equal(await focused(alice), "Message");
  console.log("ok - sending keeps focus in the message box and shows the message");

  await sendPhoto(alice);
  assert.equal(await focused(alice), "Message");
  const photo = bob.getByRole("button", { name: /^Photo from .* View full screen$/ });
  await photo.click();
  const full = bob.getByRole("dialog", { name: /^Photo from/ });
  await full.waitFor();
  await shot(bob, "photo-full");
  assert.equal(await full.locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth), 1600);
  const [blob] = await bob.evaluate(() => Promise.all((window as unknown as { blobs: Blob[] }).blobs.map(
    async (item) => ({ type: item.type, size: item.size, text: await item.text() }))));
  assert.equal(blob!.type, "image/jpeg");
  assert.ok(blob!.size > 10_000 && blob!.size <= 1_000_000);
  assert.ok((await phonePhoto(alice)).buffer.includes(SECRET), "the original has a location");
  assert.ok(!blob!.text.includes("GPS") && !blob!.text.includes("Exif"), "the sent photo doesn't");
  await bob.getByRole("button", { name: "Close photo" }).click();
  await full.waitFor({ state: "hidden" });
  await shot(alice, "photo-sent");
  console.log("ok - a photo is resized, stripped of its location, delivered and opens full screen");

  assert.deepEqual(await micTracks(alice), [], "the microphone isn't touched before the button is");
  await alice.getByRole("button", { name: "Voice note" }).click();
  await text(alice, "0:02");
  assert.deepEqual(await micTracks(alice), ["live"]);
  await shot(alice, "recording");
  await alice.getByRole("button", { name: "Cancel" }).click();
  await sleep(300);
  assert.deepEqual(await micTracks(alice), ["ended"], "cancel releases the microphone");
  await alice.getByRole("button", { name: "Voice note" }).click();
  await text(alice, "0:02");
  await alice.getByRole("button", { name: "Stop" }).click();
  await alice.getByRole("button", { name: "Send voice note" }).click();
  const audio = bob.locator("audio");
  await audio.waitFor();
  assert.deepEqual(await micTracks(alice), ["ended", "ended"]);
  const played = await audio.evaluate(async (element: HTMLAudioElement) => {
    const { paused } = element;
    element.muted = true;
    await element.play();
    await new Promise((resolve) => setTimeout(resolve, 500));
    return { paused, time: element.currentTime };
  });
  assert.ok(played.paused, "it doesn't autoplay");
  assert.ok(played.time > 0, "it plays in the other browser");
  await shot(bob, "voice");
  console.log("ok - a voice note records, cancels, plays elsewhere and releases the microphone");

  await bob.getByRole("button", { name: "Destroy room" }).click();
  await bob.getByRole("button", { name: "Destroy", exact: true }).click();
  await Promise.all([text(alice, "This room was destroyed."), text(bob, "This room was destroyed.")]);
  await shot(alice, "destroyed");
  await bob.goto(APP);
  await bob.getByLabel("Room link").fill(link);
  await bob.getByRole("button", { name: "Open Link" }).click();
  await text(bob, "This room is gone.");
  console.log("ok - destroy closes the room for both, and its link stops working");

  for (const page of [alice, bob]) {
    await page.goto(APP);
    await page.getByRole("button", { name: "Join a Room" }).click();
    await page.getByRole("button", { name: "I'm 18 or older, join" }).click();
    await page.getByLabel("Message", { exact: true }).waitFor();
  }
  await text(alice, "2 people");
  await sendPhoto(alice);
  await bob.getByText("Tap to view").waitFor();
  await shot(bob, "photo-blurred");
  await bob.getByRole("button", { name: /^Hidden photo/ }).click();
  await bob.getByRole("button", { name: /View full screen$/ }).waitFor();
  await bob.getByRole("button", { name: /^Report this photo/ }).click();
  await text(bob, "You reported this.");
  assert.equal(await bob.locator("[role=log] img").count(), 0);
  await alice.getByRole("button", { name: "Voice note" }).click();
  await alice.getByText("Your voice can reveal who you are").waitFor();
  assert.deepEqual(await micTracks(alice), []);
  await alice.getByRole("button", { name: "Record anyway" }).click();
  await text(alice, "0:01");
  assert.deepEqual(await micTracks(alice), ["live"]);
  await alice.getByRole("button", { name: "Cancel" }).click();
  console.log("ok - open rooms blur photos, hide reported ones and warn before a first voice note");

  assert.deepEqual(problems, []);
  console.log("ok - no page errors or blocked content in either browser");
} finally {
  await Promise.all(browsers.map((browser) => browser.close()));
  await Promise.all([...children].map(stop));
}
